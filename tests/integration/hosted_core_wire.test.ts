// hosted-core's wire (#430) against a real in-process server, for the
// built-in pi client: the inbox listen acknowledgment on the 2026-07-28
// revision, the server's own status and body for a refusal at initialize, a
// scope refusal classified for a new sign-in, and a session's facts sent by
// session_update over the subscriber wire carrying its handle (#1690 §3).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { FactsSync, type FactsSource } from "../../adapters/hosted-core/src/handles.ts";
import { abortOf, ConnectRefused, InsufficientScope, LISTEN_CAPACITY, listenCapacity, NativeWire, SERVER_TEXT_LIMIT, ServerBusy, Wire, type WireOptions } from "../../adapters/hosted-core/src/wire.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { DEFAULT_MCP_LIMITS } from "../../src/server/config.ts";
import { TestServer } from "../support/server.ts";
import { rows } from "../support/repo_sql.ts";
import { until } from "../support/until.ts";
import { RELEASE } from "../../src/shared/release.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";

const CLIENT = "grayboard-pi";
let srv: TestServer;
const wires: { close(): Promise<void> }[] = [];
beforeEach(async () => { srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }); });
afterEach(async () => {
  await Promise.all(wires.splice(0).map(w => w.close().catch(() => {})));
  await srv.stop();
});
const options = (): WireOptions => ({ url: `${srv.base}/mcp`, client: { name: "grayboard-pi", version: RELEASE } });
const issue = async (scopes = ["grayboard:tools", "grayboard:delivery"]) => (await issueOAuth(srv.app.repo, srv.app.oauth.resource, "alice@example.com", scopes, Date.now(), CLIENT)).token;
// A subscriber wire carrying `handle`; none until its first bind mints one, which the wire keeps.
function subscriber(token: string, wireOptions = options(), handle?: string) {
  const wire = new Wire(wireOptions, { token: async () => token }, new AbortController().signal, handle);
  wires.push(wire);
  return wire;
}
function native(token: string, wireOptions = options()) {
  const wire = new NativeWire(wireOptions, { token: async () => token }, new AbortController().signal);
  wires.push(wire);
  return wire;
}
// A native bind that mints a session: its handle.
async function mint(wire: NativeWire, name: string): Promise<string> {
  const bound = await wire.callTool("bind", { name, create: true }, undefined, undefined);
  return (bound.structuredContent as { session: string }).session;
}

// Pins that the 2026-07-28 stream isn't held back like the legacy GET (#431).
test("subscriptions/listen acknowledges the leased inbox within 1 s", async () => {
  const wire = subscriber(await issue());
  await wire.connect();
  await wire.call("bind", { name: "be", create: true });
  wire.capability = (await wire.call("delivery_open") as { capability: string }).capability;
  const started = performance.now();
  const subscription = await wire.listen();
  const elapsed = performance.now() - started;
  await subscription.close();
  expect(elapsed).toBeLessThan(1000);
});

// The SDK reports a 400 at initialize only as "Version negotiation failed". A server answering the connect with a
// refusal (here a stand-in in front of the real one) reaches the caller with its own status and body.
test("a refusal at initialize surfaces the server's HTTP status and body", async () => {
  const body = JSON.stringify({ code: "bad_request", message: "refused at initialize" });
  const refusing = Bun.serve({ port: 0, fetch: () => new Response(body, { status: 400, headers: { "Content-Type": "application/json" } }) });
  try {
    const wire = native(await issue(), { ...options(), url: `http://127.0.0.1:${refusing.port}/mcp` });
    const error = await wire.connect().then(() => undefined, e => e);
    expect(error).toBeInstanceOf(ConnectRefused);
    expect(error.status).toBe(400);
    expect(error.code).toBe("bad_request");
    expect(error.body).toContain("bad_request");
    expect(error.message).toBe(`Server refused the connection (HTTP 400): ${error.body}`);
  } finally { refusing.stop(true); }
});

