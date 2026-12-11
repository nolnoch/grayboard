// The X-Grayboard-Actor header (#1691 §3): a request's actor, resolved from (user, client, label) after its bearer
// authenticates. A miss at the request boundary creates the actor (get-or-create), under a per-(user, client) creation
// bucket and the active cap; a miss inside a body (`r` given) refuses, since a body never creates. Every refusal is an
// HTTP answer before any tool runs, audited oauth.actor_refused once per (caller, reason) per window.
import type { Repo } from "./db.ts";
import type { Read, Tx } from "./store/tx.ts";
import { CLI_CLIENT_ID } from "./oauth-config.ts";
import { actorLabel } from "./oauth-rules.ts";
import { ACTOR_TOUCH_MS, DEFAULT_ACTOR_CAPS, newActorId, type ActorCaps } from "./oauth-types.ts";
import { DEFAULT_HANDLE_RETENTION_SECONDS } from "./retention.ts";
import { callerKey, rateLimitedResponse, RateLimiter, rowBudget } from "./rate_limit.ts";
import { writeAudit } from "./audit.ts";
import { atSite, background } from "./store/queue.ts";
import type { AuthedUser } from "./auth.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { countActorRefusal } from "./metrics.ts";

export const ACTOR_HEADER = "x-grayboard-actor";
// The actor a request names: its public ID and its label.
export type RequestActor = { id: string; label: string };
// An audit row's actor fields (#1691 §4): the request's actor and its label, beside the principal the row names.
export const actorDetail = (p: { actor: RequestActor | null }): { actor?: string; actor_label?: string } =>
  p.actor ? { actor: p.actor.id, actor_label: p.actor.label } : {};
// What resolve needs of the authenticated principal (OAuthPrincipal less the actor it is resolving).
export type ActorCaller = { authed: AuthedUser; clientId: string; writable: boolean };
export type ActorRefusal = "invalid" | "cli" | "read_only" | "revoked" | "unknown" | "rate" | "cap";
export type ActorResolverOptions = { repo: Repo; caps?: ActorCaps; handleRetentionSeconds?: number; now: () => number };

const refusal = (status: number, code: string, message: string) => Response.json({ code, message }, { status });
// A cap refusal's wait: the cap frees as actors go inactive, which takes minutes, so a minute, jittered so a refused
// fleet spreads out.
const capRetryMs = () => 60_000 + Math.floor(Math.random() * 10_000);

