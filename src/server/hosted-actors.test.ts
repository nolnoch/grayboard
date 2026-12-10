// #1691 §4: sessions under an actor. A handle minted under one actor is unknown under another, under none and under
// another client (spec test 4); bind without a session is get-or-create on the actor's one root (spec test 5); a call
// without a session is the root's, reads included; an ended root answers session_ended and a missing one unbound
// (spec test 5, its tail). The service runs over a real repo with principals whose actor the header would have resolved.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./application.ts";
import { openDatabase } from "./db.ts";
import { createHostedSessions } from "./hosted.ts";
import { createDelivery } from "./delivery.ts";
import type { OAuthPrincipal } from "./oauth.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import type { RequestActor } from "./actors.ts";
import { sessionEndPort } from "./session_end.ts";
import { child, mint, resolved, UNBOUND } from "../../tests/support/hosted_mint.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";
import { liveGrants } from "../../tests/support/grants.ts";
import { drained } from "../../tests/support/repo_sql.ts";

let database: ReturnType<typeof openDatabase>;
let application: ReturnType<typeof createApplication>;
let hosted: ReturnType<typeof createHostedSessions>;
let base: OAuthPrincipal;
let blobDir: string;
let now: number;
let userId: number;
beforeEach(async () => {
  blobDir = mkdtempSync(join(tmpdir(), "gb-hosted-actors-"));
  database = openDatabase(scratchDbPath(), { blobDir, sessionEnd: sessionEndPort("team") });
  application = createApplication(database.repo);
  const user = await seed(database.repo, tx => database.repo.users.upsertByEmail(tx, "you@example.com", null));
  userId = user.id;
  base = { authed: { user_id: user.id, user_email: user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: "G1", accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
  await liveGrants(database.repo, user.id, ["G1", "G2"]);
  now = Date.now();
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => true }); await hosted.ready;
});
afterEach(async () => { await hosted.close(); await application.stopExpiry(); database.db.close(); rmSync(blobDir, { recursive: true, force: true }); });

