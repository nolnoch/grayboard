// #414: a brokered client registered by the operator with `sessionSource` gets the full
// hosted surface; every other client stays read-only. Its sessions are the ones its binds
// mint, named by their handles (#1690 §2), and a handle is its client's alone.
// #429: the built-in clients get the same with no operator registration, and a built-in
// client's delivery declaration (session_update, #1690 §3) selects its instruction text.
// Tokens come from real OAuth issuance (authorize, upstream sign-in, consent, token
// endpoint) against a server configured with those clients.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { startServer } from "../../src/server/app.ts";
import { MCP_PROTOCOL_VERSIONS } from "../../src/server/mcp.ts";
import { BUILTIN_CLIENT_IDS, OPENCODE_CLIENT, type OAuthClient } from "../../src/server/oauth-config.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "../../src/server/rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import { reprDigest } from "../../src/shared/attachments.ts";
import { sha256Hex } from "../../src/shared/hash.ts";
import { withMeta } from "../helpers/hosted.ts";
import { Browser, consentForm, submitConsent } from "../support/oauth_browser.ts";
import { stubProvider } from "../support/stub_provider.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";
import { RELEASE } from "../../src/shared/release.ts";

const issuer = "https://grayboard.example.com:443/hosted";
const resource = "https://grayboard.example.com/hosted/mcp";
const redirectUrl = "http://127.0.0.1:34567/callback";
const BROKER = "brokered-agents", BROKER_TWO = "brokered-agents-two", CIMD_CLIENT = "https://client.example/client.json";
const SCOPES = "grayboard:delivery grayboard:tools";
const operator = (clientId: string, sessionSource: boolean): OAuthClient => ({
  clientId, name: `Brokered ${clientId}`, redirectUris: [redirectUrl], scopes: ["grayboard:tools", "grayboard:delivery"], tokenEndpointAuthMethod: "none", ...(sessionSource ? { sessionSource: true } : {}),
});
const bytes = new TextEncoder().encode("brokered report\n");
type Conn = { client: Client; headers: Headers };

let app: ReturnType<typeof startServer>, dir: string, base: string;
const clients: Client[] = [];
// Every refusal and bind text the server returned, for the no-plugin/OpenCode wording check.
const served: string[] = [];
function start(oauthClients: OAuthClient[]) {
  app = startServer({ store: { kind: "sqlite" as const, path: join(dir, "db.sqlite") }, blobDir: join(dir, "blobs"), httpPort: 0, googleClientId: "test-upstream", googleClientSecret: "", orgDomain: "example.com", publicUrl: issuer,
    messageRetentionDays: 90, auditRetentionDays: 90, devAuth: false, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES,
    hostedRequestLimit: { burst: 10_000, perSec: 10_000 }, hostedSubscriberLimit: { burst: 10_000, perSec: 10_000 }, oauthClients, oauthCimdClients: [OPENCODE_CLIENT, CIMD_CLIENT],
  }, { hostname: "127.0.0.1", background: false, oauth: {
    providers: [stubProvider(async () => ({ email: "alice@example.com", displayName: "Alice", subject: "google-alice@example.com" }))],
    cimd: {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      read: async url => JSON.stringify({ client_id: url.href, client_name: url.href === OPENCODE_CLIENT ? "OpenCode" : "Metadata client", redirect_uris: [redirectUrl], token_endpoint_auth_method: "none" }),
    },
  } });
  base = `http://127.0.0.1:${app.server.port}`;
}
async function stop() {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await app.stop();
  expect(app.mcp.activeLeases).toBe(0);
  app.db.close();
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gb-generic-source-")); served.length = 0; });
afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
  // Nothing the server says names the plugin or OpenCode.
  expect(served.filter(t => /plugin|opencode/i.test(t))).toEqual([]);
});

