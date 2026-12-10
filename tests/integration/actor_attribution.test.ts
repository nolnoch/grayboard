// #1691 §8 tests 9, 12 and 16 over real HTTP: a grant's end and re-consent under one agent label (9), a service run
// token's per-agent roots (12), and the agent on every hosted.write row (16).
import { afterEach, expect, test } from "bun:test";
import { NativeWire } from "../../adapters/hosted-core/src/wire.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { exec, rows } from "../support/repo_sql.ts";
import { serviceRun } from "../support/service_token.ts";
import { TestServer } from "../support/server.ts";
import { RELEASE } from "../../src/shared/release.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";

const A = "alice@example.com", ROOT = "root@example.com";
let srv: TestServer | HostedServer | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  srv = undefined;
});
const actors = (on: TestServer) => rows<{ id: string; label: string; client_id: string }>(on, "SELECT id, label, client_id FROM oauth_actors ORDER BY label");
const roots = (on: TestServer) => rows<{ session_id: string; actor_id: string | null; grant_id: string }>(on,
  "SELECT s.session_id, h.actor_id, s.grant_id FROM hosted_sessions s JOIN hosted_handles h ON h.session_id = s.session_id WHERE s.root_session_id IS NULL AND h.ended_at IS NULL");
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "actor-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
// A raw tools/call under `token`, naming `actor` or none: its HTTP status.
async function status(on: TestServer, token: string, actor?: string): Promise<number> {
  const r = await fetch(`${on.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, [RELEASE_HEADER]: RELEASE, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "whoami", ...(actor ? { "X-Grayboard-Actor": actor } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {}, _meta: META } }) });
  await r.body?.cancel();
  return r.status;
}

// Test 9. The server's auth checks a grant's expiry on its own clock, so the grant's end here is a revoke through
// /oauth/revoke; the sweep ends an expired grant's roots as #1690 test 7 checks (hosted_grant_expiry.test.ts).
// Mutation: key the actor by grant (the re-consented label gets a new ID), or skip attachGrant for an actor-resolved
// call (the root stays on the first grant and its revoke ends it).
test("9: re-consent with the same label reaches the same agent and its root attaches; the ended grant's token is refused with or without the header", async () => {
  const s = srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  await s.app.ready;
  const first = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  let token = first.token;
  const be = new HostedSession(`${s.base}/mcp`, first.token, "be", { delivery: false, actor: "run-1", token: async () => token });
  sessions.push(be);
  await be.connect();
  const [agent] = await actors(s);
  const [root] = await roots(s);
  expect(root).toEqual({ session_id: expect.any(String), actor_id: agent!.id, grant_id: first.grantId });
  expect(await status(s, first.token, "run-1")).toBe(200);

  // Re-consent: a new grant of the same client. The same label is the same agent, and its next call (no session: the
  // agent's root) attaches the root to the new grant.
  const second = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  token = second.token;
  expect(await be.call<{ id: string; actor: string }>("whoami")).toMatchObject({ id: root!.session_id, actor: agent!.id });
  expect(await actors(s)).toEqual([agent!]);
  expect(await roots(s)).toEqual([{ ...root!, grant_id: second.grantId }]);
  expect((await accessAudits(s, "hosted.grant_attached")).map(a => [a.target, a.detail.from, a.detail.to, a.detail.actor, a.detail.actor_label]))
    .toEqual([[root!.session_id, first.grantId, second.grantId, agent!.id, "run-1"]]);

  // The first grant ends: its token is refused before any agent is resolved, with or without the header, a new label
  // included, and creates nothing. The root, on the second grant now, lives on. (A call under the first grant before
  // its revoke would have attached the root back to it, and the revoke would have ended it.)
  const revoked = await fetch(`${s.base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: first.refreshToken, client_id: HOSTED_CLIENT }) });
  expect(revoked.status).toBe(200);
  expect([await status(s, first.token), await status(s, first.token, "run-1"), await status(s, first.token, "run-2")]).toEqual([401, 401, 401]);
  expect(await actors(s)).toEqual([agent!]);
  expect(await be.call<{ id: string }>("whoami")).toMatchObject({ id: root!.session_id });
  expect((await roots(s)).map(r => r.session_id)).toEqual([root!.session_id]);
});

