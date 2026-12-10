// A grant that isn't writable lists only what it can call, and a write tool it calls anyway is refused `read_only`,
// audited and counted (#1683 B, docs/server-hosted-mcp.md, spec §3-§4 and §7 items 2, 8 and 10). Writability is the
// grant's consent-time bit AND the startup config's trust of its client: an untrusted client's grant, and a grant
// consented before its CIMD ID was listed, are both read-only; a built-in's grant lists every tool.
import { afterEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { READ_ONLY_TOOLS } from "../../src/server/mcp.ts";
import { hostedRefusalCount } from "../../src/server/metrics.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { row } from "../support/repo_sql.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES } from "../support/hosted_session.ts";
import { TestServer } from "../support/server.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";
import { RELEASE } from "../../src/shared/release.ts";

const A = "alice@example.com";
const CIMD = "https://harness.example/client.json";
let srv: TestServer | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await srv?.stop();
  srv = undefined;
});

const issue = (server: TestServer, clientId: string, writeCapable = true) => issueOAuth(server.app.repo, server.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), clientId, undefined, writeCapable);
// One MCP connection under `token`: native, or the subscriber role.
async function connect(server: TestServer, token: string, role: "native" | "subscriber" = "native") {
  const client = new Client({ name: "read-only-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.headers.set("Authorization", `Bearer ${token}`);
      request.headers.set(RELEASE_HEADER, RELEASE);
      if (role === "subscriber") request.headers.set("X-Grayboard-Client", "subscriber");
      return fetch(request);
    },
  }));
  return client;
}
const names = async (client: Client) => (await client.listTools()).tools.map(t => t.name).sort();

test("a read-only grant lists five native tools and whoami on the subscriber; a writable one lists all", async () => {
  srv = await TestServer.open();
  const readOnly = await issue(srv, "test-native");
  expect(await names(await connect(srv, readOnly.token))).toEqual([...READ_ONLY_TOOLS.native].sort());
  expect(await names(await connect(srv, readOnly.token))).toEqual(["board_list", "board_read", "claim_list", "peer_list", "whoami"]);
  expect(await names(await connect(srv, readOnly.token, "subscriber"))).toEqual(["whoami"]);
  // The listed reads still answer.
  const reader = await connect(srv, readOnly.token);
  expect((await reader.callTool({ name: "board_list", arguments: {} })).isError).toBeFalsy();
  expect((await reader.callTool({ name: "whoami", arguments: {} })).isError).toBeFalsy();

  const writable = await issue(srv, HOSTED_CLIENT);
  const all = await names(await connect(srv, writable.token));
  expect(all).toEqual(expect.arrayContaining(["bind", "board_post", "dm_send", "claim_take", "delegate", "dm_inbox"]));
  expect(all.length).toBeGreaterThan(READ_ONLY_TOOLS.native.size);
  expect(await names(await connect(srv, writable.token, "subscriber"))).toEqual(["bind", "delivery_open", "delivery_receipt", "delivery_release", "delivery_renew", "session_end", "session_register", "session_update", "unbind", "whoami"]);
});

test("a write tool under a read-only grant is refused read_only with one audit row per budget; every refusal counts", async () => {
  srv = await TestServer.open();
  const grant = await issue(srv, "test-native");
  const client = await connect(srv, grant.token);
  const before = hostedRefusalCount("read_only");
  const refused = await client.callTool({ name: "board_post", arguments: { board: "e2e", body: "nope" } });
  expect(refused).toMatchObject({ isError: true, structuredContent: { code: "read_only" } });
  expect(JSON.stringify(refused.content)).toContain("read-only");
  // Refused before the SDK validates arguments: a write tool with bad arguments is read_only too, not bad_request.
  expect(await client.callTool({ name: "bind", arguments: { nonsense: 1 } })).toMatchObject({ isError: true, structuredContent: { code: "read_only" } });
  // The subscriber role's write tools too.
  const sub = await connect(srv, grant.token, "subscriber");
  expect(await sub.callTool({ name: "delivery_open", arguments: {} })).toMatchObject({ isError: true, structuredContent: { code: "read_only" } });
  // An unregistered name is still the SDK's not-found, never a read_only refusal (no audit of client-chosen names).
  await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toThrow("not found");
  expect(hostedRefusalCount("read_only") - before).toBe(3);
  // Three refusals inside one budget window: one row, naming the first tool, the grant and the client.
  const audits = await accessAudits(srv.app.repo, "hosted.write_refused");
  expect(audits).toEqual([{ at: expect.any(Number), actor: A, target: null, detail: { tool: "board_post", reason: "read_only", grant: grant.grantId, client_id: "test-native" } }]);
  // Nothing was written.
  expect(await accessAudits(srv.app.repo, "hosted.write")).toEqual([]);
});

test("a grant consented before its CIMD ID was write-listed stays read-only after the restart that lists it; a new consent writes", async () => {
  srv = await TestServer.open({ oauthCimdClients: [CIMD] });
  const before = await issue(srv, CIMD, false);
  srv = await srv.restart({ oauthCimdClients: [CIMD], oauthCimdWriteClients: [CIMD] });
  const old = await connect(srv, before.token);
  expect(await names(old)).toEqual([...READ_ONLY_TOOLS.native].sort());
  expect(await old.callTool({ name: "bind", arguments: { name: "be", create: true } })).toMatchObject({ isError: true, structuredContent: { code: "read_only" } });
  expect((await accessAudits(srv.app.repo, "hosted.write_refused")).map(a => a.detail)).toEqual([{ tool: "bind", reason: "read_only", grant: before.grantId, client_id: CIMD }]);
  const after = await issue(srv, CIMD, true);
  const fresh = await connect(srv, after.token);
  expect(await names(fresh)).toContain("bind");
  expect((await fresh.callTool({ name: "bind", arguments: { name: "be", create: true } })).isError).toBeFalsy();
});

test("a CIMD write-list ID past 64 characters starts the server; its session shows its host, the grant keeps the full ID (#1700)", async () => {
  // A realistic metadata-document URL (the shape #1700's consumer uses), past SESSION_FACT_MAX.
  const long = `https://agent-app.dev.example-org.example/api/mcp-oauth/${"c".repeat(16)}/client.json`;
  expect(long.length).toBeGreaterThan(64);
  srv = await TestServer.open({ oauthCimdClients: [long], oauthCimdWriteClients: [long] });
  const grant = await issue(srv, long, true);
  const client = await connect(srv, grant.token);
  const bound = await client.callTool({ name: "bind", arguments: { name: "be", create: true } });
  expect(bound.isError).toBeFalsy();
  const host = "agent-app.dev.example-org.example";
  const id = (bound.structuredContent as { id: string }).id;
  expect((await accessAudits(srv.app.repo, "id.registered")).map(a => [a.target, a.detail])).toEqual([[id, { harness: host }]]);
  // peer_list reads the session's harness from its ids row.
  expect(await row(srv, "SELECT harness FROM ids WHERE id = ?", id)).toEqual({ harness: host });
  // The label is display only: the grant keeps the full client ID.
  const data = await row<{ data: string | object }>(srv, "SELECT data FROM oauth_grants WHERE id = ?", grant.grantId);
  expect((typeof data!.data === "string" ? JSON.parse(data!.data) : data!.data).clientId).toBe(long);
});