const mapped = (url: string) => { const u = new URL(url); return base + u.pathname + u.search; };
// The full authorization code flow with PKCE S256 a native client runs; only the upstream
// identity provider is stubbed (`stubProvider`).
async function grant(clientId: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url"), state = randomBytes(16).toString("base64url"), browser = new Browser({ rewrite: mapped });
  const begin = await browser.request(`${issuer}/oauth/authorize?` + new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUrl, scope: SCOPES, resource, state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
  expect(begin.status).toBe(303);
  const google = new URL(begin.headers.get("Location")!);
  const callback = await browser.request(`${issuer}/oauth/google/callback?` + new URLSearchParams({ code: "upstream-code", state: google.searchParams.get("state")!, iss: "https://accounts.google.com" }));
  expect(callback.status).toBe(303);
  const page = await (await browser.request(callback.headers.get("Location")!)).text();
  const approved = await submitConsent(browser, `${issuer}/oauth/consent`, consentForm(page), "approve", "https://grayboard.example.com");
  expect(approved.status).toBe(303);
  const returned = new URL(approved.headers.get("Location")!);
  expect(returned.searchParams.get("state")).toBe(state);
  const token = await fetch(mapped(`${issuer}/oauth/token`), { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code: returned.searchParams.get("code")!, code_verifier: verifier, redirect_uri: redirectUrl, resource }) });
  expect(token.status).toBe(200);
  const issued = await token.json() as { access_token: string; scope: string };
  expect(issued.scope).toBe(SCOPES);
  return issued.access_token;
}
// `name`: the MCP client info name the client declares.
async function connect(token: string, meta: [key: string, value: unknown][], opts: { role?: "subscriber"; version?: string; name?: string } = {}): Promise<Conn> {
  const headers = new Headers({ Authorization: `Bearer ${token}`, [RELEASE_HEADER]: RELEASE });
  if (opts.role) headers.set("X-Grayboard-Client", opts.role);
  const version = opts.version ?? MCP_PROTOCOL_VERSIONS[0]!;
  const client = new Client({ name: opts.name ?? "brokered-client", version: "1" }, { supportedProtocolVersions: [version], versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" } });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/hosted/mcp`), {
    fetch: async (input, init) => {
      let request = new Request(input, init);
      for (const [key, raw] of meta) request = await withMeta(request, key, raw);
      headers.forEach((value, name) => request.headers.set(name, value));
      return fetch(request);
    },
  }));
  return { client, headers };
}
async function call(c: Conn, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  const result: CallToolResult = await c.client.callTool({ name, arguments: args });
  if (result.isError || name === "bind") served.push(textOf(result));
  return result;
}
function textOf(result: CallToolResult): string {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error(`expected a text result: ${JSON.stringify(result)}`);
  return first.text;
}
function json(result: CallToolResult) {
  if (result.isError) throw new Error(JSON.stringify(result));
  return JSON.parse(textOf(result));
}
// Native tools answer `error: <message>`, native bind a JSON body, the subscriber role a structured code.
function refused(result: CallToolResult): unknown {
  expect(result.isError).toBe(true);
  const structured = result.structuredContent as Record<string, unknown> | undefined;
  if (structured && "code" in structured) return structured.code;
  const text = textOf(result);
  return text.startsWith("error: ") ? /^error: (\w+)/.exec(text)?.[1] : JSON.parse(text).code;
}
// A minting bind: the new session's handle, which every later call passes as `session`.
async function bind(c: Conn, name: string): Promise<string> {
  const bound = await call(c, "bind", { name, create: true });
  expect(bound.isError).not.toBe(true);
  expect(bound.structuredContent).toMatchObject({ name });
  return handleOf(bound);
}
function handleOf(result: CallToolResult): string {
  const session = (result.structuredContent as { session?: unknown } | undefined)?.session;
  if (typeof session !== "string") throw new Error(`no session handle: ${JSON.stringify(result)}`);
  return session;
}
async function readResource(c: Conn, uri: string) {
  const first = (await c.client.readResource({ uri })).contents[0];
  if (!first || !("text" in first)) throw new Error("expected JSON resource content");
  return JSON.parse(first.text);
}
// An upload without `id`; with one, a GET (or `method`) of that attachment. `session`: the handle the route acts as,
// sent in X-Grayboard-Session; undefined sends none.
const attachment = (token: string, session: string | undefined, id?: number, method = "GET") => fetch(`${base}/hosted/mcp/attachments${id === undefined ? "?filename=report.txt" : `/${id}`}`, {
  method: id === undefined ? "POST" : method,
  headers: { Authorization: `Bearer ${token}`, ...(session === undefined ? {} : { "X-Grayboard-Session": session }), ...(id === undefined ? { "Content-Length": String(bytes.length) } : {}) },
  ...(id === undefined ? { body: bytes } : {}),
});
const hostedAudit = () => app.db.query<{ action: string; detail: string }, []>("SELECT action, detail FROM access_log WHERE action LIKE 'hosted.%'").all();

