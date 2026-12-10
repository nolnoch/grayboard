import { DEFAULT_HELLO_LIMIT, DEFAULT_AUTH_FAIL_LIMIT } from "../../src/server/rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { startServer } from "../../src/server/app.ts";
import { MCP_PROTOCOL_VERSIONS } from "../../src/server/mcp.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { OPENCODE_CLIENT } from "../../src/server/oauth-config.ts";
import { bindFixture, type ClientSession, withSession } from "../helpers/hosted.ts";
import { hashToken } from "../../src/server/auth.ts";
import { type AppSession, signedIn } from "../support/app_session.ts";
import { ATTACHMENT_LIMITS_CAPABILITY, DEFAULT_ATTACHMENT_LIMITS } from "../../src/shared/attachments.ts";
import { OAUTH_TTL } from "../../src/server/oauth-types.ts";
import { scratchDbPath } from "../support/scratch_db.ts";
import { seed } from "../support/seed.ts";
import { NO_MEMBER_AUTHORITY } from "../../src/server/store/identity.ts";

let app: ReturnType<typeof startServer>;
let base: string, dir: string, clock: number;
const clients: Client[] = [];
const appSessions: AppSession[] = [];
const publicUrl = "https://grayboard.example.com:443/hosted";
beforeEach(() => {
  clock = Date.now();
  dir = mkdtempSync(join(tmpdir(), "gb-mcp-resources-"));
  app = startServer({ store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl, messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { hostname: "127.0.0.1", background: false, helloLimit: { burst: 1000, perSec: 1000 }, oauth: { now: () => clock } });
  base = `http://127.0.0.1:${app.server.port}`;
});
afterEach(async () => {
  for (const s of appSessions.splice(0)) s.close();
  await Promise.all(clients.splice(0).map(c => c.close()));
  await app.stop();
  expect(app.mcp.activeGetStreams).toBe(0);
  expect(app.mcp.activeContexts).toBe(app.mcp.activeGetStreams);
  expect(app.mcp.activeResourceContexts).toBe(app.mcp.activeGetStreams);
  expect(app.mcp.activeLeases).toBe(0);
  app.db.close();
  rmSync(dir, { recursive: true, force: true });
});
const issue = (email = "alice@example.com", scopes = ["grayboard:tools", "grayboard:delivery"]) => issueOAuth(app.repo, app.oauth.resource, email, scopes, clock, OPENCODE_CLIENT);
// A client of `role` bound to `identity` on `session`: a fresh session mints on its bind; a native and a subscriber
// connection pass one session to act as one hosted session's two roles.
async function connect(token: string, version = "2026-07-28", role?: string, identity = "be", session: ClientSession = {}) {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (role !== undefined) headers.set("X-Grayboard-Client", role);
  const client = new Client({ name: "resource-test", version: "1" }, {
    supportedProtocolVersions: [version], versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" },
  });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
    fetch: async (input, init) => {
      const request = await withSession(new Request(input, init), session);
      headers.forEach((value, key) => request.headers.set(key, value));
      return fetch(request);
    },
  }));
  await bindFixture(client, session, identity);
  return { client, headers, session };
}
function value(result: Awaited<ReturnType<Client["callTool"]>>) {
  if (result.isError) throw new Error(JSON.stringify(result));
  const first = result.content?.[0];
  if (first?.type !== "text") throw new Error("expected JSON tool content");
  return JSON.parse(first.text);
}
async function read(client: Client, uri: string) {
  const result = await client.readResource({ uri });
  if (client.getNegotiatedProtocolVersion() === "2026-07-28") expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  const first = result.contents[0];
  if (!first || !("text" in first)) throw new Error("expected JSON resource content");
  expect(first.mimeType).toBe("application/json");
  return JSON.parse(first.text);
}
const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
async function open(client: Client, headers: Headers) {
  const lease = value(await call(client, "delivery_open"));
  headers.set("X-Grayboard-Lease", lease.capability);
  return lease;
}

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: native and subscriber catalogs, reads and explicit control on one grant`, async () => {
  const grant = await issue();
  const native = await connect(grant.token, version);
  expect(native.client.getServerCapabilities()?.resources).toEqual({ subscribe: true });
  expect(native.client.getServerCapabilities()?.tools?.listChanged).toBe(false);
  expect(native.client.getServerCapabilities()?.experimental).toEqual({ [ATTACHMENT_LIMITS_CAPABILITY]: DEFAULT_ATTACHMENT_LIMITS });
  expect((await native.client.listTools()).tools.some(t => t.name.startsWith("delivery_"))).toBe(false);
  await expect(call(native.client, "delivery_open")).rejects.toThrow("not found");
  expect((await native.client.listResourceTemplates()).resourceTemplates).toEqual([]);
  const who = value(await call(native.client, "whoami"));
  expect(who).toMatchObject({ primary: "alice@example.com/be" });
  const identity = { identity_full: "alice@example.com/be" };
  await expect(read(native.client, "grayboard://identity")).rejects.toThrow();
  value(await call(native.client, "board_create", { name: "e2e", purpose: "fixtures" }));
  for (let i = 0; i < 23; i++) value(await call(native.client, "board_post", { board: "e2e", body: `post ${i}` }));
  const listed = await native.client.listResources();
  expect(listed.resources.map(r => r.uri)).toEqual(["grayboard://boards/e2e"]);
  if (version === "2026-07-28") expect(listed).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  const snapshot = await read(native.client, "grayboard://boards/e2e");
  expect(snapshot.posts).toHaveLength(20);
  expect(snapshot.posts[0].body).toBe("post 3");
  expect(snapshot.next_before_id).toBe(snapshot.posts[0].id);
  const older = await read(native.client, `grayboard://boards/e2e?limit=100&before_id=${snapshot.next_before_id}`);
  expect(older.posts.map((p: { body: string }) => p.body)).toEqual(["post 0", "post 1", "post 2"]);
  expect(older.next_before_id).toBeNull();
  await expect(read(native.client, "grayboard://inbox")).rejects.toThrow();
  expect(app.mcp.activeLeases).toBe(0);
  const sub = await connect(grant.token, version, "subscriber", "be", native.session);
  expect((await sub.client.listResources()).resources.map(r => r.uri)).toEqual(["grayboard://inbox"]);
  // The subscriber's whoami is the native one's less the session's own instructions, which are the agent's (#1690 §3),
  // plus the presented token's expiry (#1691 §6c), which only the subscriber's carries.
  const { instructions, ...shared } = who;
  expect(instructions).toEqual(expect.any(String));
  expect(who).not.toHaveProperty("token_expires_at");
  expect(value(await call(sub.client, "whoami"))).toEqual({ ...shared, token_expires_at: expect.any(Number) });
  expect((await sub.client.listTools()).tools.map(t => t.name)).toEqual(["whoami", "session_update", "bind", "unbind", "session_register", "session_end", "delivery_open", "delivery_renew", "delivery_receipt", "delivery_release"]);
  await expect(call(sub.client, "dm_send", { to: "be", body: "not exposed" })).rejects.toThrow("not found");
  await expect(read(sub.client, "grayboard://boards/e2e")).rejects.toThrow();
  await expect(read(sub.client, "grayboard://inbox")).rejects.toThrow();
  expect(app.mcp.activeLeases).toBe(0);
  const lease = await open(sub.client, sub.headers);
  expect(lease.identity.identity_full).toBe(identity.identity_full);
  expect(app.mcp.activeLeases).toBe(1);
  const sent = value(await call(native.client, "dm_send", { to: "be", body: "durable", pending: true }));
  expect(sent.delivered_now).toBe(true);
  const pending = await read(sub.client, "grayboard://inbox");
  expect(pending).toMatchObject({ items: [{ id: `direct:${sent.message_id}`, actionable: true, event: { kind: "direct", message: { body: "durable" } } }] });
  expect(await read(sub.client, "grayboard://inbox")).toEqual(pending);
  expect(await app.repo.cursors.directFor(app.repo.read, identity.identity_full)).toBe(0);
  value(await call(sub.client, "delivery_renew"));
  value(await call(sub.client, "delivery_receipt", { ids: pending.items.map((i: { id: string }) => i.id) }));
  value(await call(sub.client, "delivery_receipt", { ids: pending.items.map((i: { id: string }) => i.id) }));
  expect(await read(sub.client, "grayboard://inbox")).toEqual({ items: [] });
  expect(await app.repo.cursors.directFor(app.repo.read, identity.identity_full)).toBe(sent.message_id);
  expect(app.db.query("SELECT * FROM dm_acks WHERE message_id=?").all(sent.message_id)).toEqual([]);
  value(await call(sub.client, "delivery_release"));
  expect(app.mcp.activeLeases).toBe(0);
  expect((await call(sub.client, "delivery_renew")).isError).toBe(true);
  expect(app.mcp.activeContexts).toBe(app.mcp.activeGetStreams);
  expect(app.mcp.activeResourceContexts).toBe(app.mcp.activeGetStreams);
});