// Test 12. Mutation: key the actor's root by the principal rather than the actor (one root for all 200 labels).
test("12: one client_credentials run token naming 200 labels makes 200 agents with 200 separate roots, from one mint", async () => {
  const s = srv = await hostedServer({ admins: [ROOT] });
  const run = await serviceRun(s);
  const wire = new NativeWire({ url: `${s.base}/mcp`, client: { name: "ingest-run", version: RELEASE } }, { token: async () => run.token }, new AbortController().signal);
  await wire.connect();
  try {
    const labels = Array.from({ length: 200 }, (_, i) => `run-${String(i).padStart(3, "0")}`);
    // 32 binds in flight, under the grant's 64 concurrent POSTs: this test is attribution, not admission, and a
    // slower store (Postgres) would otherwise hold enough of 200 at once to spend the wire's capacity retries.
    const bound: { id: string; actor: string }[] = new Array(labels.length);
    let next = 0;
    await Promise.all(Array.from({ length: 32 }, async () => {
      for (let i = next++; i < labels.length; i = next++) {
        const r = await wire.callTool("bind", { name: labels[i]!, create: true }, undefined, labels[i]!);
        expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
        bound[i] = r.structuredContent as { id: string; actor: string };
      }
    }));
    const made = await actors(s);
    expect(made.map(a => a.label)).toEqual(labels);
    expect(new Set(made.map(a => a.client_id))).toEqual(new Set([run.clientId]));
    // Each bind is its agent's: 200 distinct roots, each under the agent its label named.
    const byLabel = new Map(made.map(a => [a.label, a.id]));
    expect(bound.map(b => b.actor)).toEqual(labels.map(l => byLabel.get(l)!));
    expect(new Set(bound.map(b => b.id)).size).toBe(200);
    const live = await roots(s);
    expect(live).toHaveLength(200);
    expect(new Set(live.map(r => r.actor_id))).toEqual(new Set(made.map(a => a.id)));
    // Per-agent attribution in the audit: each root's opening names its agent and label.
    const opened = await accessAudits(s, "hosted.session_opened");
    expect(opened.map(a => a.detail.actor_label).sort()).toEqual(labels);
    // One mint: serviceRun's, and no other token was issued for the run.
    expect((await accessAudits(s, "oauth.token_issued")).filter(a => a.detail.client_id === run.clientId)).toHaveLength(1);
  } finally { await wire.close(); }
});

// Test 16. Mutation: drop actorDetail from the hosted audit helper, or stop writing access_log.actor_id.
test("16: hosted.write carries the agent and its label, and access_log.actor_id is set; oauth.actor_created writes once per agent", async () => {
  const s = srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  await s.app.ready;
  const grant = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  const be = new HostedSession(`${s.base}/mcp`, grant.token, "be", { delivery: false, actor: "run-1" });
  sessions.push(be);
  await be.connect();
  await be.call("board_create", { name: "e2e", purpose: "test" });
  await be.call("board_post", { board: "e2e", body: "hello" });
  await be.call("claim_take", { key: "ticket:ENG-142" });
  const [agent] = await actors(s);
  const writes = await rows<{ actor_id: string | null; detail: string }>(s, "SELECT actor_id, detail FROM access_log WHERE action = 'hosted.write' ORDER BY id");
  expect(writes.length).toBeGreaterThanOrEqual(2);
  for (const w of writes) {
    expect(w.actor_id).toBe(agent!.id);
    expect(JSON.parse(w.detail)).toMatchObject({ actor: agent!.id, actor_label: "run-1" });
  }
  expect((await accessAudits(s, "oauth.actor_created")).map(a => a.detail.label)).toEqual(["run-1"]);
});