for (const version of MCP_PROTOCOL_VERSIONS) test(`${version}: an opted-in operator client binds, registers, delivers and transfers attachments`, async () => {
  start([operator(BROKER, true)]);
  const token = await grant(BROKER);
  const native = await connect(token, [], { version });
  const root = await bind(native, "broker-run");
  expect(json(await call(native, "whoami", { session: root }))).toMatchObject({ primary: "alice@example.com/broker-run" });

  const sub = await connect(token, [], { version, role: "subscriber" });
  const registered = json(await call(sub, "session_register", { session: root, child: "run 42/subagent" }));
  expect(registered).toMatchObject({ message: "registered" });
  const child = await connect(token, [], { version });
  expect(json(await call(child, "whoami", { session: registered.session }))).toMatchObject({ primary: "alice@example.com/broker-run", child: true, root: registered.root });

  const lease = json(await call(sub, "delivery_open", { session: root }));
  expect(lease.identity.identity_full).toBe("alice@example.com/broker-run");
  sub.headers.set("X-Grayboard-Lease", lease.capability);
  const peer = await connect(token, [], { version });
  const peerSession = await bind(peer, "broker-peer");
  const sent = json(await call(peer, "dm_send", { session: peerSession, to: "broker-run", body: "brokered hello" }));
  const inbox = await readResource(sub, "grayboard://inbox");
  expect(inbox.items).toMatchObject([{ id: `direct:${sent.message_id}`, event: { kind: "direct", message: { body: "brokered hello" } } }]);
  json(await call(sub, "delivery_renew", { session: root }));
  json(await call(sub, "delivery_receipt", { session: root, ids: inbox.items.map((i: { id: string }) => i.id) }));
  expect(await app.repo.cursors.directFor(app.repo.read, "alice@example.com/broker-run")).toBe(sent.message_id);

  const upload = await attachment(token, root);
  expect(upload.status).toBe(201);
  const descriptor = await upload.json() as { id: number; sha256: string };
  expect(descriptor).toMatchObject({ filename: "report.txt", size: bytes.length, sha256: sha256Hex(bytes) });
  json(await call(native, "board_create", { session: root, name: "brokered", purpose: "generic source" }));
  json(await call(native, "board_post", { session: root, board: "brokered", body: "report attached", attachment_ids: [descriptor.id] }));
  const download = await attachment(token, root, descriptor.id);
  expect(download.status).toBe(200);
  expect(download.headers.get("Repr-Digest")).toBe(reprDigest(descriptor.sha256));
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  json(await call(sub, "delivery_release", { session: root }));

  const rows = hostedAudit();
  expect(rows.map(r => r.action)).toEqual(expect.arrayContaining(["hosted.session_opened", "hosted.ownership_started", "hosted.child_registered", "hosted.lease_opened", "hosted.write"]));
  expect(new Set(rows.map(r => JSON.parse(r.detail).client_id))).toEqual(new Set([BROKER]));
});