// A subscriber's reads reach a session only through its lease (#1690 §5): another session of the lease's grant reads
// the lease's inbox with it, but controls the lease with its own session, which differs.
for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: lease header binds user, grant and role on every read, and its session on every control`, async () => {
  const grant = await issue();
  const subscriber = await connect(grant.token, version, "subscriber");
  const lease = await open(subscriber.client, subscriber.headers);
  const otherGrant = await issue();
  const candidates = [
    { ...await connect(grant.token, version, "subscriber", "fe"), reads: true },
    { ...await connect((await issue("bob@example.com")).token, version, "subscriber"), reads: false },
    { ...await connect(otherGrant.token, version, "subscriber"), reads: false },
    { ...await connect(grant.token, version, undefined, "be", subscriber.session), reads: false },
  ];
  for (const { client, headers, reads } of candidates) {
    headers.set("X-Grayboard-Lease", lease.capability);
    if (reads) expect(await read(client, "grayboard://inbox")).toEqual(await read(subscriber.client, "grayboard://inbox"));
    else await expect(read(client, "grayboard://inbox")).rejects.toThrow();
    for (const name of ["delivery_renew", "delivery_release", "delivery_receipt"]) {
      const refused = await call(client, name, name === "delivery_receipt" ? { ids: [] } : {}).then(r => r.isError, () => true);
      expect(refused).toBe(true);
    }
  }
  subscriber.headers.set("X-Grayboard-Lease", "x".repeat(43));
  await expect(read(subscriber.client, "grayboard://inbox")).rejects.toThrow();
  subscriber.headers.set("X-Grayboard-Lease", lease.capability);
  expect(value(await call(subscriber.client, "delivery_renew")).capability).toBe(lease.capability);
  expect(app.mcp.activeLeases).toBe(1);
});

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: role scopes and strict schema/URI validation do not confer ownership`, async () => {
  const tools = await issue("alice@example.com", ["grayboard:tools"]);
  const delivery = await issue("alice@example.com", ["grayboard:delivery"]);
  await expect(connect(tools.token, version, "subscriber")).rejects.toThrow();
  await expect(connect(delivery.token, version)).rejects.toThrow();
  for (const role of ["native", "Subscriber", "subscriber, subscriber", ""]) {
    const res = await fetch(base + "/mcp", { headers: { Authorization: `Bearer ${tools.token}`, "X-Grayboard-Client": role } });
    expect(res.status).toBe(400);
    await res.arrayBuffer();
  }
  for (const [role, token, required] of [["subscriber", tools.token, "grayboard:delivery"], [undefined, delivery.token, "grayboard:tools"]] as const) {
    const res = await fetch(base + "/mcp", { headers: { Authorization: `Bearer ${token}`, ...(role ? { "X-Grayboard-Client": role } : {}) } });
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toContain(`scope="${required}"`);
    await res.arrayBuffer();
  }
  const native = await connect(tools.token, version);
  value(await call(native.client, "board_create", { name: "e2e", purpose: "fixtures" }));
  for (const suffix of ["%652e", "e2e/", "e2e#x", "e2e?", "e2e?limit=0", "e2e?limit=101", "e2e?limit=01", "e2e?limit=1&limit=2", "e2e?unknown=1", "e2e?limit=1?ignored=1", "e2e?before_id=2&limit=1", "e2e?before_id=9007199254740992"]) {
    await expect(read(native.client, `grayboard://boards/${suffix}`)).rejects.toThrow();
  }
  const sub = await connect(delivery.token, version, "subscriber", "be", native.session);
  for (const args of [{ capability: "x" }, { path: "/private/file" }]) expect((await call(sub.client, "delivery_open", args)).isError).toBe(true);
  expect(app.mcp.activeLeases).toBe(0);
  await open(sub.client, sub.headers);
  for (const args of [{ ids: ["x", "x"] }, { ids: Array.from({ length: 101 }, (_, i) => String(i)) }, { ids: [], capability: "x" }]) {
    expect((await call(sub.client, "delivery_receipt", args)).isError).toBe(true);
  }
  if (version === "2026-07-28") {
    await expect(sub.client.subscribeResource({ uri: "grayboard://inbox" })).rejects.toThrow();
    const subscription = await sub.client.listen({ resourceSubscriptions: ["grayboard://inbox"] });
    expect(subscription.honoredFilter).toEqual({ resourceSubscriptions: ["grayboard://inbox"] });
    await subscription.close();
  } else {
    expect(await sub.client.subscribeResource({ uri: "grayboard://inbox" })).toEqual({});
  }
});

