// The server's rate limits: the core limiter (src/core/rate_limit.ts) with a
// sweep failure reported through the hosted diagnostics, and the defaults.
import { RateLimiter as CoreRateLimiter, retrySecs, type RateLimit, type StreakContext, type StreakHooks } from "../core/rate_limit.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";

export { retrySecs, type RateLimit, type StreakContext, type StreakHooks, type Take } from "../core/rate_limit.ts";

// A person's (user, client) aggregate takes a service launcher's sizing (#1691 §5): one grant whose harness runs many
// agents has a launcher's shape. About 200 agents under one grant (#1690 test 16: 0.54 subscriber requests/s and 8.5
// tool calls per start each) fit, and the per-actor tier below keeps one agent to a share of it.
export const DEFAULT_HELLO_LIMIT: RateLimit = { burst: 240, perSec: 4 };
export const DEFAULT_HOSTED_REQUEST_LIMIT: RateLimit = { burst: 480, perSec: 80 };
// Delivery upkeep (role=subscriber: renews, inbox reads, receipts) has its own bucket, so one caller's fan-out can't
// throttle its tool calls (#845). 200 agents' steady upkeep is about 107 requests/s; a full harness restart refills
// over seconds. docs/guide/server.md §Sizing the caps has the formula.
export const DEFAULT_HOSTED_SUBSCRIBER_LIMIT: RateLimit = { burst: 960, perSec: 160 };
export const DEFAULT_AUTH_FAIL_LIMIT: RateLimit = { burst: 60, perSec: 1 };

export class RateLimiter extends CoreRateLimiter {
  constructor(limit: RateLimit, hooks: StreakHooks, now?: () => number, maxKeys?: number) {
    super(limit, { sweepFailed: (e) => hostedFailure("rate_limit.end", e), ...hooks }, now, maxKeys);
  }
}

// One row per key per ten seconds, for a row a client's loop could otherwise write per request (#1688's
// writeRefusals): the returned check says whether `key`'s row may be written now. Past 4096 live keys it allows none,
// so the budget's own memory is bounded too.
export function rowBudget(now?: () => number): (key: string) => boolean {
  const l = new RateLimiter({ burst: 1, perSec: 0.1 }, { start() {}, end() {} }, now, 4096);
  return (key) => { l.sweep(); return l.size < 4096 && l.take(key).ok; };
}

// A limiter key for a caller (#1690 §2): a hosted caller's authContext, its user's email and its OAuth client; a
// caller with no client (a bridge session), the email alone; an actor's bucket (#1691 §5), the actor's public ID after
// them, so each actor has one. Emails, client IDs and actor IDs hold no NUL, so the key splits back exactly
// (callerOf) for the streak hooks' audit rows, whose actor is the email.
export const callerKey = (email: string, client: string | null, actor: string | null = null): string =>
  client === null ? email : actor === null ? `${email}\u0000${client}` : `${email}\u0000${client}\u0000${actor}`;
export function callerOf(key: string): { email: string; client: string | null; actor: string | null } {
  const [email, client = null, actor = null] = key.split("\u0000");
  return { email: email!, client, actor };
}
// A take across tiers (#1691 §5): each tier is checked, the narrowest (an actor's) first, and all are spent only when
// all pass. Taking a wider tier first would let a caller its own tier refuses still spend its siblings' tokens. A
// refusal names its tier and stops there, so a wider tier starts no streak for a call it never saw.
export type Tier<S extends string> = { scope: S; limiter: CoreRateLimiter; key: string };
export type TieredTake<S extends string> = { ok: true } | { ok: false; scope: S; retryAfterMs: number };
export function takeTiers<S extends string>(tiers: Tier<S>[], ctx: StreakContext = {}): TieredTake<S> {
  for (const { scope, limiter, key } of tiers) {
    const t = limiter.check(key, ctx);
    if (!t.ok) return { ok: false, scope, retryAfterMs: t.retryAfterMs };
  }
  for (const { limiter, key } of tiers) limiter.spend(key, ctx);
  return { ok: true };
}
// A streak row's client detail: `client_id`, as every hosted audit names it, when the key has one.
export const clientDetail = (client: string | null): { client_id?: string } => client === null ? {} : { client_id: client };

// A hosted 429 (#1536): the JSON-RPC `rate_limited` body with `retry_after_ms`, which hosted-core's wire retries. A
// plain-text 429 on a connect's `server/discover` reads to the MCP SDK as a legacy server. `id`: the request's, null
// when the body hasn't been read.
export function rateLimitedResponse(message: string, retryAfterMs: number, id: string | number | null = null): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { code: "rate_limited", retry_after_ms: retryAfterMs } } },
    { status: 429, headers: { "Retry-After": String(retrySecs(retryAfterMs)) } });
}
