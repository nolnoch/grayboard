// #1691 §3: the X-Grayboard-Actor header, resolved by oauth.authenticate over a real repo: get-or-create, the refusals,
// the creation bucket and the active cap, and isAuthorized's per-call revocation check.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { openDatabase } from "./db.ts";
import { createOAuthServer, type OAuthPrincipal } from "./oauth.ts";
import { createActorResolver } from "./actors.ts";
import { CLI_CLIENT_ID, OPENCODE_CLIENT } from "./oauth-config.ts";
import { ACTOR_TOUCH_MS, DEFAULT_ACTOR_CAPS, type ActorCaps } from "./oauth-types.ts";
import { DEFAULT_HANDLE_RETENTION_SECONDS } from "./retention.ts";
import { issueOAuth, rotateOAuth, type IssuedOAuth } from "../../tests/helpers/oauth.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { drained, exec } from "../../tests/support/repo_sql.ts";
import { actorRefusalCount } from "./metrics.ts";

let store: ReturnType<typeof openDatabase>;
let oauth: ReturnType<typeof createOAuthServer>;
let issued: IssuedOAuth;
let dir: string;
let now: number;
const origin = "https://grayboard.example.com";
const resource = `${origin}/hosted/mcp`;
function open(actors?: ActorCaps) {
  oauth?.close();
  oauth = createOAuthServer(store.repo, { store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: `${origin}:443/hosted`, messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES, ...(actors ? { actors } : {}) }, { now: () => now });
}
beforeEach(async () => {
  now = Date.now();
  dir = mkdtempSync(join(tmpdir(), "gb-actors-"));
  store = openDatabase(join(dir, "bus.db"), { blobDir: dir });
  open();
  issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
});
afterEach(() => {
  oauth.close();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const request = (token: string, ...labels: string[]) => {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  for (const l of labels) headers.append("X-Grayboard-Actor", l);
  return new Request(resource, { headers });
};
const auth = (labels: string[], token = issued.token, r?: Parameters<typeof oauth.authenticate>[2]) => oauth.authenticate(request(token, ...labels), ["grayboard:tools"], r);
async function principal(...labels: string[]): Promise<OAuthPrincipal> {
  const p = await auth(labels);
  if (p instanceof Response) throw new Error(`refused ${p.status}: ${await p.text()}`);
  return p;
}
async function refused(p: Promise<OAuthPrincipal | Response>): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await p;
  if (!(r instanceof Response)) throw new Error("expected a refusal");
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
const actorRows = () => store.db.query<{ id: string; label: string; revoked_at: number | null }, []>("SELECT id, label, revoked_at FROM oauth_actors ORDER BY created_at, id").all();
async function audits(action: string) {
  await drained(store.repo);
  return store.db.query<{ actor: string | null; target: string | null; detail: string | null }, [string]>("SELECT actor, target, detail FROM access_log WHERE action = ? ORDER BY id").all(action)
    .map(r => ({ ...r, detail: r.detail === null ? null : JSON.parse(r.detail) as Record<string, unknown> }));
}
const revoke = async (id: string) =>
  expect((await store.repo.write(tx => store.repo.oauth.revokeActor(tx, issued.authed.user_id, id, "alice@example.com", now))).status).toBe("ok");
const restore = async (id: string) => expect((await store.repo.write(tx => store.repo.oauth.restoreActor(tx, issued.authed.user_id, id))).status).toBe("ok");

test("a request without the header is actor-less and creates nothing", async () => {
  const p = await principal();
  expect(p.actor).toBeNull();
  expect(p.writable).toBe(true);
  expect(actorRows()).toEqual([]);
});

test("the first request naming a label creates its actor; later ones, concurrent ones included, reach the same row", async () => {
  const [a, b] = await Promise.all([principal("run-1"), principal("run-1")]);
  expect(a.actor?.id).toMatch(/^act_[0-9a-f]{16}$/);
  expect(b.actor).toEqual(a.actor);
  expect((await principal("run-1")).actor).toEqual(a.actor!);
  expect(a.actor!.label).toBe("run-1");
  expect(actorRows()).toEqual([{ id: a.actor!.id, label: "run-1", revoked_at: null }]);
  expect(await audits("oauth.actor_created")).toEqual([{ actor: "alice@example.com", target: a.actor!.id, detail: { actor: a.actor!.id, label: "run-1", client: OPENCODE_CLIENT } }]);
  // Another label is another actor.
  expect((await principal("run-2")).actor!.id).not.toBe(a.actor!.id);
  // A new token of the same grant reaches the same actor.
  const rotated = await rotateOAuth(store.repo, issued, issued.refreshToken, now);
  expect(rotated.status).toBe("ok");
  const renewed = await auth(["run-1"], rotated.access);
  expect(renewed instanceof Response ? renewed.status : renewed.actor).toEqual(a.actor!);
});

test("an empty, repeated or out-of-grammar label is 400 invalid_request, audited once per window, and creates nothing", async () => {
  for (const labels of [[""], ["a@b"], ["a/b"], ["x".repeat(65)], ["sp ace"], ["one", "two"], ["same", "same"]]) {
    const r = await refused(auth(labels));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("invalid_request");
  }
  expect(actorRows()).toEqual([]);
  expect((await audits("oauth.actor_refused")).map(a => a.detail)).toEqual([{ reason: "invalid", client_id: OPENCODE_CLIENT }]);
  // The longest label passes.
  expect((await principal("x".repeat(64))).actor!.label).toHaveLength(64);
});

test("the CLI's client can't name an agent: 403 forbidden", async () => {
  const cli = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, CLI_CLIENT_ID);
  const r = await refused(auth(["run-1"], cli.token));
  expect(r).toEqual({ status: 403, body: { code: "forbidden", message: "the CLI's credential can't name an agent" } });
  expect(actorRows()).toEqual([]);
  expect((await audits("oauth.actor_refused")).map(a => a.detail)).toEqual([{ reason: "cli", client_id: CLI_CLIENT_ID, label: "run-1" }]);
});

test("a read-only grant can't name an agent: 403 forbidden; its actor-less calls still authenticate", async () => {
  const ro = await issueOAuth(store.repo, resource, "bob@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT, undefined, false);
  const r = await refused(auth(["run-1"], ro.token));
  expect(r).toEqual({ status: 403, body: { code: "forbidden", message: "a read-only grant can't name an agent" } });
  const plain = await auth([], ro.token);
  expect(plain instanceof Response ? plain.status : plain.writable).toBe(false);
  expect(actorRows()).toEqual([]);
});

test("a revoked actor refuses its label (403 agent revoked), under a new grant too, and a principal resolved before the revoke stops authorizing until the restore", async () => {
  const p = await principal("run-1");
  expect(await oauth.isAuthorized(p)).toBe(true);
  expect(oauth.peekAuthorized(p, store.repo.authPeek()!)).not.toBe(false);
  await revoke(p.actor!.id);
  expect(await oauth.isAuthorized(p)).toBe(false);
  expect(oauth.peekAuthorized(p, store.repo.authPeek()!)).not.toBe(true);
  expect(await refused(auth(["run-1"]))).toEqual({ status: 403, body: { code: "forbidden", message: "agent revoked" } });
  // The label stays revoked: no new row behind it.
  expect(actorRows()).toEqual([{ id: p.actor!.id, label: "run-1", revoked_at: now }]);
  // The credential's actor-less calls and other labels are unaffected.
  expect((await principal()).actor).toBeNull();
  expect((await principal("run-2")).actor!.label).toBe("run-2");
  // A new grant of the same client is the same (user, client): the label stays refused under it.
  const regranted = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  expect(await refused(auth(["run-1"], regranted.token))).toEqual({ status: 403, body: { code: "forbidden", message: "agent revoked" } });
  // The restore brings back the same actor: the old principal authorizes again and the label resolves to its ID.
  await restore(p.actor!.id);
  expect(await oauth.isAuthorized(p)).toBe(true);
  expect((await auth(["run-1"], regranted.token) as OAuthPrincipal).actor).toEqual(p.actor!);
  expect(actorRows().find(a => a.label === "run-1")).toEqual({ id: p.actor!.id, label: "run-1", revoked_at: null });
  expect(actorRows()).toHaveLength(2);
});

test("an actor pruned and recreated under its label isn't the principal's actor", async () => {
  const p = await principal("run-1");
  await exec(store.repo, "DELETE FROM oauth_actors WHERE id = ?", p.actor!.id);
  expect(await oauth.isAuthorized(p)).toBe(false);
  const again = await principal("run-1");
  expect(again.actor!.id).not.toBe(p.actor!.id);
  expect(await oauth.isAuthorized(p)).toBe(false);
  expect(await oauth.isAuthorized(again)).toBe(true);
});

test("inside a body a label never creates: an unknown one is 403", async () => {
  const known = await principal("run-1");
  const results = await store.repo.write(async tx => [await auth(["run-1"], issued.token, tx), await auth(["run-2"], issued.token, tx)]);
  const [inBody, unknown] = results;
  expect(inBody instanceof Response ? inBody.status : inBody.actor).toEqual(known.actor!);
  expect(unknown instanceof Response ? [unknown.status, (await unknown.json() as { message: string }).message] : unknown).toEqual([403, "agent unknown"]);
  expect(actorRows().map(a => a.label)).toEqual(["run-1"]);
});

test("the active cap refuses a new label 429 rate_limited; known labels still pass, and an inactive actor frees its place", async () => {
  open({ ...DEFAULT_ACTOR_CAPS, perClient: 2 });
  await principal("run-1"); await principal("run-2");
  const counted = actorRefusalCount("create_cap");
  const r = await refused(auth(["run-3"]));
  expect(r.status).toBe(429);
  expect(actorRefusalCount("create_cap")).toBe(counted + 1);
  expect(r.body).toMatchObject({ jsonrpc: "2.0", id: null, error: { data: { code: "rate_limited" } } });
  expect((r.body.error as { data: { retry_after_ms: number } }).data.retry_after_ms).toBeGreaterThanOrEqual(60_000);
  expect((await principal("run-1")).actor!.label).toBe("run-1");
  expect((await audits("oauth.actor_refused")).map(a => a.detail)).toEqual([{ reason: "cap", client_id: OPENCODE_CLIENT, label: "run-3" }]);
  // Past the handle retention with no live handle, both are inactive: a new label fits. A revoked actor never counts.
  now += DEFAULT_HANDLE_RETENTION_SECONDS * 1000 + 1;
  issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  const fresh = await principal("run-3");
  await revoke(fresh.actor!.id);
  await principal("run-4");
  expect(actorRows().map(a => a.label).sort()).toEqual(["run-1", "run-2", "run-3", "run-4"]);
});

test("the creation bucket spends only on creations: a known label's calls never do", async () => {
  open({ ...DEFAULT_ACTOR_CAPS, createsPerMinute: 2 });
  await principal("run-1");
  for (let i = 0; i < 5; i++) await principal("run-1");
  await principal("run-2");
  const counted = actorRefusalCount("create_rate");
  const r = await refused(auth(["run-3"]));
  expect(r.status).toBe(429);
  expect((r.body.error as { data: { code: string; retry_after_ms: number } }).data).toMatchObject({ code: "rate_limited" });
  // Audit 9 of #1710: each refused creation is counted, the audit row aside.
  expect(actorRefusalCount("create_rate")).toBe(counted + 1);
  expect((await principal("run-2")).actor!.label).toBe("run-2");
  // The bucket is per (user, client): another user's labels are unaffected.
  const bob = await issueOAuth(store.repo, resource, "bob@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  expect(await auth(["run-3"], bob.token)).not.toBeInstanceOf(Response);
  // It refills: a minute later the label is created.
  now += 60_000;
  expect((await principal("run-3")).actor!.label).toBe("run-3");
});

// Audit 3 of #1710: the bucket is taken before the create's write, so concurrent new labels can't all pass one check.
// Mutation: check, await the write, then spend (six concurrent labels all create).
test("concurrent new labels create no more than the creation bucket holds", async () => {
  open({ ...DEFAULT_ACTOR_CAPS, createsPerMinute: 2 });
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => auth([`burst-${i}`])));
  expect(results.filter(r => r instanceof Response).map(r => (r as Response).status)).toEqual([429, 429, 429, 429]);
  expect(actorRows()).toHaveLength(2);
});

// Audit 8 of #1710: last_used_at moves at most hourly, so a handle retention under an hour would prune an actor in use.
// Actor retention is at least two touch intervals. Mutation: retention = the handle retention (the actor is pruned).
test("a handle retention under an hour doesn't prune an actor used within two touch intervals", async () => {
  const resolver = createActorResolver({ repo: store.repo, handleRetentionSeconds: 60, now: () => now });
  await principal("busy");
  now += 30 * 60_000;
  await store.repo.write(tx => resolver.prune(tx));
  expect(actorRows().map(a => a.label)).toEqual(["busy"]);
  now += 2 * ACTOR_TOUCH_MS;
  await store.repo.write(tx => resolver.prune(tx));
  expect(actorRows()).toEqual([]);
});

test("a service principal counts against the service cap, a person's client against the client cap", async () => {
  const resolver = createActorResolver({ repo: store.repo, caps: { perClient: 1, perService: 2, createsPerMinute: 600 }, now: () => now });
  const service = { ...issued.authed, kind: "service" as const };
  const ask = (label: string, authed = issued.authed) => resolver.resolve(request(issued.token, label), { authed, clientId: OPENCODE_CLIENT, writable: true });
  expect(await ask("svc-1", service)).toMatchObject({ label: "svc-1" });
  expect(await ask("svc-2", service)).toMatchObject({ label: "svc-2" });
  expect(((await ask("svc-3", service)) as Response).status).toBe(429);
  const other = await issueOAuth(store.repo, resource, "carol@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  expect(await ask("p-1", other.authed)).toMatchObject({ label: "p-1" });
  expect(((await ask("p-2", other.authed)) as Response).status).toBe(429);
});

// Spec test 3's tail (#1691 §2): a launcher with a new label per run fills nothing. 1000 actors on day one go inactive;
// the sweep's prune deletes them (audited with the count), never a revoked one, and day two's 1000 new labels are all
// admitted under a 1000 cap. Mutation: prune with activeSince = now (day two's actors go too), or drop the revoked guard.
test("2000 labels across two days at 1000 active stay admissible; the prune takes the inactive and keeps the revoked", async () => {
  open({ ...DEFAULT_ACTOR_CAPS, perClient: 1000, createsPerMinute: 1_000_000 });
  const resolver = createActorResolver({ repo: store.repo, caps: { ...DEFAULT_ACTOR_CAPS, perClient: 1000 }, now: () => now });
  const day = async (d: number) => { for (let i = 0; i < 1000; i++) await principal(`run-${d}-${i}`); };
  await day(1);
  expect(await refused(auth(["run-1-extra"]))).toMatchObject({ status: 429 });
  await revoke(actorRows().find(a => a.label === "run-1-0")!.id);
  now += DEFAULT_HANDLE_RETENTION_SECONDS * 1000 + 1;
  issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  await store.repo.write(tx => resolver.prune(tx));
  expect(actorRows().map(a => a.label)).toEqual(["run-1-0"]);
  expect((await audits("oauth.actors_pruned")).map(a => a.detail)).toEqual([{ count: 999 }]);
  await day(2);
  expect(actorRows()).toHaveLength(1001);
  // A prune with nothing inactive deletes nothing and writes no row.
  await store.repo.write(tx => resolver.prune(tx));
  expect(await audits("oauth.actors_pruned")).toHaveLength(1);
}, 60_000);

// Spec test 11's last_used_at clause (#1691 §2): written at creation, then by the first request an hour after, once
// however many requests race past the hour; a body's re-check never writes. Mutation: touch on every resolve (the spy
// counts each call), or drop the single-flight (ten concurrent calls write ten times).
test("last_used_at moves at most once an hour, by one write however many calls race past the hour", async () => {
  const touches = spyOn(store.repo.oauth, "touchActor");
  try {
    const created = now;
    const a = await principal("run-1");
    const lastUsed = () => actorRows().length && store.db.query<{ last_used_at: number }, [string]>("SELECT last_used_at FROM oauth_actors WHERE id = ?").get(a.actor!.id)!.last_used_at;
    expect(lastUsed()).toBe(created);
    now += ACTOR_TOUCH_MS - 1;
    for (let i = 0; i < 5; i++) await principal("run-1");
    expect(touches).toHaveBeenCalledTimes(0);
    now += 1;
    issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
    await Promise.all(Array.from({ length: 10 }, () => principal("run-1")));
    expect(touches).toHaveBeenCalledTimes(1);
    expect(lastUsed()).toBe(now);
    for (let i = 0; i < 5; i++) await principal("run-1");
    // A body's re-check (`r`) reads the label and never writes.
    now += ACTOR_TOUCH_MS;
    issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
    expect(await oauth.authenticate(request(issued.token, "run-1"), ["grayboard:tools"], store.repo.read)).not.toBeInstanceOf(Response);
    expect(touches).toHaveBeenCalledTimes(1);
    await principal("run-1");
    expect(touches).toHaveBeenCalledTimes(2);
    expect(lastUsed()).toBe(now);
  } finally { touches.mockRestore(); }
});
