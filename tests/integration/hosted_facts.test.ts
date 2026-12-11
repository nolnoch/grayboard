// A hosted session's model and effort over real HTTP (#364, #1690 §3): the subscriber tool session_update sets the
// latest facts of the session its `session` argument names, which peer_list shows and match:{model} filters on; an
// omitted fact is kept; a malformed one is refused; a request's `_meta` fact keys mean nothing. The suggested name
// (#443) is the subscriber whoami's argument and orders the unbound principal's candidates.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../src/server/app.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "../../src/server/rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import type { Candidate } from "../../src/core/bindings.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { PASS_SESSION } from "../../src/shared/session_meta.ts";
import { hostedConnectInstruction } from "../../src/server/hosted.ts";
import { scratchDbPath } from "../support/scratch_db.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";
import { RELEASE } from "../../src/shared/release.ts";

const A = "alice@example.com";
let app: ReturnType<typeof startServer>;
let base: string;
let blobDir: string;
const clients: Client[] = [];
beforeEach(() => {
  blobDir = mkdtempSync(join(tmpdir(), "gb-facts-"));
  app = startServer({ store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: "https://grayboard.example.com:443/hosted", messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [A], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { hostname: "127.0.0.1", background: false });
  base = `http://127.0.0.1:${app.server.port}`;
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close().catch(() => {})));
  await app.stop();
  app.db.close();
  rmSync(blobDir, { recursive: true, force: true });
});

const token = async () => (await issueOAuth(app.repo, app.oauth.resource, A, ["grayboard:tools", "grayboard:delivery"], Date.now(), "grayboard-pi")).token;

// A client of one role; `meta`: a `_meta` every POST carries (a key the server must ignore, #1690 §3).
async function connect(tok: string, role: "native" | "subscriber", meta: Record<string, unknown> = {}) {
  const inject = async (request: Request): Promise<Request> => {
    if (request.method !== "POST" || !Object.keys(meta).length) return request;
    const body = await request.clone().json() as { params?: Record<string, unknown> };
    return new Request(request, { body: JSON.stringify({ ...body, params: { ...body.params, _meta: { ...(body.params?._meta as Record<string, unknown> | undefined), ...meta } } }) });
  };
  const client = new Client({ name: "facts", version: "1" }, { supportedProtocolVersions: ["2026-07-28"], versionNegotiation: { mode: { pin: "2026-07-28" } } });
  clients.push(client);
  const headers = { Authorization: `Bearer ${tok}`, [RELEASE_HEADER]: RELEASE, ...(role === "subscriber" ? { "X-Grayboard-Client": "subscriber" } : {}) };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers }, fetch: async (i, init) => fetch(await inject(new Request(i, init))) }));
  return client;
}
const json = <T>(r: unknown): T => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as T;
// A minting bind's handle (#1690 §2).
async function bind(client: Client, name: string): Promise<string> {
  const bound = await client.callTool({ name: "bind", arguments: { name, create: true } });
  const session = (bound.structuredContent as { session?: unknown } | undefined)?.session;
  if (typeof session !== "string") throw new Error(`bind ${name} minted no session: ${JSON.stringify(bound)}`);
  return session;
}
type Peers = { peers: Array<{ handle: string; model?: string | null; effort?: string | null }> };
const stored = () => app.db.prepare("SELECT model, effort FROM ids WHERE principal = ?").all(A);

test("a hosted session's model and effort show in peer_list and match:{model}, and a change mid-session moves them (#364)", async () => {
  const tok = await token();
  const native = await connect(tok, "native"), subscriber = await connect(tok, "subscriber");
  const session = await bind(native, "be");
  const update = async (args: Record<string, unknown>) => expect((await subscriber.callTool({ name: "session_update", arguments: { session, ...args } })).isError).not.toBe(true);
  await update({ model: "claude-opus-5-5", effort: "high" });
  const listed = json<Peers>(await native.callTool({ name: "peer_list", arguments: { session, match: { model: "claude-opus-5-5" } } }));
  expect(listed.peers).toMatchObject([{ handle: `${A}/be`, model: "claude-opus-5-5", effort: "high" }]);
  // Latest wins; the omitted effort is kept.
  await update({ model: "claude-sonnet-5-5" });
  expect(json<Peers>(await native.callTool({ name: "peer_list", arguments: { session, match: { model: "claude-opus-5-5" } } })).peers).toEqual([]);
  expect(json<Peers>(await native.callTool({ name: "peer_list", arguments: { session, match: { model: "claude-sonnet-5-5" } } })).peers).toMatchObject([{ handle: `${A}/be`, effort: "high" }]);
});

test("a model that isn't a string is refused and stores nothing (#364)", async () => {
  const tok = await token();
  const native = await connect(tok, "native"), subscriber = await connect(tok, "subscriber");
  const session = await bind(native, "be");
  const refused = await subscriber.callTool({ name: "session_update", arguments: { session, model: 5 } });
  expect(refused).toMatchObject({ isError: true, structuredContent: { code: "bad_request" }, content: [{ text: expect.stringContaining("model: Invalid input: expected string") }] });
  expect(stored()).toEqual([{ model: null, effort: null }]);
});

test("a request's _meta model key means nothing: no fact is stored (#1690 §3)", async () => {
  const native = await connect(await token(), "native", { "io.github.nolnoch.grayboard/model": "claude-opus-5-5" });
  const session = await bind(native, "be");
  await native.callTool({ name: "whoami", arguments: { session } });
  expect(stored()).toEqual([{ model: null, effort: null }]);
});

test("the subscriber whoami's suggested name is offered first among the principal's candidates (#443), and its connect text lists it (#1690, parity row 17)", async () => {
  const subscriber = await connect(await token(), "subscriber");
  const answer = json<{ candidates?: Candidate[]; instructions?: string }>(await subscriber.callTool({ name: "whoami", arguments: { suggested: "grayboard-gb-aux" } }));
  expect(answer.candidates?.[0]).toMatchObject({ name: "grayboard-gb-aux", suggested: true, fresh: true });
  expect(answer.instructions).toBe(hostedConnectInstruction(answer.candidates!));
  expect(answer.instructions).toStartWith(PASS_SESSION);
  // The native principal read is the model's: it carries no text (every native token costs every agent).
  const native = json<{ instructions?: string }>(await (await connect(await token(), "native")).callTool({ name: "whoami", arguments: {} }));
  expect(native.instructions).toBeUndefined();
});
