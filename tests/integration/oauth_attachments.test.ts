import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../src/server/app.ts";
import { MCP_PROTOCOL_VERSIONS } from "../../src/server/mcp.ts";
import { reprDigest } from "../../src/shared/attachments.ts";
import { sha256Hex } from "../../src/shared/hash.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "../../src/server/rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { OPENCODE_CLIENT } from "../../src/server/oauth-config.ts";
import { bindFixture, type ClientSession, withSession } from "../helpers/hosted.ts";
import { scratchDbPath } from "../support/scratch_db.ts";
import { seed } from "../support/seed.ts";
import { NO_MEMBER_AUTHORITY } from "../../src/server/store/identity.ts";

let app: ReturnType<typeof startServer>;
let base: string;
let dir: string;
const clients: Client[] = [];
const publicUrl = "https://grayboard.example.com:443/hosted";
const bytes = new TextEncoder().encode("private report\n");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gb-http-oauth-attachments-"));
  app = startServer({ store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl, messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: ["alice@example.com"], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { hostname: "127.0.0.1", background: false });
  base = `http://127.0.0.1:${app.server.port}`;
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await app.stop(); app.db.close();
  rmSync(dir, { recursive: true, force: true });
});
function issue(email = "alice@example.com", scopes = ["grayboard:tools"]) { return issueOAuth(app.repo, app.oauth.resource, email, scopes, Date.now(), OPENCODE_CLIENT); }
// A client bound to `be` on `session`, which mints on its bind.
async function connect(token: string, version: string, session: ClientSession) {
  const client = new Client({ name: "attachment-test", version: "1" }, { supportedProtocolVersions: [version], versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" } });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/hosted/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => fetch(await withSession(new Request(input, init), session)),
  }));
  await bindFixture(client, session, "be");
  return client;
}
function value(result: Awaited<ReturnType<Client["callTool"]>>) {
  if (result.content?.[0]?.type !== "text") throw new Error("expected text result");
  return JSON.parse(result.content[0].text);
}
// The byte routes act as the session whose handle X-Grayboard-Session names (#1690 §2); an unminted one sends none.
async function attachment(token: string, session: ClientSession, method = "POST", id?: number, alias = false) {
  const path = `${alias ? "/mcp" : "/hosted/mcp"}/attachments${id === undefined ? "" : `/${id}`}?identity=be${method === "POST" ? "&filename=report.txt" : ""}`;
  return fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(session.handle === undefined ? {} : { "X-Grayboard-Session": session.handle }), ...(method === "POST" ? { "Content-Length": String(bytes.length) } : {}) }, ...(method === "POST" ? { body: bytes } : {}) });
}

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: standard grant uploads, MCP binds, participant downloads, own unsent releases`, async () => {
  const alice = await issue(), bob = await issue("bob@example.com"), outsider = await issue("outsider@example.com");
  const as: ClientSession = {}, bs: ClientSession = {}, os: ClientSession = {};
  const [a, b] = await Promise.all([connect(alice.token, version, as), connect(bob.token, version, bs)]);
  await seed(app.repo, tx => app.repo.aliases.create(tx, { scope_kind: "person", scope_ref: outsider.authed.user_email, name: "be" }, outsider.authed.user_email));
  expect((await attachment(outsider.token, os, "GET", 1)).status).toBe(403);
  await connect(outsider.token, version, os);
  const info = value(await a.callTool({ name: "whoami", arguments: {} }));
  expect(info.primary).toBe("alice@example.com/be");
  const upload = await attachment(alice.token, as);
  expect(upload.status).toBe(201);
  expect(upload.headers.get("Cache-Control")).toBe("private, no-store");
  const descriptor = await upload.json() as { id: number; sha256: string };
  expect(descriptor).toMatchObject({ filename: "report.txt", type: "text/plain", size: bytes.length, sha256: sha256Hex(bytes) });
  const downloadUrl = new URL(`${app.oauth.resource}/attachments/${descriptor.id}`);
  downloadUrl.searchParams.set("identity", info.name);
  expect(downloadUrl.href).not.toContain(alice.token);
  expect((await attachment(bob.token, bs, "GET", descriptor.id)).status).toBe(404);
  const sent = await a.callTool({ name: "dm_send", arguments: { to: "bob@example.com/be", body: "file", attachment_ids: [descriptor.id] } });
  expect(sent.isError).not.toBe(true);
  const inbox = value(await b.callTool({ name: "dm_inbox", arguments: {} }));
  expect(JSON.stringify(inbox)).toContain(descriptor.sha256);
  const download = await attachment(bob.token, bs, "GET", descriptor.id, true);
  expect(download.status).toBe(200);
  expect(download.headers.get("Repr-Digest")).toBe(reprDigest(descriptor.sha256));
  expect(download.headers.get("Content-Disposition")).toContain("report.txt");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  expect((await attachment(outsider.token, os, "GET", descriptor.id)).status).toBe(404);
  expect((await attachment(alice.token, as, "DELETE", descriptor.id)).status).toBe(404);
  const unused = await attachment(alice.token, as, "POST", undefined, true);
  const unusedId = (await unused.json() as { id: number }).id;
  const refused = await a.callTool({ name: "dm_send", arguments: { to: "missing@example.com/be", body: "file", attachment_ids: [unusedId] } });
  expect(refused.isError).toBe(true);
  expect((await attachment(bob.token, bs, "DELETE", unusedId)).status).toBe(404);
  expect((await attachment(alice.token, as, "DELETE", unusedId)).status).toBe(200);
  expect((await attachment(alice.token, as, "DELETE", unusedId)).status).toBe(404);
});

test("private board visibility is checked again after reading the blob", async () => {
  const alice = await issue(), bob = await issue("bob@example.com");
  const as: ClientSession = {}, bs: ClientSession = {};
  const [a, b] = await Promise.all([connect(alice.token, "2026-07-28", as), connect(bob.token, "2026-07-28", bs)]);
  const { ensureTeamBoard, onTeamJoined, onTeamLeft } = await import("../../src/server/teams.ts");
  const team = await seed(app.repo, async (tx) => {
    const team = await app.repo.teams.create(tx, "private", alice.authed.user_id);
    await app.repo.teams.addMember(tx, team.id, alice.authed.user_id, NO_MEMBER_AUTHORITY);
    await app.repo.teams.addMember(tx, team.id, bob.authed.user_id, NO_MEMBER_AUTHORITY);
    await ensureTeamBoard(app.repo, tx, team, "alice@example.com");
    await onTeamJoined(app.repo, tx, team, "alice@example.com");
    await onTeamJoined(app.repo, tx, team, "bob@example.com");
    return team;
  });
  const id = (await (await attachment(alice.token, as)).json() as { id: number }).id;
  expect((await a.callTool({ name: "board_post", arguments: { board: "private", body: "team file", attachment_ids: [id] } })).isError).not.toBe(true);
  expect((await b.readResource({ uri: "grayboard://boards/private" })).contents.length).toBe(1);
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(r => { enter = r; }), resumed = new Promise<void>(r => { resume = r; });
  const get = app.repo.blobs.get.bind(app.repo.blobs);
  app.repo.blobs.get = async hash => { const data = await get(hash); enter(); await resumed; return data; };
  const reading = attachment(bob.token, bs, "GET", id);
  await Promise.race([entered, reading.then(response => { throw new Error(`blob read was bypassed: ${response.status}`); })]);
  // The download holds no write: its blob read waits outside the queue, so this body runs now.
  await seed(app.repo, async (tx) => {
    await app.repo.teams.removeMember(tx, team.id, bob.authed.user_id, NO_MEMBER_AUTHORITY);
    await onTeamLeft(app.repo, tx, team, "bob@example.com");
  });
  resume();
  const response = await reading;
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("private report");
});

test("old API remains session-only and OAuth cannot become admin or WS credentials", async () => {
  const alice = await issue(), as: ClientSession = {};
  const login = await fetch(`${base}/api/auth/dev-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "alice@example.com" }) });
  const legacy = (await login.json() as { session_token: string }).session_token;
  expect((await attachment(legacy, as)).status).toBe(401);
  expect((await attachment(legacy, as, "GET", 1)).status).toBe(401);
  for (const path of ["/api/identities", "/api/admin/users", "/api/teams"]) {
    const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${alice.token}` } });
    expect(response.status).toBe(401);
    await response.arrayBuffer();
  }
  expect((await attachment((await issue("alice@example.com", ["grayboard:delivery"])).token, as)).status).toBe(403);
  await connect(alice.token, "2026-07-28", as);
  // Another grant of the same client is the session's authContext: its handle acts there too.
  expect((await attachment((await issue("alice@example.com", ["grayboard:delivery", "grayboard:tools"])).token, as)).status).toBe(201);
});
