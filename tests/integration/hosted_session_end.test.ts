import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_ID } from "../../src/core/session_id.ts";
import { startServer } from "../../src/server/app.ts";
import { DEFAULT_HELLO_LIMIT, DEFAULT_AUTH_FAIL_LIMIT } from "../../src/server/rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import { MCP_PROTOCOL_VERSIONS } from "../../src/server/mcp.ts";
import { MAX_CHILDREN } from "../../src/core/bindings.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { OPENCODE_CLIENT } from "../../src/server/oauth-config.ts";
import { scratchDbPath } from "../support/scratch_db.ts";
import { hostedRowCount } from "../support/hosted_rows.ts";
import { child, mint, resolved } from "../support/hosted_mint.ts";

let app: ReturnType<typeof startServer>, dir: string, base: string;
// The hosted clock runs `skew` ahead of the wall clock, so a test can pass the idle window (#566).
let skew = 0;
const clients: Client[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gb-hosted-end-"));
  app = startServer({ store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: "http://localhost", messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { hostname: "127.0.0.1", background: false, now: () => Date.now() + skew });
  base = `http://127.0.0.1:${app.server.port}`;
});
afterEach(async () => {
  skew = 0;
  await Promise.all(clients.splice(0).map(client => client.close()));
  await app.stop();
  expect(app.mcp.activeContexts).toBe(0);
  app.db.close();
  rmSync(dir, { recursive: true, force: true });
});
function issue(email = "alice@example.com") {
  return issueOAuth(app.repo, app.oauth.resource, email, ["grayboard:tools", "grayboard:delivery"], Date.now(), OPENCODE_CLIENT);
}
// A raw subscriber client: it names a session only through each call's `session` argument (#1690 §2).
async function connect(version: string, token: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: "session-end-test", version: "1" }, { supportedProtocolVersions: [version], versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" } });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, "X-Grayboard-Client": "subscriber", ...headers } },
  }));
  return client;
}
async function principalOf(token: string) {
  const principal = await app.oauth.authenticate(new Request(`${base}/mcp`, { headers: { Authorization: `Bearer ${token}` } }));
  if (principal instanceof Response) throw new Error("fixture authorization failed");
  return principal;
}
async function value(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  const first = result.content?.[0];
  if (first?.type !== "text") throw new Error("expected tool text");
  return JSON.parse(first.text);
}
// A minting bind over the wire: the new root's handle.
async function bind(client: Client, name: string): Promise<string> {
  const bound = await client.callTool({ name: "bind", arguments: { name, create: true } });
  expect(bound.isError).not.toBe(true);
  const session = (bound.structuredContent as { session?: unknown } | undefined)?.session;
  if (typeof session !== "string") throw new Error(`bind minted no session: ${JSON.stringify(bound)}`);
  return session;
}

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: root ends actual registered child IDs without ending siblings or foreign ownership`, async () => {
  const grant = await issue(), foreignGrant = await issue("bob@example.com");
  const root = await connect(version, grant.token);
  const rootSession = await bind(root, "be");
  const first = await value(root, "session_register", { session: rootSession, child: "first" });
  const sibling = await value(root, "session_register", { session: rootSession, child: "sibling" });
  expect(first.child).toMatch(SESSION_ID);
  expect(first.root).toMatch(SESSION_ID);
  expect(sibling.root).toBe(first.root);
  const otherRoot = await connect(version, grant.token);
  const other = await value(otherRoot, "session_register", { session: await bind(otherRoot, "other"), child: "other-child" });
  const foreignRoot = await connect(version, foreignGrant.token);
  const foreign = await value(foreignRoot, "session_register", { session: await bind(foreignRoot, "be"), child: "foreign-child" });
  for (const id of [other.root, other.child, foreign.root, foreign.child]) {
    expect((await root.callTool({ name: "session_end", arguments: { session: rootSession, child: id } })).isError).toBe(true);
    expect(await app.repo.hosted.get(app.repo.read, id)).toBeDefined();
  }
  const childClient = await connect(version, grant.token);
  for (const id of [first.root, sibling.child]) {
    expect((await childClient.callTool({ name: "session_end", arguments: { session: first.session, child: id } })).isError).toBe(true);
  }
  expect(await value(root, "session_end", { session: rootSession, child: first.child })).toEqual({ ended: true });
  expect(await app.repo.hosted.get(app.repo.read, first.child)).toBeUndefined();
  expect((await app.application.hostedHolds(app.application.repo.read, first.root)).map(a => a.slice(a.lastIndexOf("/") + 1))).toEqual(["be"]);
  expect((await app.repo.hosted.get(app.repo.read, sibling.child))?.root_session_id).toBe(first.root);
  const siblingClient = await connect(version, grant.token);
  expect(await value(siblingClient, "session_end", { session: sibling.session })).toEqual({ ended: true });
  expect(await app.repo.hosted.get(app.repo.read, sibling.child)).toBeUndefined();
  expect((await app.application.hostedHolds(app.application.repo.read, first.root)).map(a => a.slice(a.lastIndexOf("/") + 1))).toEqual(["be"]);
  expect(await value(root, "session_end", { session: rootSession })).toEqual({ ended: true });
  expect(await app.repo.hosted.get(app.repo.read, first.root)).toBeUndefined();
  expect(await app.repo.hosted.get(app.repo.read, other.root)).toBeDefined();
  expect(await app.repo.hosted.get(app.repo.read, foreign.root)).toBeDefined();
});

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: selective child end frees the existing child capacity`, async () => {
  const grant = await issue();
  const root = await connect(version, grant.token);
  const rootSession = await bind(root, "be");
  const first = await value(root, "session_register", { session: rootSession, child: "first" });
  const principal = await principalOf(grant.token);
  const context = await resolved(app.mcp.sessions, principal, rootSession);
  for (let i = 1; i < 128; i++) await app.mcp.sessions.register(principal, context, `child-${i}`);
  const count = async () => (await app.repo.hosted.all(app.repo.read)).filter(row => row.root_session_id === first.root).length;
  expect(await count()).toBe(128);
  expect((await root.callTool({ name: "session_register", arguments: { session: rootSession, child: "replacement" } })).isError).toBe(true);
  expect(await value(root, "session_end", { session: rootSession, child: first.child })).toEqual({ ended: true });
  expect(await count()).toBe(127);
  const replacement = await value(root, "session_register", { session: rootSession, child: "replacement" });
  expect(replacement.child).toMatch(SESSION_ID);
  expect(await count()).toBe(128);
  expect((await app.application.hostedHolds(app.application.repo.read, first.root)).map(a => a.slice(a.lastIndexOf("/") + 1))).toEqual(["be"]);
});