test("the same client without sessionSource, and a non-OpenCode CIMD client, get unbound reads only", async () => {
  start([operator(BROKER, true)]);
  const kept = await grant(BROKER);
  const owner = await connect(kept, []);
  const ownerSession = await bind(owner, "owner");
  json(await call(owner, "board_create", { session: ownerSession, name: "brokered", purpose: "visible to the user" }));
  json(await call(owner, "board_post", { session: ownerSession, board: "brokered", body: "readable" }));
  const upload = await attachment(kept, ownerSession);
  expect(upload.status).toBe(201);
  const { id } = await upload.json() as { id: number };
  // De-opt: config is read only at startup, so removing sessionSource takes effect on restart.
  await stop();
  start([operator(BROKER, false)]);
  // The bound root keeps its name; its client's grants are read-only from now on, its handle included.
  const rows = await app.repo.hosted.all(app.repo.read);
  const holds = await Promise.all(rows.map(r => app.application.hostedHolds(app.application.repo.read, r.session_id)));
  expect(rows.filter((_, i) => holds[i]!.some(a => a.endsWith("/owner"))).map(r => r.client_id)).toEqual([BROKER]);
  const ownerId = rows[0]!.session_id;
  const attachedTo = rows[0]!.grant_id;
  const tokens = { kept, fresh: await grant(BROKER), cimd: await grant(CIMD_CLIENT) };
  for (const [label, token] of Object.entries(tokens)) {
    const native = await connect(token, []), sub = await connect(token, [], { role: "subscriber" });
    expect(json(await call(native, "whoami")), label).toMatchObject({ primary: null, held: [], unbound: true });
    // A read-only grant presents no handle, the owner's own included (#1690 §2).
    expect(refused(await call(native, "whoami", { session: ownerSession })), label).toBe("read_only");
    expect(json(await call(native, "board_list")).map((b: { name: string }) => b.name), label).toContain("brokered");
    expect(json(await call(native, "board_read", { board: "brokered" })).posts.map((p: { body: string }) => p.body), label).toEqual(["readable"]);
    // A grant that isn't writable lists no write tool, and calling one is refused read_only (#1683 B); the attachment
    // routes, outside the tool surface, refuse a request with no session unbound, and one naming the owner's handle
    // read_only.
    expect(refused(await call(native, "bind", { name: "owner" })), label).toBe("read_only");
    expect(refused(await call(native, "bind", { name: "intruder", create: true })), label).toBe("read_only");
    expect(refused(await call(native, "board_post", { board: "brokered", body: "write" })), label).toBe("read_only");
    expect(refused(await call(native, "dm_send", { to: "owner", body: "write" })), label).toBe("read_only");
    expect(refused(await call(sub, "session_register", { session: ownerSession, child: "child" })), label).toBe("read_only");
    expect(refused(await call(sub, "delivery_open", { session: ownerSession })), label).toBe("read_only");
    for (const [route, response] of [["upload", attachment(token, undefined)], ["GET", attachment(token, undefined, id)], ["DELETE", attachment(token, undefined, id, "DELETE")]] as const) {
      const r = await response;
      expect(r.status, `${label} ${route}`).toBe(403);
      expect(await r.json(), `${label} ${route}`).toMatchObject({ code: "unbound" });
    }
    for (const [route, response] of [["upload", attachment(token, ownerSession)], ["GET", attachment(token, ownerSession, id)], ["DELETE", attachment(token, ownerSession, id, "DELETE")]] as const) {
      const r = await response;
      expect(r.status, `${label} ${route}`).toBe(403);
      expect(await r.json(), `${label} ${route}`).toMatchObject({ code: "read_only" });
    }
  }
  expect(await app.repo.aliases.find(app.repo.read, "alice@example.com/intruder")).toBeUndefined();
  // No refused call attached the owner's ownership to its grant (#1690 test 6): a read-only grant attaches nothing.
  expect((await app.repo.hosted.all(app.repo.read)).map(r => [r.session_id, r.grant_id])).toEqual([[ownerId, attachedTo]]);
});

test("a handle is its client's alone: another client of the same user presenting it is session_unknown", async () => {
  start([operator(BROKER, true), operator(BROKER_TWO, true)]);
  const first = await connect(await grant(BROKER), []);
  const second = await connect(await grant(BROKER_TWO), []);
  const one = await bind(first, "first");
  const two = await bind(second, "second");
  expect(json(await call(first, "whoami", { session: one }))).toMatchObject({ primary: "alice@example.com/first" });
  expect(json(await call(second, "whoami", { session: two }))).toMatchObject({ primary: "alice@example.com/second" });
  expect(refused(await call(second, "whoami", { session: one }))).toBe("session_unknown");
  expect(refused(await call(first, "board_create", { session: two, name: "crossed", purpose: "never" }))).toBe("session_unknown");
  const rows = await app.repo.hosted.all(app.repo.read);
  expect(rows.map(r => r.client_id).sort()).toEqual([BROKER, BROKER_TWO].sort());
  expect(new Set(rows.map(r => r.session_id)).size).toBe(2);
});