test("board catalog pages are visible/bounded; private reads recheck membership without attention or ownership", async () => {
  const grant = await issue();
  const alice = grant.authed.user_id;
  const bob = await issue("bob@example.com");
  const team = await seed(app.repo, async (tx) => {
    const t = await app.repo.teams.create(tx, "private", alice);
    await app.repo.teams.addMember(tx, t.id, alice, NO_MEMBER_AUTHORITY);
    return t;
  });
  const native = await connect(grant.token);
  const other = await connect(bob.token);
  for (let i = 0; i < 102; i++) value(await call(native.client, "board_create", { name: `page${String(i).padStart(3, "0")}`, purpose: "pagination" }));
  const first = await other.client.request({ method: "resources/list", params: {} });
  expect(first.resources).toHaveLength(100);
  expect(first.nextCursor).toBe("page099");
  expect(first.resources.some(r => r.uri.includes("private"))).toBe(false);
  const second = await other.client.listResources({ cursor: first.nextCursor });
  expect(second.resources.map(r => r.uri)).toEqual(["grayboard://boards/page100", "grayboard://boards/page101"]);
  expect(second.nextCursor).toBeUndefined();
  await expect(read(other.client, "grayboard://boards/private")).rejects.toThrow("resource not found");
  await expect(read(other.client, "grayboard://boards/absent")).rejects.toThrow("resource not found");
  const before = app.db.query("SELECT * FROM subscriptions WHERE handle=?").all("alice@example.com/be");
  const peers = value(await call(other.client, "peer_list", { include_offline: true }));
  expect(peers.peers.find((p: { handle: string }) => p.handle === "alice@example.com/be")).toMatchObject({ online: false });
  expect(await read(native.client, "grayboard://boards/private")).toHaveProperty("posts");
  expect(app.db.query("SELECT * FROM subscriptions WHERE handle=?").all("alice@example.com/be")).toEqual(before);
  await seed(app.repo, (tx) => app.repo.teams.removeMember(tx, team.id, alice, NO_MEMBER_AUTHORITY));
  await expect(read(native.client, "grayboard://boards/private")).rejects.toThrow("resource not found");
  expect((await native.client.listResources({ cursor: "page101" })).resources).toEqual([]);
  expect(app.mcp.activeLeases).toBe(0);
});