// #566: a root past MAX_CHILDREN registrations keeps registering once its earlier children idle past the window,
// and a parked child's next call runs as that root's child again.
for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: idle children are parked, so registration MAX_CHILDREN + 1 succeeds and a parked child acts again`, async () => {
  const grant = await issue();
  const root = await connect(version, grant.token);
  const rootSession = await bind(root, "be");
  const principal = await principalOf(grant.token);
  const context = await resolved(app.mcp.sessions, principal, rootSession);
  const children: string[] = [];
  for (let i = 0; i < MAX_CHILDREN; i++) children.push((await app.mcp.sessions.register(principal, context, `sub-${i}`)).session);
  expect((await root.callTool({ name: "session_register", arguments: { session: rootSession, child: "late" } })).isError).toBe(true);
  // The root renews halfway through the window (#1690 §2: one clock, names or not); only the children idle past it.
  skew += 450_000;
  await value(root, "whoami", { session: rootSession });
  skew += 450_001;
  const late = await value(root, "session_register", { session: rootSession, child: "late" });
  expect(late.child).toMatch(SESSION_ID);
  const parked = app.db.query<{ n: number }, []>("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.child_parked'").get()!.n;
  expect(parked).toBe(MAX_CHILDREN);
  const returning = await connect(version, grant.token);
  expect(await value(returning, "whoami", { session: children[0] })).toMatchObject({ child: true, root: late.root });
  expect(app.db.query("SELECT target FROM access_log WHERE action = 'hosted.child_unparked'").all()).toEqual([{ target: late.root }]);
});

// #566 audit 1: an exchange's selection doesn't wake a parked child, so its session_end over HTTP ends it even
// with the root at full child capacity, and writes no unpark row.
for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: a parked child's session_end over HTTP ends it at full child capacity`, async () => {
  const grant = await issue();
  const root = await connect(version, grant.token);
  const rootSession = await bind(root, "be");
  const principal = await principalOf(grant.token);
  const context = await resolved(app.mcp.sessions, principal, rootSession);
  const sleeper = await value(root, "session_register", { session: rootSession, child: "sleeper" });
  skew += 450_000;
  await value(root, "whoami", { session: rootSession }); // the root renews (#1690 §2); the sleeper doesn't
  skew += 450_001;
  await value(root, "whoami", { session: rootSession }); // its request sweeps, parking the sleeper
  for (let i = 0; i < MAX_CHILDREN; i++) await app.mcp.sessions.register(principal, context, `busy-${i}`);
  expect((await app.repo.hosted.get(app.repo.read, sleeper.child))?.parked_at).not.toBeNull();
  const sleeperClient = await connect(version, grant.token);
  expect(await value(sleeperClient, "session_end", { session: sleeper.session })).toEqual({ ended: true });
  expect(await app.repo.hosted.get(app.repo.read, sleeper.child)).toBeUndefined();
  expect(app.db.query("SELECT 1 FROM access_log WHERE action = 'hosted.child_unparked'").all()).toEqual([]);
});