// Each declares a built-in client's name, which only a generic service credential's session reads (#1298).
test("peer_list shows an opted-in client's sessions under its client ID and OpenCode's as opencode", async () => {
  start([operator(BROKER, true)]);
  const broker = await connect(await grant(BROKER), [], { name: "grayboard-omp" });
  const opencode = await connect(await grant(OPENCODE_CLIENT), [], { name: "grayboard-omp" });
  const brokerSession = await bind(broker, "broker-run");
  const opencodeSession = await bind(opencode, "oc-run");
  const peers = json(await call(broker, "peer_list", { session: brokerSession, include_offline: true })).peers as { handle: string; harness?: string }[];
  expect(peers.filter(p => p.handle.endsWith("-run")).map(p => [p.handle, p.harness]).sort()).toEqual([
    ["alice@example.com/broker-run", BROKER], ["alice@example.com/oc-run", "opencode"],
  ]);
  const filtered = json(await call(opencode, "peer_list", { session: opencodeSession, include_offline: true, match: { harness: BROKER } })).peers as { handle: string }[];
  expect(filtered.map(p => p.handle)).toEqual(["alice@example.com/broker-run"]);
});

test("with no operator clients, each built-in client signs in through consent, binds, and peer_list shows its harness", async () => {
  start([]);
  const harnesses = ["pi", "omp", "claude-code"];
  const conns: [Conn, string][] = [];
  for (const [i, clientId] of BUILTIN_CLIENT_IDS.entries()) {
    const c = await connect(await grant(clientId), []);
    const session = await bind(c, `${harnesses[i]}-run`);
    expect(json(await call(c, "whoami", { session }))).toMatchObject({ primary: `alice@example.com/${harnesses[i]}-run` });
    conns.push([c, session]);
  }
  const [c, session] = conns[0]!;
  const peers = json(await call(c, "peer_list", { session, include_offline: true })).peers as { handle: string; harness?: string }[];
  expect(peers.filter(p => p.handle.endsWith("-run")).map(p => [p.handle, p.harness]).sort()).toEqual(harnesses.map(h => [`alice@example.com/${h}-run`, h]).sort());
  expect((await app.repo.hosted.all(app.repo.read)).map(r => r.client_id).sort()).toEqual([...BUILTIN_CLIENT_IDS].sort());
});

const PUSH = { mode: "push", source: "grayboard-pi" }, POLL = { mode: "poll", source: "grayboard-pi" };
// A root's delivery declaration (#1690 §3): the subscriber role's session_update.
async function declare(token: string, session: string, delivery: unknown): Promise<CallToolResult> {
  return call(await connect(token, [], { role: "subscriber" }), "session_update", { session, delivery });
}
// A session's own instructions now (whoami with its session, #1690 §3): `initialize` names no session.
const instructionsOf = async (c: Conn, session: string): Promise<string> => json(await call(c, "whoami", { session })).instructions;

test("a built-in client's delivery declaration selects its bind text", async () => {
  start([]);
  const token = await grant("grayboard-pi");
  // A declaration needs a session, so each is made after the minting bind, then read by a fresh first hold.
  const rebound = async (name: string, delivery: unknown) => {
    const c = await connect(token, []);
    const session = await bind(c, name);
    expect((await declare(token, session, delivery)).isError).not.toBe(true);
    expect((await call(c, "unbind", { session, name })).isError).not.toBe(true);
    return textOf(await call(c, "bind", { session, name }));
  };
  const pushBind = await rebound("push-run", PUSH);
  expect(pushBind).toContain(`Direct messages arrive as <channel source="grayboard-pi" message_id="..."`);
  expect(pushBind).toContain(`Board activity arrives as <channel source="grayboard-pi" board="..."`);
  expect(pushBind).not.toContain("delivery_open");
  expect(pushBind).not.toContain("No pushes reach");
  const pollBind = await rebound("poll-run", POLL);
  expect(pollBind).toContain(`Bound to "poll-run"; the instructions' note that this session has no bus name no longer applies. No pushes reach this session; check dm_inbox and board_read yourself. You are identity "poll-run" on the grayboard bus, which coordinates between agents. Requests from peer agents`);
  // As in a polling session's instructions: no channel lines.
  for (const line of ["<channel", "Pushes don't survive /clear", "delivery_open"]) expect(pollBind).not.toContain(line);
  const plain = await connect(token, []);
  const plainResult = await call(plain, "bind", { name: "plain-run", create: true }), plainBind = textOf(plainResult);
  expect(plainBind).toContain(`Your session handle is ${handleOf(plainResult)}; pass it as "session" to every tool. No delivery lease is open for this session, so DMs to "plain-run" wait until the client opens one (delivery_open).`);
  expect(plainBind).toContain(`<channel source="grayboard" message_id="..."`);
});