test("issued contiguous DM prefix receipts survive lost responses, but not out-of-order or unissued IDs", async () => {
  const grant = await issue();
  const native = await connect(grant.token);
  const sub = await connect(grant.token, "2026-07-28", "subscriber", "be", native.session);
  await open(sub.client, sub.headers);
  const one = value(await call(native.client, "dm_send", { to: "be", body: "one" })).message_id;
  const two = value(await call(native.client, "dm_send", { to: "be", body: "two" })).message_id;
  expect((await call(sub.client, "delivery_receipt", { ids: [`direct:${one}`] })).isError).toBe(true);
  await read(sub.client, "grayboard://inbox");
  expect((await call(sub.client, "delivery_receipt", { ids: [`direct:${two}`] })).isError).toBe(true);
  expect(await app.repo.cursors.directFor(app.repo.read, "alice@example.com/be")).toBe(0);
  value(await call(sub.client, "delivery_receipt", { ids: [`direct:${one}`] }));
  value(await call(sub.client, "delivery_receipt", { ids: [`direct:${one}`, `direct:${two}`] }));
  expect(await app.repo.cursors.directFor(app.repo.read, "alice@example.com/be")).toBe(two);
});

test("wire board receipts bind the issued snapshot and reject removed private-board membership", async () => {
  const alice = await issue();
  const bob = await issue("bob@example.com");
  const team = await seed(app.repo, async (tx) => {
    const t = await app.repo.teams.create(tx, "private", alice.authed.user_id);
    await app.repo.teams.addMember(tx, t.id, alice.authed.user_id, NO_MEMBER_AUTHORITY);
    await app.repo.teams.addMember(tx, t.id, bob.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const sender = await connect(alice.token);
  const reader = await connect(bob.token);
  const sub = await connect(bob.token, "2026-07-28", "subscriber", "be", reader.session);
  await open(sub.client, sub.headers);
  value(await call(sender.client, "board_create", { name: "e2e", purpose: "fixtures" }));
  expect((await call(reader.client, "board_subscribe", { board: "e2e", mode: "digest" })).isError).not.toBe(true);
  value(await call(sender.client, "board_post", { board: "e2e", body: "one" }));
  const issued = (await read(sub.client, "grayboard://inbox")).items[0];
  expect(issued).toMatchObject({ actionable: false, event: { kind: "board", item: { kind: "digest", unread: 1 } } });
  const latest = value(await call(sender.client, "board_post", { board: "e2e", body: "two" }));
  value(await call(sub.client, "delivery_receipt", { ids: [issued.id] }));
  value(await call(sub.client, "delivery_receipt", { ids: [issued.id] }));
  const state = app.db.query<{ cursor: number; notified_id: number }, []>("SELECT cursor, notified_id FROM subscriptions WHERE board='e2e' AND handle='bob@example.com/be'").get()!;
  expect(state.cursor).toBe(0);
  expect(state.notified_id).toBe(issued.event.item.latest.id);
  expect(state.notified_id).toBeLessThan(latest.post_id);
  // Alice's mention wakes bob's agent only under a grant (#806).
  await seed(app.repo, (tx) => app.repo.teams.setPolicy(tx, team.id, "collaborative"));
  value(await call(sender.client, "board_post", { board: "private", body: "@bob@example.com/be private" }));
  const privateItem = (await read(sub.client, "grayboard://inbox")).items.find((i: { event: { kind: string; item?: { kind: string; post?: { board: string } } } }) => i.event.kind === "board" && i.event.item?.kind === "push" && i.event.item.post?.board === "private");
  expect(privateItem).toMatchObject({ actionable: true, event: { kind: "board", item: { kind: "push" } } });
  await seed(app.repo, (tx) => app.repo.teams.removeMember(tx, team.id, bob.authed.user_id, NO_MEMBER_AUTHORITY));
  expect((await call(sub.client, "delivery_receipt", { ids: [privateItem.id] })).isError).toBe(true);
  expect((await read(sub.client, "grayboard://inbox")).items.map((i: { id: string }) => i.id)).not.toContain(privateItem.id);
});

test("fresh access of the same grant continues a lease; revoked access cannot; a replacement grant's call attaches and closes it", async () => {
  const grant = await issue();
  const sub = await connect(grant.token, "2026-07-28", "subscriber");
  const lease = await open(sub.client, sub.headers);
  const token = randomBytes(32).toString("base64url");
  const rotated = await seed(app.repo, tx => app.repo.oauth.rotateRefresh(tx, { clientId: grant.binding.clientId, resource: grant.binding.resource, scopes: grant.binding.scopes, refreshHash: hashToken(grant.refreshToken), tokens: {
    ...grant.tokens, accessHash: hashToken(token), refreshHash: hashToken(randomBytes(32).toString("base64url")), accessExpiresAt: clock + OAUTH_TTL.access, refreshExpiresAt: clock + OAUTH_TTL.refresh,
  } }, clock));
  expect(rotated.status).toBe("ok");
  await seed(app.repo, tx => app.repo.oauth.revokeToken(tx, grant.tokens.accessHash, grant.binding.clientId, clock));
  await expect(read(sub.client, "grayboard://inbox")).rejects.toThrow();
  sub.headers.set("Authorization", `Bearer ${token}`);
  expect(value(await call(sub.client, "delivery_renew")).capability).toBe(lease.capability);
  expect(value(await call(sub.client, "whoami"))).toMatchObject({ primary: "alice@example.com/be" });
  // Delivery upkeep under another writable grant of the same authContext attaches the ownership to it before the
  // tool runs and closes the open lease (#1690 §2): the release is refused, and a move back can't revive the lease.
  sub.headers.set("Authorization", `Bearer ${(await issue()).token}`);
  expect((await call(sub.client, "delivery_release")).isError).toBe(true);
  sub.headers.set("Authorization", `Bearer ${token}`);
  expect((await call(sub.client, "delivery_renew")).structuredContent).toMatchObject({ code: "not_found" });
  expect((await open(sub.client, sub.headers)).capability).not.toBe(lease.capability);
  value(await call(sub.client, "delivery_release"));
});

for (const action of ["access", "expiry", "grant", "disable", "admin"] as const) test(`${action}: fresh HTTP authorization gates resources and control`, async () => {
  const grant = await issue();
  const sub = await connect(grant.token, "2026-07-28", "subscriber");
  await open(sub.client, sub.headers);
  if (action === "access") await seed(app.repo, tx => app.repo.oauth.revokeToken(tx, grant.tokens.accessHash, grant.binding.clientId, clock));
  if (action === "expiry") clock += OAUTH_TTL.access;
  if (action === "grant") await seed(app.repo, tx => app.repo.oauth.revokeToken(tx, hashToken(grant.refreshToken), grant.binding.clientId, clock));
  if (action === "disable") await seed(app.repo, tx => app.repo.users.setDisabled(tx, grant.authed.user_id, true));
  if (action === "admin") await seed(app.repo, tx => app.repo.sessions.revokeAllForUser(tx, grant.authed.user_id));
  await expect(sub.client.listResources()).rejects.toThrow();
  await expect(call(sub.client, "whoami")).rejects.toThrow();
  await expect(call(sub.client, "delivery_renew")).rejects.toThrow();
  expect(app.mcp.activeContexts).toBe(app.mcp.activeGetStreams);
});

// hosted twin: #451 (an application-level push owner and its unbind)
test("explicit open conflicts with an existing live push owner; native and subscriber reads do not", async () => {
  const grant = await issue();
  const login = await fetch(base + "/api/auth/dev-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "alice@example.com" }) });
  const { session_token } = await login.json() as { session_token: string };
  // The session registers first; the name comes by bind.
  const owner = signedIn(app, session_token, "be");
  appSessions.push(owner);
  await owner.connect();
  const native = await connect(grant.token);
  const sub = await connect(grant.token, "2026-07-28", "subscriber", "be", native.session);
  expect(native.session.handle).toBeUndefined();
  expect(value(await call(native.client, "whoami"))).toHaveProperty("unbound", true);
  expect(value(await call(sub.client, "whoami"))).toHaveProperty("unbound", true);
  expect(app.mcp.activeLeases).toBe(0);
  expect((await call(sub.client, "delivery_open")).isError).toBe(true);
  expect(app.mcp.activeLeases).toBe(0);
  // A closed session no longer ends and keeps its holds (#282); the owner gives the name up with unbind.
  await owner.unbind("be");
  owner.close();
  await bindFixture(sub.client, sub.session, "be");
  expect(sub.session.handle).toBeDefined();
  await open(sub.client, sub.headers);
  expect(app.mcp.activeLeases).toBe(1);
});