test("a token without the tools scope is a scope refusal, never a refresh", async () => {
  let refreshes = 0;
  const wire = new NativeWire(options(), { token: async () => issue(["grayboard:delivery"]), onUnauthorized: async () => { refreshes++; } }, new AbortController().signal);
  wires.push(wire);
  const error = await wire.connect().then(() => wire.callTool("whoami", {}, undefined, undefined)).then(() => undefined, e => e);
  expect(error).toBeInstanceOf(InsufficientScope);
  expect(refreshes).toBe(0);
});

// A root's launcher flag and delivery are facts its subscriber wire declares by session_update under its handle, after
// the native bind that minted it (#520, #1690 §3); a launcher-eligible client's declaration turns the flag on.
test("FactsSync declares a root's launcher and delivery once per tuple under its handle (#520)", async () => {
  const token = await issue();
  const n = native(token);
  await n.connect();
  const handle = await mint(n, "lead");
  const launcher = async () => (await rows<{ launcher: number }>(srv, "SELECT launcher FROM ids WHERE principal = ? AND ended_at IS NULL", "alice@example.com")).map(r => r.launcher);
  expect(await launcher()).toEqual([0]);
  const failures: unknown[] = [];
  const sync = new FactsSync({ launcher: true, delivery: { mode: "poll", source: CLIENT } }, e => failures.push(e));
  const wire = subscriber(token, options(), handle);
  await wire.connect();
  expect(sync.pending("raw-root", handle, true)).toBe(true);
  await sync.sync("raw-root", wire, true);
  expect(await launcher()).toEqual([1]);
  // Sent: the same tuple is not due again; a child (not a root) sends neither fact, so nothing is due for it.
  expect(sync.pending("raw-root", handle, true)).toBe(false);
  expect(sync.pending("raw-child", handle, false)).toBe(false);
  expect(failures).toEqual([]);
});

// A session's model and effort go by session_update when they differ from what its handle last sent (#364): a change
// reaches the server on the next sync; a provider's null clears the server's (#558) and an absent key keeps it.
test("FactsSync sends each session's current model and effort, and only a change (#364, #558)", async () => {
  const token = await issue();
  const n = native(token);
  await n.connect();
  const a = await mint(n, "a"), b = await mint(n, "b");
  const facts = new Map<string, { model?: string | null; effort?: string | null }>([["raw-a", { model: "anthropic/claude-opus-5-5", effort: "high" }], ["raw-b", { model: "openai/gpt-6" }]]);
  const source: FactsSource = { facts: id => facts.get(id) };
  const sync = new FactsSync(source, e => { throw e; });
  const [wa, wb] = [subscriber(token, options(), a), subscriber(token, options(), b)];
  await Promise.all([wa.connect(), wb.connect()]);
  const row = async (name: string) => {
    const result = await n.callTool("peer_list", { include_offline: true }, a, undefined);
    const { peers } = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { peers: Array<{ handle: string; model?: string | null; effort?: string | null }> };
    const peer = peers.find(p => p.handle === `alice@example.com/${name}`); if (!peer) throw new Error(JSON.stringify(peers));
    return { model: peer.model ?? null, effort: peer.effort ?? null };
  };
  await sync.sync("raw-a", wa, false);
  await sync.sync("raw-b", wb, false);
  expect(await row("a")).toEqual({ model: "anthropic/claude-opus-5-5", effort: "high" });
  expect(await row("b")).toEqual({ model: "openai/gpt-6", effort: null });
  expect(sync.pending("raw-a", a, false)).toBe(false);
  facts.set("raw-a", { model: "anthropic/claude-sonnet-5-5" });
  expect(sync.pending("raw-a", a, false)).toBe(true);
  await sync.sync("raw-a", wa, false);
  expect(await row("a")).toEqual({ model: "anthropic/claude-sonnet-5-5", effort: "high" });
  facts.set("raw-b", { model: "openai/gpt-6", effort: "low" });
  await sync.sync("raw-b", wb, false);
  expect(await row("b")).toEqual({ model: "openai/gpt-6", effort: "low" });
  facts.set("raw-b", { model: "openai/gpt-6", effort: null });
  await sync.sync("raw-b", wb, false);
  expect(await row("b")).toEqual({ model: "openai/gpt-6", effort: null });
});