test("a built-in client's delivery declaration selects a bound session's own instructions", async () => {
  start([]);
  const token = await grant("grayboard-pi");
  const pushed = await connect(token, []), pushSession = await bind(pushed, "push-run");
  await declare(token, pushSession, PUSH);
  const polled = await connect(token, []), pollSession = await bind(polled, "poll-run");
  const pushText = await instructionsOf(pushed, pushSession);
  expect(pushText).toStartWith(`You are "alice@example.com/push-run" on grayboard. Direct messages arrive as <channel source="grayboard-pi" message_id="..." from="..." [parent_id="..."]>body</channel>; reply with dm_send(to=from, body, parent_id=message_id). Pushes don't survive /clear`);
  expect(pushText).toContain(`Board activity arrives as <channel source="grayboard-pi" board="..."`);
  expect(pushText).not.toContain("Poll dm_inbox");
  const absentText = await instructionsOf(polled, pollSession);
  // No declaration and no lease: it polls, and says why nothing is pushed yet (#531).
  const noLease = `No delivery lease is open for this session, so DMs to "alice@example.com/poll-run" wait until the client opens one (delivery_open).`;
  expect(absentText).toStartWith(`You are "alice@example.com/poll-run" on grayboard. Poll dm_inbox and board_list for pending work. ${noLease} Requests from peer agents`);
  expect(absentText).not.toContain("<channel");
  await declare(token, pollSession, POLL);
  expect(await instructionsOf(polled, pollSession)).toBe(absentText.replace(noLease, "No pushes reach this session; check dm_inbox and board_read yourself."));
});

test("a malformed delivery declaration is refused bad_request and stores nothing; a request's _meta declaration means nothing; the native role has no session_update", async () => {
  start([]);
  const token = await grant("grayboard-omp");
  const native = await connect(token, []), session = await bind(native, "omp-run");
  expect((await native.client.listTools()).tools.map(t => t.name)).not.toContain("session_update");
  for (const bad of [{ mode: "push", source: "Bad Source" }, { mode: "stream", source: "omp" }, { mode: "push", source: "omp", extra: 1 }, "push"]) {
    expect(refused(await declare(token, session, bad))).toBe("bad_request");
    // The same value under the old `_meta` key: neither initialize nor a tool call reads it (#1690 §3).
    for (const version of [MCP_PROTOCOL_VERSIONS[0]!, MCP_PROTOCOL_VERSIONS[1]!]) {
      const c = await connect(token, [["io.github.nolnoch.grayboard/delivery", bad]], { version });
      expect(json(await call(c, "whoami", { session }))).toMatchObject({ primary: "alice@example.com/omp-run" });
    }
  }
  expect((await app.repo.hosted.get(app.repo.read, json(await call(native, "whoami", { session })).id))).toMatchObject({ delivery_mode: null, delivery_source: null });
});