// #1101: settle (inside end's gate) ends an idle root, and its child with it; end then reports ended: false and admits
// neither ID again: no row, no new ownership. Once from the child's context, once from the root's.
for (const from of ["child", "root"] as const) test(`session_end from the ${from} after settle ends the idle root reports ended: false and admits nothing`, async () => {
  const grant = await issue();
  const principal = await principalOf(grant.token);
  const rootContext = await mint(app.mcp.sessions, principal, "be");
  const childContext = await child(app.mcp.sessions, principal, rootContext, "idle-child");
  expect(hostedRowCount(app.db)).toBe(2);
  const started = () => app.db.query<{ n: number }, []>("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.ownership_started'").get()!.n;
  const before = started();
  skew += 900_001;
  expect(await app.mcp.sessions.end(principal, from === "root" ? rootContext : childContext)).toEqual({ ended: false });
  expect(hostedRowCount(app.db)).toBe(0);
  expect(started()).toBe(before);
  // The child ended with its root, not parked then evicted.
  expect(app.db.query("SELECT 1 FROM access_log WHERE action = 'hosted.child_parked'").all()).toEqual([]);
});

// #1097, #1690 §2: ending calls under a session the server no longer holds end nothing and start nothing: no row, no
// ownership, no audit. Over HTTP the ended handle is refused session_ended before any tool runs; the direct calls,
// under a context resolved before the end, cover the tool gates for a row that is gone.
test("ending calls under an ended session write nothing; session_end reports ended: false", async () => {
  const grant = await issue();
  const stranger = await connect("2026-07-28", grant.token, { "X-Grayboard-Lease": "a".repeat(43) });
  const session = await bind(stranger, "be");
  const principal = await principalOf(grant.token);
  const gone = await resolved(app.mcp.sessions, principal, session);
  await app.mcp.sessions.release(gone.id, "closed");
  expect(hostedRowCount(app.db)).toBe(0);
  const audits = () => app.db.query<{ action: string }, []>("SELECT action FROM access_log ORDER BY rowid").all().map(a => a.action);
  const before = audits();
  for (const tool of ["session_end", "delivery_release"]) {
    const refused = await stranger.callTool({ name: tool, arguments: { session } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("session_ended");
  }
  expect(hostedRowCount(app.db)).toBe(0);
  expect(audits()).toEqual(before);
  expect(await app.mcp.sessions.end(principal, gone)).toEqual({ ended: false });
  expect(await app.mcp.sessions.control(principal, gone, true, () => "ran", () => "absent")).toBe("absent");
  expect(await app.mcp.delivery.release(principal, gone, "a".repeat(43))).toBeUndefined();
  expect(hostedRowCount(app.db)).toBe(0);
  expect(audits()).toEqual(before);
});

// #1690 §14 test 3: an ended handle is session_ended while its hosted_handles row lasts; once retention prunes that
// row the handle is just unknown, session_unknown, and the server remembers nothing of it.
test("an ended handle is session_ended until its handle row is pruned, then session_unknown", async () => {
  const grant = await issue();
  const client = await connect("2026-07-28", grant.token);
  const session = await bind(client, "be");
  expect((await value(client, "session_end", { session })).ended).toBe(true);
  const refusal = async () => {
    const refused = await client.callTool({ name: "whoami", arguments: { session } });
    expect(refused.isError).toBe(true);
    return (refused.structuredContent as { code?: string } | undefined)?.code;
  };
  expect(await refusal()).toBe("session_ended");
  // Retention's cutoff is exclusive: a handle that ended at the cutoff stays.
  const endedAt = app.db.query<{ ended_at: number }, []>("SELECT ended_at FROM hosted_handles").get()!.ended_at;
  expect(await app.repo.write(tx => app.repo.hosted.pruneHandles(tx, endedAt))).toBe(0);
  expect(await refusal()).toBe("session_ended");
  expect(await app.repo.write(tx => app.repo.hosted.pruneHandles(tx, endedAt + 1))).toBe(1);
  expect(app.db.query("SELECT 1 FROM hosted_handles").all()).toEqual([]);
  expect(await refusal()).toBe("session_unknown");
});
