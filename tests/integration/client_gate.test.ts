// The client release floor over real HTTP (#1735): the three authenticated gate sites answer 426 in their shapes, a
// generic MCP client with no Grayboard-Release still works, unauthenticated routes are never judged, and every answer
// names the server's release.
import { afterEach, expect, test } from "bun:test";
import { TestServer } from "../support/server.ts";
import { drained } from "../support/repo_sql.ts";
import { accessAudits, auditOrigins } from "../support/audit.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES } from "../support/hosted_session.ts";
import { RELEASE_HEADER, SERVER_RELEASE_HEADER } from "../../src/shared/http.ts";
import { MIN_CLIENT_RELEASE, RELEASE } from "../../src/shared/release.ts";
import { refusalCount } from "../../src/server/metrics.ts";
import { DEFAULT_MCP_LIMITS } from "../../src/server/config.ts";
import { outdatedMessage } from "../../src/server/client_gate.ts";

// Below this tree's floor: one patch under MIN_CLIENT_RELEASE (it is never 0.0.0).
const BELOW = "0.0.1";
let srv: TestServer;
afterEach(async () => { await srv?.stop(); });

const grant = async (client: string, email = "alice@example.com") => (await issueOAuth(srv.app.repo, srv.app.oauth.resource, email, HOSTED_SCOPES, Date.now(), client)).token;
function mcp(token: string, release?: string) {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "gate-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
  return fetch(`${srv.base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover", ...(release === undefined ? {} : { [RELEASE_HEADER]: release }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } }),
  });
}

test("Users follows admitted client traffic across credentials and clears a missing version", async () => {
  let now = Date.now() - 10_000;
  srv = await TestServer.open({}, { now: () => now });
  const email = "alice@example.com";
  const token = await srv.login(email);
  const hosted = await grant(HOSTED_CLIENT);
  const generic = await grant("test-native");
  const repo = srv.app.repo;
  async function pair() {
    await drained(srv);
    const user = (await repo.admin.users(repo.read, 0, 10)).find(u => u.email === email)!;
    return [user.last_activity_at, user.client_version];
  }
  await srv.api(token, "GET", "/api/whoami", undefined, { release: BELOW });
  await mcp(hosted, BELOW);
  expect(await pair()).toEqual([null, null]);
  await srv.api(token, "GET", "/api/whoami", undefined, { release: "v99.0.0" });
  expect(await pair()).toEqual([now, "99.0.0"]);
  now++;
  await mcp(hosted, RELEASE);
  expect(await pair()).toEqual([now, RELEASE]);
  now++;
  await fetch(`${srv.base}/mcp/attachments/1`, { headers: { Authorization: `Bearer ${hosted}`, [RELEASE_HEADER]: "99.0.0" } });
  expect(await pair()).toEqual([now, "99.0.0"]);
  now++;
  await mcp(generic);
  expect(await pair()).toEqual([now, null]);
});

test("/api answers 426 below the floor and to a CLI session with no header, and serves the current release", async () => {
  srv = await TestServer.open();
  const token = await srv.login("alice@example.com");
  const before = refusalCount("client_outdated");
  const below = await srv.api(token, "GET", "/api/whoami", undefined, { release: BELOW });
  expect(below).toEqual({ status: 426, body: { code: "client_outdated", message: outdatedMessage(BELOW, MIN_CLIENT_RELEASE), min_release: MIN_CLIENT_RELEASE, server_release: RELEASE } });
  expect(below.body.message).toContain("run `grayboard update`");
  const bare = await srv.api(token, "GET", "/api/whoami", undefined, { release: null });
  expect(bare.status).toBe(426);
  expect(bare.body.message).toBe(outdatedMessage(null, MIN_CLIENT_RELEASE));
  expect((await srv.api(token, "GET", "/api/whoami")).status).toBe(200);
  expect(refusalCount("client_outdated") - before).toBe(2);
  // One streak per (credential, release): a repeat writes no second row.
  await srv.api(token, "GET", "/api/whoami", undefined, { release: BELOW });
  const refused = await accessAudits(srv, "client.refused");
  expect(refused.map(r => [r.actor, r.detail.release, r.detail.route])).toEqual([["alice@example.com", BELOW, "/api/whoami"], ["alice@example.com", null, "/api/whoami"]]);
});

test("a bad token gets its 401, not the floor's 426, and unauthenticated routes are never judged; every answer names the server's release", async () => {
  srv = await TestServer.open();
  const bad = await fetch(`${srv.base}/api/whoami`, { headers: { Authorization: "Bearer gbt_nope" } });
  expect(bad.status).toBe(401);
  expect(bad.headers.get(SERVER_RELEASE_HEADER)).toBe(RELEASE);
  for (const path of ["/healthz", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp"]) {
    const r = await fetch(`${srv.base}${path}`, { headers: { [RELEASE_HEADER]: BELOW } });
    expect([path, r.status]).toEqual([path, 200]);
    expect(r.headers.get(SERVER_RELEASE_HEADER)).toBe(RELEASE);
  }
  const ok = await srv.api(await srv.login("alice@example.com"), "GET", "/api/whoami");
  expect(ok.status).toBe(200);
});

test("/mcp answers a first-party client with no header in the JSON-RPC form, before any capacity is held; a generic client with none works", async () => {
  // No post capacity at all: a request that reached the reservation would get the capacity refusal.
  srv = await TestServer.open({ mcpLimits: { ...DEFAULT_MCP_LIMITS, post: { global: 0, perContext: 0 } } });
  const firstParty = await grant(HOSTED_CLIENT);
  const r = await mcp(firstParty);
  expect(r.status).toBe(426);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  const text = await r.text();
  expect(text.length).toBeLessThan(512);
  expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: outdatedMessage(null, MIN_CLIENT_RELEASE), data: { code: "client_outdated", min_release: MIN_CLIENT_RELEASE, server_release: RELEASE } } });
  expect((await mcp(firstParty, BELOW)).status).toBe(426);
  // The refusal row names the client it came from, as every later row of an admitted request does.
  expect((await auditOrigins(srv, "client.refused")).map(o => o.client_id)).toEqual([HOSTED_CLIENT, HOSTED_CLIENT]);
  // Past the gate, the same client at the current release meets the capacity refusal (429): the gate ran first.
  expect((await mcp(firstParty, RELEASE)).status).toBe(429);
  await srv.stop();

  srv = await TestServer.open();
  const generic = await mcp(await grant("test-native"));
  expect(generic.status).toBe(200);
  expect(generic.headers.get(SERVER_RELEASE_HEADER)).toBe(RELEASE);
});

test("the attachment route answers a first-party client below the floor in the /api shape", async () => {
  srv = await TestServer.open();
  const token = await grant(HOSTED_CLIENT);
  const r = await fetch(`${srv.base}/mcp/attachments/1`, { headers: { Authorization: `Bearer ${token}`, [RELEASE_HEADER]: BELOW } });
  expect(r.status).toBe(426);
  expect(await r.json()).toEqual({ code: "client_outdated", message: outdatedMessage(BELOW, MIN_CLIENT_RELEASE), min_release: MIN_CLIENT_RELEASE, server_release: RELEASE });
  const refused = await accessAudits(srv, "client.refused");
  expect(refused.map(r => [r.detail.client_id, r.detail.route])).toEqual([[HOSTED_CLIENT, "/mcp/attachments/1"]]);
});

// S3: a hosted client behind the server's release (above the floor) is told so in bind's and whoami's answers, and
// nowhere in standing text; one on the server's release, or under a pre-release server, is told nothing.
test("a hosted client behind the server's release gets the update notice on bind and whoami, never in its connect text", async () => {
  const AHEAD = "9.9.9";
  const notice = `grayboard ${AHEAD} is available (this client runs ${RELEASE}): ask your user to update it`;
  const allText = (r: { content: unknown[] }) => (r.content as { type: string; text?: string }[]).flatMap(b => b.type === "text" && b.text ? [b.text] : []).join("\n");
  srv = await TestServer.open({ hostedRequestLimit: { burst: 1000, perSec: 1000 } }, { release: AHEAD });
  const behind = await srv.hosted("alice@example.com", null);
  expect(behind.instructions()).not.toContain(AHEAD);
  const bound = await behind.callRaw("bind", { name: "be", create: true });
  expect(allText(bound)).toContain(notice);
  await behind.minted(bound.structuredContent);
  expect(allText(await behind.callRaw("whoami"))).toContain(notice);
  await behind.close();
  await srv.stop();

  for (const release of [RELEASE, `${AHEAD}-rc1`]) {
    srv = await TestServer.open({ hostedRequestLimit: { burst: 1000, perSec: 1000 } }, { release });
    const current = await srv.hosted("alice@example.com", null, { release: RELEASE });
    const b = await current.callRaw("bind", { name: "be", create: true });
    await current.minted(b.structuredContent);
    expect([release, allText(b) + allText(await current.callRaw("whoami"))]).toEqual([release, expect.not.stringContaining("is available")]);
    expect((await fetch(`${srv.base}/healthz`)).headers.get(SERVER_RELEASE_HEADER)).toBe(release);
    await current.close();
    await srv.stop();
  }
});