// The harness's suggested name rides the subscriber whoami (#522, #1690 §3): offered first while the session is unbound.
test("a suggested name on the subscriber whoami is offered first (#522)", async () => {
  const wire = subscriber(await issue());
  await wire.connect();
  const { candidates } = await wire.call("whoami", { suggested: "repo-name" }) as { candidates: Array<Record<string, unknown> & { name: string }> };
  // A name that has never existed says so in the structure, not only the instruction text (#1640): bind needs create.
  expect(candidates[0]).toEqual({ name: "repo-name", queued: 0, claims: 0, where: null, suggested: true, fresh: true, create: true });
  const plain = await wire.call("whoami") as { candidates?: Array<{ suggested?: true }> };
  expect((plain.candidates ?? []).some(c => c.suggested)).toBe(false);
});

// A proxy's error page reaches the agent only capped (#276): at connect (the refusal capture) and on a later
// call (the SDK puts a failed POST's whole body in its message).
test("server-supplied error text is capped at connect and on a call", async () => {
  const page = `<html>${"x".repeat(100_000)}</html>`;
  let failCalls = false;
  const proxy = Bun.serve({ port: 0, async fetch(req) {
    const body = req.method === "POST" ? await req.text() : undefined;
    if (failCalls && body?.includes('"tools/call"')) return new Response(page, { status: 500, headers: { "Content-Type": "text/html" } });
    const url = new URL(req.url);
    const upstream = await fetch(`${srv.base}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  } });
  try {
    const token = await issue();
    const proxied = { ...options(), url: `http://127.0.0.1:${proxy.port}/mcp` };
    const wire = native(token, proxied);
    await wire.connect();
    failCalls = true;
    const error = await wire.callTool("whoami", {}, undefined, undefined).then(() => undefined, e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("more characters cut");
    expect(error.message.length).toBeLessThan(SERVER_TEXT_LIMIT + 100);
    const refusal = new ConnectRefused(500, page);
    expect(refusal.message.length).toBeLessThan(SERVER_TEXT_LIMIT + 100);
    expect(refusal.message).toContain("more characters cut");
  } finally { proxy.stop(true); }
});

// #1309: a start's stop aborts its wire's signal; the SDK restates an aborted call as a RequestTimeout carrying only
// the reason's text, so the Controller's abortOf must still read it as that stop. Pins the restatement on the real SDK.
test.each(["whoami", "bind"] as const)("an aborted %s on a real wire is its stop's abort (#1309)", async name => {
  const token = await issue(), stop = new AbortController();
  const wire = new Wire(options(), { token: async () => token }, AbortSignal.any([AbortSignal.timeout(10_000), stop.signal]));
  wires.push(wire);
  await wire.connect();
  const pending = wire.call(name, name === "bind" ? { name: "be", create: true } : {}).then(() => undefined, e => e);
  stop.abort();
  const error = await pending;
  expect(error).toBeDefined();
  expect(abortOf(error, stop.signal)).toBe(true);
  expect(abortOf(error, new AbortController().signal)).toBe(false);
});

// #1394: the Controller retries a swap's listen only on the listen cap's refusal, which it recognizes by the server's
// plain-text body as the SDK raises it. Pins both ends: a second listen past the per-user cap, through the real wire
// and SDK, is exactly what listenCapacity matches, and the first listen's slot is held until it closes.
test("a listen past the per-user listen cap is the refusal listenCapacity matches", async () => {
  await srv.stop();
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 }, mcpLimits: { ...DEFAULT_MCP_LIMITS, listen: { global: 128, perContext: 1 } } });
  const token = await issue();
  const open = async (name: string) => {
    const wire = subscriber(token);
    await wire.connect();
    await wire.call("bind", { name, create: true });
    wire.capability = (await wire.call("delivery_open") as { capability: string }).capability;
    return wire;
  };
  const first = await open("be"), second = await open("fe");
  const held = await first.listen();
  const refused = await second.listen().then(() => undefined, e => e);
  expect(listenCapacity(refused)).toBe(true);
  // The Rust SDK matches the same body (`delivery.rs` `relisten`); cargo isn't in this suite, so its constant is pinned here.
  expect(await Bun.file(new URL("../../sdk/rust/grayboard/src/delivery.rs", import.meta.url)).text()).toContain(`const LISTEN_CAPACITY: &str = "${LISTEN_CAPACITY}";`);
  await held.close();
  await until(async () => {
    const subscription = await second.listen().catch(() => undefined);
    await subscription?.close();
    return subscription;
  }, 5000, "the freed slot admits the second listen");
});

// #1536: a connect refused by the request cap retries and connects once a slot frees. The plain-text 429 it used to get
// reached the SDK's `server/discover` probe as a legacy server, a causeless ERA_NEGOTIATION_FAILED nothing retried.
test("a connect past the per-user request cap retries the server's rate_limited 429 and connects", async () => {
  await srv.stop();
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 }, mcpLimits: { ...DEFAULT_MCP_LIMITS, post: { global: 256, perContext: 1 } } });
  const token = await issue();
  // Hold the user's one POST slot: the server reserves it once the headers authenticate, and keeps it while the body is unread.
  const url = new URL(srv.base);
  const held = await Bun.connect({ hostname: url.hostname, port: Number(url.port), socket: { data() {} } });
  held.write(`POST /mcp HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\n${RELEASE_HEADER}: ${RELEASE}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
  await until(() => srv.app.mcp.activePosts === 1, 5000, "the held POST takes the user's slot");
  const refused = await fetch(`${srv.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, [RELEASE_HEADER]: RELEASE, "Content-Type": "application/json" }, body: "{}" });
  expect(refused.status).toBe(429);
  const body = await refused.json() as { jsonrpc: string; id: null; error: { data: { code: string; retry_after_ms: number } } };
  expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { data: { code: "rate_limited" } } });
  expect(body.error.data.retry_after_ms).toBeGreaterThanOrEqual(500);
  expect(body.error.data.retry_after_ms).toBeLessThan(1500);
  expect(refused.headers.get("Retry-After")).toMatch(/^[12]$/);
  const wire = subscriber(token);
  const connecting = wire.connect();
  await until(() => wire.admissionRetryAfterMs !== undefined, 5000, "the wire is refused and waits to retry");
  held.end();
  await connecting;
  expect(await wire.call("whoami")).toBeTruthy();
});

// #1536: a cap that stays full fails the connect as ServerBusy, an outage the controller retries, whether the wire's
// eight tries run out or a timeout (the SDK's or the wire's own signal) ends the waits first; never the causeless
// ERA_NEGOTIATION_FAILED the last 429 would read as.
test("a connect the request cap refuses on every try fails as ServerBusy", async () => {
  await srv.stop();
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 }, mcpLimits: { ...DEFAULT_MCP_LIMITS, post: { global: 256, perContext: 1 } } });
  const token = await issue();
  const url = new URL(srv.base);
  const held = await Bun.connect({ hostname: url.hostname, port: Number(url.port), socket: { data() {} } });
  try {
    held.write(`POST /mcp HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\n${RELEASE_HEADER}: ${RELEASE}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
    await until(() => srv.app.mcp.activePosts === 1, 5000, "the held POST takes the user's slot");
    const error = await subscriber(token).connect().then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ServerBusy);
    expect((error as ServerBusy).retryAfterMs).toBeGreaterThanOrEqual(500);
  } finally { held.end(); }
}, 30_000);