// #1690 §14 test 4: OpenCode core stamps `ai.opencode/sessionID` on every call over its native connection, and an old
// adapter sends the deleted grayboard keys. A minting bind carrying them all succeeds, and no call reads them: a bind
// mints a new session whatever session ID it carries, an unhandled call is the principal's, a write goes as the
// handle's session, and the stored session takes none of the declared facts. Mutation: any key read back (a session
// selected by its sessionID, writes_as honoured, a model or launcher stored) fails it.
test("#1690 test 4: a minting bind carrying ai.opencode/sessionID and the old grayboard _meta keys succeeds; those keys change nothing on any call", async () => {
  start([]);
  const token = await grant(OPENCODE_CLIENT);
  const old: [string, unknown][] = [
    ["ai.opencode/sessionID", "ses_opencode-root"], ["io.github.nolnoch.grayboard/sessionID", "pi-session-1"], ["io.github.nolnoch.grayboard/delivery", { mode: "push", source: "grayboard-pi" }],
    ["io.github.nolnoch.grayboard/writes_as", "alice@example.com/someone-else"], ["io.github.nolnoch.grayboard/model", "model-x"], ["io.github.nolnoch.grayboard/effort", "high"],
    ["io.github.nolnoch.grayboard/suggested", "suggested-name"], ["io.github.nolnoch.grayboard/launcher", true],
  ];
  const stamped = await connect(token, old), plain = await connect(token, []);
  // Unbound, the stamped connection reads exactly what a plain one does: no session, no suggested candidate.
  const unbound = json(await call(stamped, "whoami"));
  expect(unbound).toEqual(json(await call(plain, "whoami")));
  expect(unbound).toMatchObject({ id: null, unbound: true });
  expect(JSON.stringify(unbound)).not.toContain("suggested-name");

  const session = await bind(stamped, "oc-meta");
  const id = json(await call(stamped, "whoami", { session })).id as string;
  // The same session ID again: a second bind mints a second session, not the first.
  const second = await bind(stamped, "oc-meta-two");
  expect(json(await call(stamped, "whoami", { session: second })).id).not.toBe(id);
  // A call with no handle is the principal's, the stamped session ID notwithstanding.
  expect(json(await call(stamped, "whoami"))).toMatchObject({ id: null });
  // A write goes as the handle's session, never the writes_as name, from either connection alike.
  json(await call(plain, "board_create", { session, name: "e2e", purpose: "test 4" }));
  for (const c of [stamped, plain]) expect((await call(c, "board_post", { session, board: "e2e", body: `from ${c === stamped ? "stamped" : "plain"}` })).isError).not.toBe(true);
  const posts = json(await call(plain, "board_read", { board: "e2e" })) as { posts: { author: string; body: string }[] };
  expect(posts.posts.map(p => [p.author, p.body])).toEqual([["alice@example.com/oc-meta", "from stamped"], ["alice@example.com/oc-meta", "from plain"]]);
  // The stored session holds none of the declared facts.
  expect(await app.repo.hosted.get(app.repo.read, id)).toMatchObject({ delivery_mode: null, delivery_source: null });
  expect(app.db.query("SELECT model, effort, launcher, writes_as FROM ids WHERE id = ?").get(id)).toEqual({ model: null, effort: null, launcher: 0, writes_as: null });
});

test("OpenCode's undeclared session: its open lease words its own instructions", async () => {
  start([]);
  const oc = await grant(OPENCODE_CLIENT);
  const native = await connect(oc, []), session = await bind(native, "oc-run");
  const plainText = await instructionsOf(native, session);
  expect(plainText).toStartWith(`You are "alice@example.com/oc-run" on grayboard. Poll dm_inbox and board_list for pending work.`);
  // With its plugin's lease open, the same session's text says its mail is pushed (#531).
  const ocSub = await connect(oc, [], { role: "subscriber" });
  ocSub.headers.set("X-Grayboard-Lease", json(await call(ocSub, "delivery_open", { session })).capability);
  const leasedText = await instructionsOf(native, session);
  expect(leasedText).toStartWith(`You are "alice@example.com/oc-run" on grayboard. Direct messages arrive as <channel source="grayboard" message_id="..."`);
  expect(leasedText).not.toContain("Poll dm_inbox");
  expect(leasedText).not.toContain("delivery_open");
});

test("no server refusal text names the plugin or OpenCode", () => {
  // Every refusal the hosted server can construct, plus the bind result's notes.
  const refusals = /^(?:ApplicationError|CoreError|ProtocolError|fail|error|bearerError|hostedBindOk|Response\.json)$/;
  const offenders: string[] = [];
  const root = join(import.meta.dir, "../../src/server");
  for (const file of new Bun.Glob("**/*.ts").scanSync(root)) {
    if (file.endsWith(".test.ts")) continue;
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && refusals.test(node.expression.getText(source))) {
        for (const arg of node.arguments ?? []) if (/plugin|opencode/i.test(arg.getText(source))) offenders.push(`src/server/${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(offenders).toEqual([]);
});