// The principal of a request naming `label`, its actor row created as the header's resolution creates it.
async function as(label: string, clientId = OPENCODE_CLIENT): Promise<OAuthPrincipal & { actor: RequestActor }> {
  const made = await seed(database.repo, tx => database.repo.oauth.createActor(tx, { id: `act_${Buffer.from(`${clientId}:${label}`).toString("hex").slice(-16).padStart(16, "0")}`, userId, clientId, label, limits: { cap: 64, activeSince: 0 } }, now));
  if (made.status !== "ok") throw new Error(`actor ${label}: ${made.status}`);
  return { ...base, clientId, actor: { id: made.value.actor.id, label } };
}
const liveRoots = () => database.db.query<{ session_id: string }, [number]>("SELECT session_id FROM hosted_sessions WHERE user_id = ? AND root_session_id IS NULL").all(userId);
async function audits(action: string) {
  await drained(database.repo);
  return database.db.query<{ target: string | null; detail: string; actor_id: string | null }, [string]>("SELECT target, detail, actor_id FROM access_log WHERE action = ? ORDER BY id").all(action)
    .map(r => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
}

test("spec test 4: a handle minted under an actor is session_unknown under another actor, actor-less and under another client", async () => {
  const a = await as("a"), b = await as("b"), other = await as("a", "grayboard-cli-other");
  const root = await mint(hosted, a, "actor-a");
  expect((await resolved(hosted, a, root.session)).id).toBe(root.id);
  for (const p of [b, base, other]) await expect(hosted.resolve(p, root.session, "board_post")).rejects.toHaveProperty("code", "session_unknown");
  // An actor-less handle is valid only actor-less.
  const plain = await mint(hosted, base, "plain");
  await expect(hosted.resolve(a, plain.session, "board_post")).rejects.toHaveProperty("code", "session_unknown");
  // A child registered under the actor's root carries the actor: valid under it, unknown under another.
  const sub = await child(hosted, a, root, "sub-1");
  expect((await resolved(hosted, a, sub.session)).id).toBe(sub.id);
  await expect(hosted.resolve(b, sub.session, "dm_send")).rejects.toHaveProperty("code", "session_unknown");
  // Another agent's handle of the same grant is a policy refusal on the triple: its row names both agents. The
  // grant's row budget (one per ten seconds) spent on it, the later refusals write none.
  const decided = (await audits("authz.decision")).filter(r => r.detail.verb === "hosted.session");
  expect(decided.map(r => [r.target, r.detail.allow, r.detail.rule, r.detail.actor])).toEqual([[root.id, false, "hosted.other_actor", b.actor.id]]);
  expect(await audits("hosted.handle_refused")).toEqual([]);
});

test("spec test 5: bind without a session is get-or-create on the actor's one root, and calls without one are that root's", async () => {
  const a = await as("a");
  const first = await hosted.bind(a, UNBOUND, { name: "x", create: true });
  const { session, id } = first.structuredContent as { session?: string; id: string; actor?: string };
  expect(session).toMatch(/^gbs_/);
  expect(first.structuredContent).toMatchObject({ id, actor: a.actor.id });
  // Presented at its mint: the credential and the header are the proof, so it never ends unconfirmed.
  expect(database.db.query("SELECT presented_at, actor_id FROM hosted_handles WHERE session_id = ?").get(id)).toEqual({ presented_at: now, actor_id: a.actor.id });
  // A second bind without a session adds to the same root and returns no new handle.
  const second = await hosted.bind(a, await hosted.resolve(a, undefined, "bind"), { name: "y", create: true });
  expect(second.structuredContent).toMatchObject({ id, actor: a.actor.id });
  expect((second.structuredContent as { session?: string }).session).toBeUndefined();
  expect(liveRoots()).toEqual([{ session_id: id }]);
  // Every session-scoped tool resolves to it without `session`, reads included.
  for (const tool of ["board_post", "dm_inbox", "board_read", "peer_list", "whoami"]) expect(await hosted.resolve(a, undefined, tool)).toMatchObject({ id });
  const who = await hosted.whoami(a, await hosted.resolve(a, undefined, "whoami"));
  expect(who).toMatchObject({ id, actor: a.actor.id, actor_label: "a", held: ["you@example.com/x", "you@example.com/y"] });
  // The mint's audit carries the actor and its label, in detail and on the row.
  const opened = await audits("hosted.session_opened");
  expect(opened).toHaveLength(1);
  expect(opened[0]!.detail).toMatchObject({ actor: a.actor.id, actor_label: "a" });
  // Another actor of the same principal gets its own root.
  const b = await as("b");
  const other = await mint(hosted, b, "z");
  expect(other.id).not.toBe(id);
  expect(liveRoots()).toHaveLength(2);
});

test("concurrent minting binds of one actor converge on one root holding both names", async () => {
  const a = await as("a");
  const [x, y] = await Promise.all([hosted.bind(a, UNBOUND, { name: "cx", create: true }), hosted.bind(a, UNBOUND, { name: "cy", create: true })]);
  expect(x.structuredContent.id).toBe(y.structuredContent.id);
  expect(liveRoots()).toEqual([{ session_id: x.structuredContent.id }]);
  expect([x, y].filter(r => (r.structuredContent as { session?: string }).session !== undefined)).toHaveLength(1);
  expect(await application.hostedHolds(database.repo.read, x.structuredContent.id)).toEqual(["you@example.com/cx", "you@example.com/cy"]);
});

test("spec test 5 (tail): without a root, a call that needs one is unbound; after the root ends it is session_ended, a read stays the principal's, and bind mints anew", async () => {
  const a = await as("a");
  expect(await hosted.resolve(a, undefined, "board_post")).toEqual(UNBOUND);
  const root = await mint(hosted, a, "gone");
  await hosted.end(a, root);
  const ended = await hosted.resolve(a, undefined, "board_post").then(() => undefined, (e: unknown) => e);
  expect(ended).toMatchObject({ code: "session_ended", extra: { session: { id: root.id, reason: "closed" } } });
  expect(await hosted.resolve(a, undefined, "board_read")).toEqual(UNBOUND);
  // The end's audit names the actor from the root's handle, with no request of the actor in scope.
  const end = (await audits("hosted.session_ended")).find(r => r.target === root.id);
  expect(end).toMatchObject({ actor_id: a.actor.id, detail: { reason: "closed", actor: a.actor.id, actor_label: "a" } });
  // bind without a session mints the actor's next root.
  const next = await hosted.bind(a, await hosted.resolve(a, undefined, "bind"), { name: "again", create: true });
  expect((next.structuredContent as { session?: string }).session).toMatch(/^gbs_/);
  expect(next.structuredContent.id).not.toBe(root.id);
  expect(await hosted.resolve(a, undefined, "board_post")).toMatchObject({ id: next.structuredContent.id });
  await expect(resolved(hosted, a, (next.structuredContent as { session: string }).session)).resolves.toMatchObject({ id: next.structuredContent.id });
});

test("peer_list shows a listed session's actor beside its ID", async () => {
  const a = await as("a");
  const root = await mint(hosted, a, "pl-a");
  const plain = await mint(hosted, base, "pl-plain");
  const listed = await hosted.run(a, root, "peer_list", (session, tx) => application.call(tx, session, "peer_list", { include_offline: true })) as { peers: { handle: string; id?: string; actor?: string }[] };
  const row = (h: string) => listed.peers.find(p => p.handle === h);
  expect(row("you@example.com/pl-a")).toMatchObject({ id: root.id, actor: a.actor.id });
  expect(row("you@example.com/pl-plain")).toMatchObject({ id: plain.id });
  expect(row("you@example.com/pl-plain")!.actor).toBeUndefined();
});

test("a delivery lease opened under an actor is the opener's alone: another actor's request reaches no session through it", async () => {
  const a = await as("a"), b = await as("b");
  const delivery = createDelivery(hosted, { isAuthorized: () => true });
  try {
    const root = await mint(hosted, a, "lease-a");
    const lease = await delivery.open(a, root);
    expect(delivery.sessionOf(a, lease.capability)).toBe(root.id);
    expect(delivery.sessionOf(b, lease.capability)).toBeUndefined();
    expect(delivery.sessionOf(base, lease.capability)).toBeUndefined();
    await expect(delivery.pending(b, root, lease.capability)).rejects.toHaveProperty("code");
  } finally { delivery.close(); }
});

test("spec test 7: revoking an actor ends its root and child with actor_revoked, not another's; its principal can't mint until the restore, which keeps the ID", async () => {
  const a = await as("a"), b = await as("b");
  const root = await mint(hosted, a, "rv-a");
  const sub = await child(hosted, a, root, "rv-sub");
  const other = await mint(hosted, b, "rv-b");
  const revoked = await seed(database.repo, tx => database.repo.oauth.revokeActor(tx, userId, a.actor.id, "you@example.com", now));
  expect(revoked).toMatchObject({ status: "ok", value: { id: a.actor.id, revokedAt: now, revokedBy: "you@example.com" } });
  const handles = (actor: string) => database.db.query<{ session_id: string; end_reason: string | null }, [string]>(
    "SELECT session_id, end_reason FROM hosted_handles WHERE actor_id = ? ORDER BY session_id").all(actor);
  expect(handles(a.actor.id)).toEqual([root.id, sub.id].sort().map(session_id => ({ session_id, end_reason: "actor_revoked" })));
  expect(handles(b.actor.id)).toEqual([{ session_id: other.id, end_reason: null }]);
  expect(liveRoots()).toEqual([{ session_id: other.id }]);
  expect(await hosted.resolve(a, root.session, "board_post").then(() => undefined, (e: unknown) => e)).toMatchObject({ code: "session_ended", extra: { session: { id: root.id, reason: "actor_revoked" } } });
  // A principal that resolved its actor before the revoke still can't mint under it.
  await expect(hosted.bind(a, UNBOUND, { name: "rv-again", create: true })).rejects.toMatchObject({ code: "forbidden", message: "agent revoked" });
  expect(liveRoots()).toEqual([{ session_id: other.id }]);
  // The restore keeps the actor: the same ID mints again.
  expect(await seed(database.repo, tx => database.repo.oauth.restoreActor(tx, userId, a.actor.id))).toMatchObject({ status: "ok", value: { id: a.actor.id, revokedAt: null } });
  const again = await mint(hosted, a, "rv-again");
  expect(database.db.query("SELECT actor_id FROM hosted_handles WHERE session_id = ?").get(again.id)).toEqual({ actor_id: a.actor.id });
});