export function createActorResolver({ repo, caps = DEFAULT_ACTOR_CAPS, handleRetentionSeconds = DEFAULT_HANDLE_RETENTION_SECONDS, now }: ActorResolverOptions) {
  const creates = new RateLimiter({ burst: caps.createsPerMinute, perSec: caps.createsPerMinute / 60 }, { start() {}, end() {} }, now, 10_000);
  const audited = rowBudget(now);
  // At least two touch intervals: last_used_at is written at most once per ACTOR_TOUCH_MS, so a shorter retention
  // (GRAYBOARD_HOSTED_HANDLE_RETENTION_SECONDS under an hour) would prune an actor in use and mint it a new ID.
  const retentionMs = Math.max(handleRetentionSeconds * 1000, 2 * ACTOR_TOUCH_MS);
  // last_used_at (§2): written by the first request an hour after the last write, never per call. One write per actor
  // at a time: a fleet's concurrent calls past the hour wait on the same one. It is housekeeping, so its failure is
  // reported and the request goes on; the next request retries it.
  const touching = new Map<string, Promise<void>>();
  function touch(id: string): Promise<void> {
    let p = touching.get(id);
    if (!p) {
      // Background (#1293): under another process's SQLite write lock it is deferred, not waited for.
      p = atSite("oauth", () => background(() => repo.write(tx => repo.oauth.touchActor(tx, id, now()))))
        .then(() => {}, e => hostedFailure("oauth.actor_touch", e))
        .finally(() => touching.delete(id));
      touching.set(id, p);
    }
    return p;
  }
  // `r`: a body's Read, whose Tx the audit row goes on; outside one, the row is posted.
  function refuse(p: ActorCaller, reason: ActorRefusal, label: string | null, answer: Response, r?: Read): Response {
    // Every refusal is audited under a budget; the two capacity ones are also counted, every time (#1691 §5).
    if (reason === "rate" || reason === "cap") countActorRefusal(`create_${reason}`);
    if (audited(`${callerKey(p.authed.user_email, p.clientId)}\n${reason}`))
      writeAudit(repo, r ?? repo.read, "oauth.actor_refused", p.authed.user_email, null, { reason, client_id: p.clientId, ...(label === null ? {} : { label }) });
    return answer;
  }
  return {
    // The request's actor, null when it names none, or the refusal. `r`: a body's Read for a check inside it, which
    // never creates.
    async resolve(req: Request, p: ActorCaller, r?: Read): Promise<RequestActor | null | Response> {
      const label = req.headers.get(ACTOR_HEADER);
      if (label === null) return null;
      // fetch's Headers joins a repeated header with ", ", which the grammar refuses: a duplicate is invalid too.
      if (!actorLabel(label)) return refuse(p, "invalid", null, refusal(400, "invalid_request", `invalid ${ACTOR_HEADER} header: 1-64 of [A-Za-z0-9._:-], sent once`), r);
      if (p.clientId === CLI_CLIENT_ID) return refuse(p, "cli", label, refusal(403, "forbidden", "the CLI's credential can't name an agent"), r);
      if (!p.writable) return refuse(p, "read_only", label, refusal(403, "forbidden", "a read-only grant can't name an agent"), r);
      const userId = p.authed.user_id;
      const found = await repo.authRead(() => repo.oauth.findActor(r ?? repo.read, userId, p.clientId, label));
      if (found?.revokedAt === null) {
        // A body's re-check (`r`) is the same request's: the boundary's resolve already touched.
        if (!r && found.lastUsedAt <= now() - ACTOR_TOUCH_MS) await touch(found.id);
        return { id: found.id, label };
      }
      if (found) return refuse(p, "revoked", label, refusal(403, "forbidden", "agent revoked"), r);
      if (r) return refuse(p, "unknown", label, refusal(403, "forbidden", "agent unknown"), r);
      const key = callerKey(p.authed.user_email, p.clientId);
      // Taken before the write, so concurrent new labels can't all pass one check: an attempt spends whether or not
      // it creates (a concurrent request may have made the same label).
      const room = creates.take(key);
      if (!room.ok) return refuse(p, "rate", label, rateLimitedResponse("agent creation rate reached", room.retryAfterMs));
      const t = now();
      const cap = p.authed.kind === "service" ? caps.perService : caps.perClient;
      const made = await atSite("oauth", () => repo.write(tx => repo.oauth.createActor(tx, { id: newActorId(), userId, clientId: p.clientId, label,
        limits: { cap, activeSince: t - retentionMs } }, t)));
      if (made.status === "capacity") return refuse(p, "cap", label, rateLimitedResponse(`active agent cap reached (${cap})`, capRetryMs()));
      if (made.status !== "ok") throw new Error(`actor create failed: ${made.status}`);
      const { actor } = made.value;
      // A concurrent request may have created it and another revoked it since: the row decides.
      return actor.revokedAt === null ? { id: actor.id, label } : refuse(p, "revoked", label, refusal(403, "forbidden", "agent revoked"));
    },
    // Retention (§2), in the OAuth sweep's write: every unrevoked actor with no live handle and no use within the handle
    // retention is deleted, and the count audited. Its audit rows keep its ID and label; the label later creates anew.
    // Team invitations past their expiry are expired first, and inactive actors leave their teams (#1698 §6), so an
    // actor a team no longer pins is pruned in the same pass. An inactive actor has no live session, so it holds no
    // address to unfollow its teams' boards from: an address it once held is re-decided at delivery by its holder.
    async prune(tx: Tx): Promise<void> {
      const t = now();
      await repo.actorTeams.expire(tx, t);
      await repo.actorTeams.removeInactive(tx, t - retentionMs, t);
      const pruned = await repo.oauth.pruneActors(tx, t - retentionMs);
      if (pruned) writeAudit(repo, tx, "oauth.actors_pruned", null, null, { count: pruned });
    },
  };
}
export type ActorResolver = ReturnType<typeof createActorResolver>;
