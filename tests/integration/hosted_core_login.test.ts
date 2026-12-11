// hosted-core's login (#430) against a real in-process server behind a
// counting proxy, which is also the issuer every client sees: a scripted
// browser through the real consent page (only the upstream Google exchange
// is stubbed), one grant for concurrent logins, exactly one refresh request
// across processes, a stopped refresh holder that nobody takes over, a lost
// refresh response that revokes instead of replaying, the refusals that need
// a new login, the 401 refresh, and logout through the credential port.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessExpired, Refusal, ServerOutdated } from "../../adapters/hosted-core/src/model.ts";
import { Login, LoginFailed, type GrantStore, type LoginConfig } from "../../adapters/hosted-core/src/login.ts";
import { tryAcquire } from "../../adapters/hosted-core/src/lock.ts";
import { InsufficientScope, NativeWire, ServerUnreachable } from "../../adapters/hosted-core/src/wire.ts";
import { writeJsonAtomic } from "../../adapters/hosted-core/src/storage.ts";
import type { RecordStatus } from "../../adapters/hosted-core/src/diagnostics.ts";
import { startServer } from "../../src/server/app.ts";
import { DEFAULT_TRUSTED_PROXIES } from "../../src/server/client_addr.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "../../src/server/rate_limit.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { browse as browseConsent } from "../support/hosted_oauth.ts";
import { until } from "../support/until.ts";
import { stubProvider } from "../support/stub_provider.ts";
import { RELEASE } from "../../src/shared/release.ts";

const CLIENT = "grayboard-pi";
const FIXTURE = join(import.meta.dir, "../../adapters/hosted-core/tests/fixtures/login-client.ts");

// ---- the proxy: the issuer's origin, counting refresh requests ----
type Hook = (req: IncomingMessage, body: Buffer, res: ServerResponse, forward: () => Promise<Response>) => Promise<void>;
let proxy: Server, issuer: string, target: string;
let refreshes = 0;
let onRefresh: Hook | undefined;
async function forward(req: IncomingMessage, body: Buffer): Promise<Response> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length"].includes(k)) headers.set(k, v);
  return fetch(new URL(req.url!, target), { method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined, redirect: "manual" });
}
async function relay(upstream: Response, res: ServerResponse) {
  const headers: Record<string, string | string[]> = {};
  upstream.headers.forEach((v, k) => { if (k !== "set-cookie" && k !== "content-length" && k !== "content-encoding") headers[k] = v; });
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(upstream.status, headers);
  if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
  res.end();
}
function startProxy(): Promise<void> {
  proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    try {
      if (req.method === "POST" && req.url === "/oauth/token" && new URLSearchParams(body.toString()).get("grant_type") === "refresh_token") {
        refreshes++;
        if (onRefresh) return await onRefresh(req, body, res, () => forward(req, body));
      }
      await relay(await forward(req, body), res);
    } catch { res.destroy(); }
  });
  return new Promise(resolve => proxy.listen(0, "127.0.0.1", () => {
    const address = proxy.address();
    issuer = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    resolve();
  }));
}

let app: ReturnType<typeof startServer>, dir: string, stateDir: string, resource: string;
const children: Bun.Subprocess[] = [];
const logins: Login[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gb-login-"));
  stateDir = join(dir, "state");
  refreshes = 0; onRefresh = undefined;
  await startProxy();
  app = startServer({ store: { kind: "sqlite" as const, path: join(dir, "db.sqlite") }, blobDir: join(dir, "blobs"), httpPort: 0, googleClientId: "test-upstream", googleClientSecret: "", orgDomain: "example.com", publicUrl: issuer,
    messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES,
    hostedRequestLimit: { burst: 10_000, perSec: 10_000 }, hostedSubscriberLimit: { burst: 10_000, perSec: 10_000 }, oauthClients: [],
  }, { hostname: "127.0.0.1", background: false, oauth: { providers: [stubProvider(async () => ({ email: "alice@example.com", displayName: "Alice", subject: "google-alice@example.com" }))] } });
  target = `http://127.0.0.1:${app.server.port}`;
  resource = app.oauth.resource;
});
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill("SIGCONT"); child.kill("SIGKILL"); await child.exited; }
  logins.length = 0;
  await app.stop();
  app.db.close();
  await new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); });
  rmSync(dir, { recursive: true, force: true });
});

// ---- helpers ----
type Recorder = { presented: string[]; notices: string[]; diagnostics: Omit<RecordStatus, "time">[] };
function login(overrides: Partial<LoginConfig> = {}): Login & { seen: Recorder } {
  const seen: Recorder = { presented: [], notices: [], diagnostics: [] };
  const l = Object.assign(new Login({ resource, clientId: CLIENT, stateDir, harness: "pi", loginAction: "run /grayboard login",
    present: url => { seen.presented.push(url); }, notify: m => { seen.notices.push(m); }, diagnostic: r => { seen.diagnostics.push(r); }, ...overrides }), { seen });
  logins.push(l);
  return l;
}
// A store holding a real grant, its access token already expired locally so
// the next token() refreshes.
async function seed(options: { scopes?: string[]; access?: string; expiresIn?: number; clientId?: string; refresh?: string } = {}) {
  const issued = await issueOAuth(app.repo, resource, "alice@example.com", options.scopes ?? ["grayboard:tools", "grayboard:delivery"], Date.now(), CLIENT);
  const store: GrantStore = { version: 1, resource, clientId: options.clientId ?? CLIENT, epoch: "seeded", issuer, scope: (options.scopes ?? ["grayboard:delivery", "grayboard:tools"]).join(" "),
    access: options.access ?? issued.token, accessExpiresAt: Date.now() + (options.expiresIn ?? -1_000), refresh: options.refresh ?? issued.refreshToken };
  await writeJsonAtomic(login({ clientId: store.clientId }).path, store);
  return { ...issued, store };
}
const audits = (action: string) => accessAudits(app.db, action).length;
const grants = () => app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM oauth_grants WHERE json_extract(data, '$.clientId') = ?").get(CLIENT)!.n;
const liveGrants = () => app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM oauth_grants WHERE json_extract(data, '$.clientId') = ? AND revoked_at IS NULL").get(CLIENT)!.n;
// The client's fetch, with the requests `answer` picks answered here: a
// Response to return or an Error to throw; undefined sends the request.
type Answer = Response | Error | undefined;
async function withFetch<T>(answer: (url: string, form: URLSearchParams | undefined) => Answer | Promise<Answer>, run: () => Promise<T>): Promise<T> {
  const fetch0 = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const outcome = await answer(input instanceof Request ? input.url : String(input), init?.body instanceof URLSearchParams ? init.body : undefined);
    if (outcome instanceof Error) throw outcome;
    return outcome ?? fetch0(input, init);
  }) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = fetch0; }
}
const refreshForm = (form: URLSearchParams | undefined) => form?.get("grant_type") === "refresh_token";
const revokeForm = (form: URLSearchParams | undefined) => !!form && form.get("token_type_hint") === "refresh_token" && !form.has("grant_type");
const down = () => new Response("down", { status: 503, headers: { "Content-Type": "text/plain" } });

type Line = { started?: number; ok?: unknown; error?: string; message?: string; reason?: string; present?: string; notify?: string; diagnostic?: { code?: string }; done?: true };
// A login-client process; `next` waits for its next line matching `match`.
function spawn(command: "token" | "login" | "token-loop", arg?: string, clientId = CLIENT) {
  const child = Bun.spawn([process.execPath, FIXTURE, command, ...(arg ? [arg] : [])], { env: { ...process.env, GB_LOGIN_CONFIG: JSON.stringify({ resource, clientId, stateDir }) }, stdout: "pipe", stderr: "inherit" });
  children.push(child);
  const lines: Line[] = [];
  const read = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk);
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) { lines.push(JSON.parse(buffer.slice(0, at))); buffer = buffer.slice(at + 1); }
    }
  })();
  return {
    child, lines,
    async next(match: (line: Line) => boolean, timeoutMs = 60_000): Promise<Line> {
      await until(() => lines.some(match), timeoutMs, "login-client line");
      return lines.find(match)!;
    },
    async finished(): Promise<Line[]> { await child.exited; await read; return lines; },
  };
}
const outcomes = (lines: Line[]) => lines.filter(l => "ok" in l || "error" in l);

const browse = (authorizeUrl: string, decision: "approve" | "deny" = "approve") => browseConsent(issuer, authorizeUrl, "pi", decision);

// ---- login ----

test("login round trip: PKCE through the real consent page, a 0600 store, and a token for the server", async () => {
  const l = login({ present: async url => { await browse(url); } });
  await l.login();
  const s = (await l.read())!;
  expect(s).toMatchObject({ version: 1, resource, clientId: CLIENT, issuer, scope: "grayboard:delivery grayboard:tools" });
  expect(s.loginRequired).toBeUndefined();
  expect((await Bun.file(l.path).stat()).mode & 0o777).toBe(0o600);
  expect(grants()).toBe(1);
  const wire = new NativeWire({ url: resource, client: { name: CLIENT, version: RELEASE } }, { token: () => l.token() }, new AbortController().signal);
  await wire.connect();
  expect((await wire.callTool("whoami", {}, undefined, undefined)).isError).toBeFalsy();
  await wire.close();
  expect(refreshes).toBe(0);
});

test("a denied consent fails the login and writes nothing", async () => {
  const l = login({ present: async url => { expect(await browse(url, "deny")).toContain("did not complete"); } });
  await expect(l.login()).rejects.toThrow("sign-in was denied");
  expect(await l.read()).toBeUndefined();
  expect(grants()).toBe(0);
});

test("the browser's answer ends the flow while present() is still pending; a present() that rejects first ends it (#497)", async () => {
  // A prompt the user never answers, with the link opened from elsewhere.
  const l = login({ present: url => { void browse(url); return new Promise<void>(() => {}); } });
  await l.login();
  expect(await l.token()).toBe((await l.read())!.access!);
  // A declined prompt, with no browser.
  const declined = login({ present: async () => { throw new LoginFailed("sign-in declined"); } });
  await expect(declined.login()).rejects.toThrow("sign-in declined");
});

test("two concurrent login() calls in two processes create one grant; the waiter shows the holder's link (#581)", async () => {
  const a = spawn("login"), b = spawn("login");
  // The waiter is the one that found the lock held.
  const waiter = await Promise.race([a.next(l => !!l.notify).then(() => a), b.next(l => !!l.notify).then(() => b)]);
  const holder = waiter === a ? b : a;
  expect((await waiter.next(l => !!l.notify)).notify).toBe("sign-in in progress in another pi session");
  const url = (await holder.next(l => !!l.present)).present!;
  expect((await waiter.next(l => !!l.present)).present).toBe(url);
  const shared = `${login().path}.login.url`;
  expect((await Bun.file(shared).stat()).mode & 0o777).toBe(0o600);
  // Opened from the waiter's line: the holder's callback completes it.
  await browse(url);
  const [ra, rb] = [outcomes(await a.finished()), outcomes(await b.finished())];
  expect(ra).toHaveLength(1); expect(rb).toHaveLength(1);
  expect(ra[0]!.ok).toBeString();
  expect(rb[0]!.ok).toBe(ra[0]!.ok!);
  expect([...a.lines, ...b.lines].filter(l => l.present).map(l => l.present)).toEqual([url, url]);
  expect(await Bun.file(shared).exists()).toBe(false);
  expect(grants()).toBe(1);
}, 30_000);

// ---- a waiter shows the holder's link (#581) ----

// An authorization URL on the resource's origin that no flow made.
const planted = (tag: string) => `${new URL(resource).origin}/oauth/authorize?state=${tag}`;
const plant = (l: Login, url: string) => writeJsonAtomic(`${l.path}.login.url`, { url, at: Date.now() });

test("in one process: a waiter presents the holder's link, and the link is gone once the flow ends", async () => {
  let link: string | undefined;
  const holder = login({ present: url => { link = url; return new Promise<void>(() => {}); } });
  const waiter = login();
  const held = holder.login();
  await until(() => !!link, 10_000, "holder's link");
  const waited = waiter.login();
  await until(() => waiter.seen.presented.length === 1, 10_000, "waiter's present");
  expect(waiter.seen.presented).toEqual([link!]);
  expect(waiter.seen.notices).toEqual(["sign-in in progress in another pi session"]);
  await browse(waiter.seen.presented[0]!);
  await held; await waited;
  expect(await Bun.file(`${holder.path}.login.url`).exists()).toBe(false);
  expect(waiter.seen.presented).toEqual([link!]);
  expect(grants()).toBe(1);
});

test("the link file is gone once the browser answers, before the code exchange (#592)", async () => {
  const l = login({ present: async url => { await browse(url); } });
  let linked: boolean | undefined;
  await withFetch(async (_url, form) => {
    if (form?.get("grant_type") === "authorization_code") linked = await Bun.file(`${l.path}.login.url`).exists();
    return undefined;
  }, () => l.login());
  expect(linked).toBe(false);
  expect(grants()).toBe(1);
});

test("present's answered signal aborts once the browser answers, before the code exchange (#506)", async () => {
  let answered: AbortSignal | undefined;
  const l = login({ present: async (url, signal) => { answered = signal; expect(signal?.aborted).toBe(false); await browse(url); } });
  let atExchange: boolean | undefined;
  await withFetch(async (_url, form) => {
    if (form?.get("grant_type") === "authorization_code") atExchange = answered?.aborted;
    return undefined;
  }, () => l.login());
  expect(atExchange).toBe(true);
  expect(grants()).toBe(1);
});

test("a leftover link from a crashed holder is removed by the next holder before its discovery, so a waiter polling then never presents it", async () => {
  let link: string | undefined;
  const holder = login({ present: url => { link = url; return new Promise<void>(() => {}); } });
  await plant(holder, planted("leftover"));
  // The holder's discovery waits until released: it holds the lock with no URL of its own yet.
  const { promise: discovered, resolve: discover } = Promise.withResolvers<void>();
  await withFetch(async url => { if (url.includes("/.well-known/oauth-protected-resource")) await discovered; return undefined; }, async () => {
    const held = holder.login();
    await until(async () => !(await Bun.file(`${holder.path}.login.url`).exists()), 10_000, "the leftover removed under the lock");
    const waiter = login();
    const waited = waiter.login();
    await until(() => waiter.seen.notices.length === 1, 10_000, "waiter notice");
    discover();
    await until(() => waiter.seen.presented.length === 1, 10_000, "waiter's present");
    expect(waiter.seen.presented).toEqual([link!]);
    await browse(link!);
    await held; await waited;
    expect(waiter.seen.presented).toEqual([link!]);
  });
});

test("a link file that isn't JSON is said once as such, never quoted, and a later valid link is still presented", async () => {
  const waiter = login();
  await Bun.write(`${waiter.path}.login.url`, "{not json state=secret");
  const held = tryAcquire(`${waiter.path}.login.lock`)!;
  const waited = waiter.login();
  await until(() => waiter.seen.diagnostics.some(d => d.code === "refused"), 10_000, "the refusal");
  const refusals = waiter.seen.diagnostics.filter(d => d.code === "refused");
  expect(refusals).toHaveLength(1);
  expect(refusals[0]!.message).toContain("the link file isn't JSON");
  expect(refusals[0]!.message).not.toContain("secret");
  await plant(waiter, planted("valid"));
  await until(() => waiter.seen.presented.length === 1, 10_000, "the valid link presented");
  expect(waiter.seen.presented).toEqual([planted("valid")]);
  expect(waiter.seen.diagnostics.filter(d => d.code === "refused")).toHaveLength(1);
  held.release();
  await expect(waited).rejects.toBeInstanceOf(LoginFailed);
});

test("threat boundary: a same-user writer of the 0700 store dir can show a same-origin link to a waiter while a holder is in discovery", async () => {
  const waiter = login();
  await plant(waiter, planted("same-user"));
  const held = tryAcquire(`${waiter.path}.login.lock`)!;
  const waited = waiter.login();
  await until(() => waiter.seen.presented.length === 1, 10_000, "waiter's present");
  expect(waiter.seen.presented).toEqual([planted("same-user")]);
  held.release();
  await expect(waited).rejects.toBeInstanceOf(LoginFailed);
});

test("a link of another origin, with credentials or over 2048 is never presented; each flow says the first refusal once, without the link", async () => {
  const cases = [
    { url: "https://elsewhere.example/oauth/authorize?state=x", check: "not on this server's origin" },
    { url: `${new URL(resource).protocol}//user:pw@${new URL(resource).host}/oauth/authorize?state=x`, check: "carries credentials" },
    { url: `${planted("long")}${"x".repeat(2048)}`, check: "longer than 2048" },
  ];
  for (const { url, check } of cases) {
    let polls = 0;
    const waiter = login({ polled: () => { polls++; } });
    await plant(waiter, url);
    const held = tryAcquire(`${waiter.path}.login.lock`)!;
    const waited = waiter.login();
    await until(() => waiter.seen.diagnostics.length === 1, 10_000, "refusal said");
    // A second refusal in the same flow isn't said again: two more polls
    // finish after the plant, so at least one read it.
    await plant(waiter, `${url}&again=1`);
    const planted = polls;
    await until(() => polls >= planted + 2, 10_000, "a poll of the second link");
    held.release();
    await expect(waited).rejects.toBeInstanceOf(LoginFailed);
    expect(waiter.seen.presented).toEqual([]);
    expect(waiter.seen.diagnostics).toHaveLength(1);
    const said = waiter.seen.diagnostics[0]!;
    expect(said).toMatchObject({ state: "degraded", operation: "login_link", code: "refused" });
    expect(said.message).toContain(check);
    expect(said.message).toContain(new URL(resource).origin);
    expect(said.message).not.toContain("state=x");
    expect(said.message).not.toContain("user:pw");
  }
});

test("a waiter whose present rejects ends with that error, not at the lock deadline", async () => {
  const waiter = login({ present: async () => { throw new LoginFailed("sign-in declined"); } });
  await plant(waiter, planted("declined"));
  const held = tryAcquire(`${waiter.path}.login.lock`)!;
  try {
    const at = Date.now();
    await expect(waiter.login()).rejects.toThrow("sign-in declined");
    expect(Date.now() - at).toBeLessThan(5_000);
  } finally { held.release(); }
});

test("a waiter whose present resolves keeps waiting; once it holds the lock, its own flow presents its own link", async () => {
  const waiter = login();
  await plant(waiter, planted("first"));
  const held = tryAcquire(`${waiter.path}.login.lock`)!;
  const waited = waiter.login();
  await until(() => waiter.seen.presented.length === 1, 10_000, "waiter's present");
  held.release();
  await expect(waited).rejects.toThrow("sign-in in another pi session ended without signing in");
  expect(await Bun.file(`${waiter.path}.login.url`).exists()).toBe(false);
  const own = waiter.login();
  await until(() => waiter.seen.presented.length === 2, 10_000, "own link");
  const link = waiter.seen.presented[1]!;
  expect(link).not.toBe(planted("first"));
  expect(new URL(link).searchParams.get("code_challenge_method")).toBe("S256");
  await browse(link);
  await own;
  expect(grants()).toBe(1);
});

test("a server without the harness's built-in client is ServerOutdated, before any browser", async () => {
  const l = login({ clientId: "grayboard-future" });
  const error = await l.login().then(() => undefined, e => e);
  expect(error).toBeInstanceOf(ServerOutdated);
  expect((error as Error).message).toBe("this grayboard server predates the pi adapter; update the server");
  expect(l.seen.presented).toEqual([]);
});

test("a sign-in waiter succeeds whenever the store is live once it holds the lock, and fails only without a live grant", async () => {
  const { store } = await seed({ expiresIn: 3_600_000 });
  const l = login();
  // Another session's sign-in holds the lock; the store already held this
  // grant when the waiter first read it, so the epoch never changes.
  let held = tryAcquire(`${l.path}.login.lock`)!;
  const shared = l.login();
  await until(() => l.seen.notices.length === 1, 10_000, "waiter notice");
  held.release();
  expect(await shared).toBe("signed in");
  expect((await l.read())!.epoch).toBe(store.epoch);
  await writeJsonAtomic(l.path, { version: 1, resource, clientId: CLIENT, epoch: store.epoch, loginRequired: { reason: "logged_out" } } satisfies GrantStore);
  held = tryAcquire(`${l.path}.login.lock`)!;
  const failed = l.login();
  await until(() => l.seen.notices.length === 2, 10_000, "second waiter notice");
  held.release();
  await expect(failed).rejects.toBeInstanceOf(LoginFailed);
  expect(l.seen.presented).toEqual([]);
  expect(grants()).toBe(1);
});

test("an automatic sign-in that finds a live grant under the lock runs no flow; an explicit login still does", async () => {
  // The grant landed before this process read the store, as when two processes
  // signed out together and the other finished first: the epoch never changes
  // between this call's read and its lock, so only ifSignedOut can tell.
  const { store } = await seed({ expiresIn: 3_600_000 });
  let flows = 0;
  const l = login({ present: async url => { flows++; await browse(url); } });
  expect(await l.login(undefined, true)).toBe("current");
  expect(flows).toBe(0);
  expect((await l.read())!.epoch).toBe(store.epoch);
  expect(grants()).toBe(1);
  expect(await l.login()).toBe("signed in");
  expect(flows).toBe(1);
  expect(grants()).toBe(2);
});

test("the resource and the discovered issuer must be canonical HTTPS or loopback HTTP, without credentials, query or fragment", async () => {
  for (const bad of ["http://grayboard.example.com/mcp", "https://user:pw@grayboard.example.com/mcp", "https://grayboard.example.com/mcp?x=1", "https://grayboard.example.com/mcp#f"])
    expect(() => login({ resource: bad })).toThrow("Grayboard resource must be canonical HTTPS (or HTTP loopback)");
  expect(login({ resource: "https://grayboard.example.com/mcp" }).resource).toBe("https://grayboard.example.com/mcp");
  const l = login();
  const discovered = withFetch(url => url.includes("/.well-known/oauth-protected-resource") ? Response.json({ resource, authorization_servers: [issuer.replace("http://", "http://user@")] }) : undefined, () => l.login());
  await expect(discovered).rejects.toThrow("OAuth issuer must be canonical HTTPS (or HTTP loopback)");
  expect(l.seen.presented).toEqual([]);
});

// ---- refresh ----

test("two processes refreshing one expired store make exactly one refresh request and both end on the new token", async () => {
  const { store } = await seed();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  onRefresh = async (_req, _body, res, send) => { arrived(); await held; await relay(await send(), res); };
  const a = spawn("token");
  await reached;
  const b = spawn("token");
  await b.next(l => !!l.started);
  release();
  const [ra, rb] = [outcomes(await a.finished()), outcomes(await b.finished())];
  expect(refreshes).toBe(1);
  expect(ra[0]!.ok).toBeString();
  expect(ra[0]!.ok).not.toBe(store.access);
  expect(rb[0]!.ok).toBe(ra[0]!.ok!);
  const s = (await login().read())!;
  expect(s.access).toBe(ra[0]!.ok as string);
  expect(s.pending).toBeUndefined();
  expect(audits("oauth.refreshed")).toBe(1);
}, 30_000);

test("a refresh holder stopped after writing pending for 40 s: two other processes make zero refresh requests, nobody replays", async () => {
  await seed();
  let socket!: ServerResponse;
  let arrived!: () => void;
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  // The holder's request is held at the proxy and never answered.
  onRefresh = async (_req, _body, res) => { socket = res; arrived(); };
  const holder = spawn("token");
  await reached;
  expect((await login().read())!.pending).toBeNumber();
  holder.child.kill("SIGSTOP");
  const stoppedAt = performance.now();
  const others = [spawn("token-loop", "40000"), spawn("token-loop", "40000")];
  const results = await Promise.all(others.map(async o => outcomes(await o.finished())));
  expect(performance.now() - stoppedAt).toBeGreaterThanOrEqual(40_000);
  expect(refreshes).toBe(1);
  for (const r of results) {
    expect(r.length).toBeGreaterThanOrEqual(1);
    for (const line of r) expect(line).toMatchObject({ error: "RefreshInProgress", message: "token refresh in progress in another pi process" });
  }
  // Resumed, its request timeout has passed: the outcome is unknown, so it
  // revokes the token instead of sending it again.
  holder.child.kill("SIGCONT");
  const done = outcomes(await holder.finished());
  socket.destroy();
  expect(done).toEqual([{ error: "AccessExpired", message: "Signed out of grayboard in pi; run /grayboard login", reason: "refresh_outcome_unknown" }]);
  expect(holder.lines.find(l => l.diagnostic)?.diagnostic?.code).toBe("refresh_outcome_unknown");
  expect(refreshes).toBe(1);
  expect(audits("oauth.refresh_replay_revoked")).toBe(0);
  expect(audits("oauth.revoked")).toBe(1);
  expect(liveGrants()).toBe(0);
}, 120_000);

test("a dropped refresh response: login required, one oauth.revoked, no replay, and the next token() is AccessExpired", async () => {
  const { store } = await seed();
  // Forwarded, so the server spends the token; the response is lost.
  onRefresh = async (_req, _body, res, send) => { const upstream = await send(); await upstream.arrayBuffer(); res.destroy(); };
  const l = login();
  const error = await l.token().then(() => undefined, e => e);
  expect(error).toBeInstanceOf(AccessExpired);
  expect((error as AccessExpired).reason).toBe("refresh_outcome_unknown");
  expect(l.seen.diagnostics).toEqual([expect.objectContaining({ operation: "refresh", code: "refresh_outcome_unknown" })]);
  expect(l.seen.diagnostics[0]!.message).toMatch(/^Token refresh outcome unknown \([^)]+\); grant revoked; run \/grayboard login$/);
  const s = (await l.read())!;
  expect(s.loginRequired).toEqual({ reason: "refresh_outcome_unknown" });
  expect(s.revoke).toBeUndefined();
  expect(s.refresh).toBeUndefined();
  expect(audits("oauth.refreshed")).toBe(1);
  expect(audits("oauth.revoked")).toBe(1);
  expect(audits("oauth.refresh_replay_revoked")).toBe(0);
  expect(liveGrants()).toBe(0);
  await expect(login().token()).rejects.toBeInstanceOf(AccessExpired);
  expect(refreshes).toBe(1);
  expect(s.epoch).toBe(store.epoch);
});

test("invalid_grant requires a login, with no retry", async () => {
  await seed({ refresh: "not-a-live-refresh-token-but-well-formed-0123456789abcdef" });
  const l = login();
  const error = await l.token().then(() => undefined, e => e);
  expect(error).toBeInstanceOf(AccessExpired);
  expect((error as AccessExpired).reason).toBe("login_required");
  expect((await l.read())!.loginRequired).toEqual({ reason: "invalid_grant" });
  await expect(l.token()).rejects.toBeInstanceOf(AccessExpired);
  expect(refreshes).toBe(1);
});

// The old token would serve only after the 15 s lock wait, past this test's
// 10 s bound (and the SDK's 10 s request timer).
test("while another process refreshes, a token that is still valid serves at once", async () => {
  const { store } = await seed({ expiresIn: 30_000 }); // inside the refresh margin, not expired
  const l = login();
  const held = tryAcquire(`${l.path}.refresh.lock`)!;
  try { expect(await l.token()).toBe(store.access!); } finally { held.release(); }
  expect(refreshes).toBe(0);
  expect(await l.read()).toEqual(store);
}, 10_000);

// #1379: the credential port reports each change of the access token token() serves, so the run loop can replace
// its listen before the old token's expiry closes it: its own refresh, another process's, never the first token or
// an unchanged one, and not after dispose.
test("rotated hears this process's refresh and another process's, not the first or an unchanged token, and not once disposed", async () => {
  const { store } = await seed({ expiresIn: 3_600_000 });
  const l = login();
  const port = l.credential();
  const e = await port.capture("R");
  let heard = 0;
  const watching = port.rotated!(e, () => { heard++; });
  expect(await port.token(e)).toBe(store.access!);
  expect(await port.token(e)).toBe(store.access!);
  expect(heard).toBe(0);
  // Inside the refresh margin: this process refreshes.
  await writeJsonAtomic(l.path, { ...(await l.read())!, accessExpiresAt: Date.now() + 30_000 });
  const own = await port.token(e);
  expect(own).not.toBe(store.access!);
  expect(refreshes).toBe(1);
  expect(heard).toBe(1);
  expect(await port.token(e)).toBe(own);
  expect(heard).toBe(1);
  // Another process's refresh: the store already holds a new token.
  const other = await issueOAuth(app.repo, resource, "alice@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), CLIENT);
  await writeJsonAtomic(l.path, { ...(await l.read())!, access: other.token, accessExpiresAt: Date.now() + 3_600_000 });
  expect(await port.token(e)).toBe(other.token);
  expect(refreshes).toBe(1);
  expect(heard).toBe(2);
  watching.dispose();
  await writeJsonAtomic(l.path, { ...(await l.read())!, access: store.access!, accessExpiresAt: Date.now() + 3_600_000 });
  expect(await port.token(e)).toBe(store.access!);
  expect(heard).toBe(2);
}, 30_000);

test("a TLS failure once the refresh request may have gone out is an unknown outcome; a refused connection spends nothing", async () => {
  const { store } = await seed();
  const l = login();
  const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  await expect(withFetch((_url, form) => refreshForm(form) ? refused : undefined, () => l.token())).rejects.toBeInstanceOf(ServerUnreachable);
  expect(await l.read()).toEqual(store);
  const tls = new TypeError("fetch failed", { cause: Object.assign(new Error("tlsv1 alert internal error"), { code: "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR" }) });
  const error = await withFetch((_url, form) => refreshForm(form) ? tls : undefined, () => l.token()).then(() => undefined, e => e);
  expect(error).toBeInstanceOf(AccessExpired);
  expect((error as AccessExpired).reason).toBe("refresh_outcome_unknown");
  expect(l.seen.diagnostics).toEqual([{ state: "paused", message: "Token refresh outcome unknown (ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR); grant revoked; run /grayboard login", operation: "refresh", code: "refresh_outcome_unknown" }]);
  expect((await l.read())!).toMatchObject({ loginRequired: { reason: "refresh_outcome_unknown" } });
  expect(liveGrants()).toBe(0);
  expect(refreshes).toBe(0);
});

test("a successful refresh sends the revokes still queued; one the server doesn't confirm stays queued and is recorded", async () => {
  const other = await issueOAuth(app.repo, resource, "alice@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), CLIENT);
  const { store } = await seed();
  const l = login();
  await writeJsonAtomic(l.path, { ...store, revoke: [other.refreshToken] } satisfies GrantStore);
  const first = await withFetch((_url, form) => revokeForm(form) ? down() : undefined, () => l.token());
  expect(first).not.toBe(store.access);
  expect((await l.read())!.revoke).toEqual([other.refreshToken]);
  expect(l.seen.diagnostics).toEqual([{ state: "degraded", message: "Revoking a replaced grant failed and stays queued for the next login, refresh or logout (HTTP 503 text/plain)", operation: "refresh", code: "revoke_queued" }]);
  expect(liveGrants()).toBe(2);
  await writeJsonAtomic(l.path, { ...(await l.read())!, accessExpiresAt: Date.now() - 1_000 });
  const second = await l.token();
  expect(second).not.toBe(first);
  expect((await l.read())!.revoke).toBeUndefined();
  expect(l.seen.diagnostics).toHaveLength(1);
  expect(refreshes).toBe(2);
  expect(audits("oauth.revoked")).toBe(1);
  expect(liveGrants()).toBe(1);
});

test("a token endpoint that doesn't know the client is ServerOutdated and spends nothing", async () => {
  const { store } = await seed({ clientId: "grayboard-future" });
  const l = login({ clientId: "grayboard-future" });
  await expect(l.token()).rejects.toBeInstanceOf(ServerOutdated);
  expect(await l.read()).toEqual(store);
  expect(refreshes).toBe(1);
});

test("403 insufficient_scope needs a new login, never a refresh", async () => {
  await seed({ scopes: ["grayboard:delivery"], expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  const wire = new NativeWire({ url: resource, client: { name: CLIENT, version: RELEASE } },
    { token: () => credential.token(e), onUnauthorized: async () => credential.unauthorized(e, "") }, new AbortController().signal);
  const error = await wire.connect().then(() => wire.callTool("whoami", {}, undefined, undefined)).then(() => undefined, err => err);
  await wire.close();
  expect(error).toBeInstanceOf(InsufficientScope);
  expect(refreshes).toBe(0);
});

test("a 401 runs one forced refresh, then the retried request succeeds", async () => {
  await seed({ access: "unknown-access-token-0123456789abcdefghijklmnopqr", expiresIn: 3_600_000 });
  const l = login();
  let current = "";
  const wire = new NativeWire({ url: resource, client: { name: CLIENT, version: RELEASE } },
    { token: async () => (current = await l.token()), onUnauthorized: async () => l.unauthorized(current) }, new AbortController().signal);
  await wire.connect();
  expect((await wire.callTool("whoami", {}, undefined, undefined)).isError).toBeFalsy();
  await wire.close();
  expect(refreshes).toBe(1);
  expect(current).toBe((await l.read())!.access!);
});

// #1379 audit L4: a 401's forced refresh is a token change too. The port's token() served the rejected token first, so
// the retry's token() serves the new one and fires `rotated` once.
test("a 401's forced refresh fires rotated once, when the retried request is served the new token", async () => {
  await seed({ access: "unknown-access-token-0123456789abcdefghijklmnopqr", expiresIn: 3_600_000 });
  const l = login();
  const port = l.credential();
  const e = await port.capture("raw-root");
  let heard = 0, current = "";
  const watching = port.rotated!(e, () => { heard++; });
  const wire = new NativeWire({ url: resource, client: { name: CLIENT, version: RELEASE } },
    { token: async () => (current = await port.token(e)), onUnauthorized: async () => port.unauthorized(e, current) }, new AbortController().signal);
  try {
    await wire.connect();
    expect((await wire.callTool("whoami", {}, undefined, undefined)).isError).toBeFalsy();
  } finally { await wire.close(); watching.dispose(); }
  expect(refreshes).toBe(1);
  expect(current).toBe((await l.read())!.access!);
  expect(current).not.toBe("unknown-access-token-0123456789abcdefghijklmnopqr");
  expect(heard).toBe(1);
});

// ---- the credential port and logout ----

test("credential port: capture, check, token; logout revokes the grant, drifts every watcher and signs out", async () => {
  await seed({ expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  expect(e).toMatchObject({ version: 2, sessionID: "raw-root", configuration: { type: "remote", url: resource, issuer, clientID: CLIENT, scope: "grayboard:delivery grayboard:tools" } });
  await credential.check(e);
  expect(await credential.token(e)).toBe((await l.read())!.access!);
  let drifts = 0;
  const watch = await credential.watch(e, () => { drifts++; });
  try {
    await login().logout();
    await until(() => drifts > 0, 10_000, "drift after logout");
  } finally { await watch.dispose(); }
  const s = (await l.read())!;
  expect(s).toMatchObject({ loginRequired: { reason: "logged_out" } });
  expect(s.epoch).not.toBe("seeded");
  expect(s.revoke).toBeUndefined();
  await expect(credential.check(e)).rejects.toBeInstanceOf(Refusal);
  await expect(credential.capture("raw-root")).rejects.toBeInstanceOf(AccessExpired);
  expect(audits("oauth.revoked")).toBe(1);
  expect(liveGrants()).toBe(0);
  expect(refreshes).toBe(0);
});

// #1753: another process's sign-in change that lands between the port's store reads is the binding refusal every
// root drifts on, never a sign-out of this enrollment (a pause with the wrong message) or the new sign-in's token.
// `between` runs once, after the port's first read (its check) and before any later one.
function interleave(l: Login, between: () => Promise<void>) {
  const read = l.read.bind(l);
  let first = true;
  l.read = async () => {
    const s = await read();
    if (first) { first = false; await between(); }
    return s;
  };
}
const binding = (error: unknown) => {
  expect(error).toBeInstanceOf(Refusal);
  expect(error).not.toBeInstanceOf(AccessExpired);
  expect((error as Refusal).code).toBe("binding");
  // A cause would let the controller's accessExpiry unwrap the sign-out again.
  expect((error as Error).cause).toBeUndefined();
};

test("credential port: a logout between the check and the token read is the binding refusal, not a sign-out", async () => {
  await seed({ expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  interleave(l, () => login().logout());
  binding(await credential.token(e).then(() => undefined, error => error));
});

test("credential port: a new login between the check and the token read is the binding refusal, never the new sign-in's token", async () => {
  const { store } = await seed({ expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  const other = await issueOAuth(app.repo, resource, "alice@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), CLIENT);
  interleave(l, () => writeJsonAtomic(l.path, { ...store, epoch: "signed-in-again", access: other.token, refresh: other.refreshToken }));
  const outcome = await credential.token(e).then(token => token, error => error);
  expect(outcome).not.toBe(other.token);
  binding(outcome);
});

test("credential port: a logout between a 401's check and its refresh is the binding refusal", async () => {
  const { store } = await seed({ expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  interleave(l, () => login().logout());
  binding(await credential.unauthorized(e, store.access!).then(() => undefined, error => error));
});

test("credential port: with no sign-in change, token serves, and a refresh within the epoch serves the refreshed token", async () => {
  await seed({ expiresIn: 3_600_000 });
  const l = login();
  const credential = l.credential();
  const e = await credential.capture("raw-root");
  expect(await credential.token(e)).toBe((await l.read())!.access!);
  await writeJsonAtomic(l.path, { ...(await l.read())!, accessExpiresAt: Date.now() - 1_000 });
  const refreshed = await credential.token(e);
  expect(refreshes).toBe(1);
  expect(refreshed).toBe((await l.read())!.access!);
  await credential.check(e);
});

test("a revoke the server doesn't confirm stays queued and says why: on an unknown refresh outcome and on logout", async () => {
  await seed();
  const l = login();
  // Forwarded, so the server spends the token; the response is lost, and the
  // revoke that follows is refused.
  onRefresh = async (_req, _body, res, send) => { await (await send()).arrayBuffer(); res.destroy(); };
  const error = await withFetch((_url, form) => revokeForm(form) ? down() : undefined, () => l.token()).then(() => undefined, e => e);
  expect(error).toBeInstanceOf(AccessExpired);
  expect(l.seen.diagnostics).toEqual([expect.objectContaining({ state: "paused", operation: "refresh", code: "refresh_outcome_unknown" })]);
  expect(l.seen.diagnostics[0]!.message).toMatch(/^Token refresh outcome unknown \([^)]+\); grant queued \(HTTP 503 text\/plain\); run \/grayboard login$/);
  expect((await l.read())!.revoke).toHaveLength(1);
  expect(liveGrants()).toBe(1);
  await withFetch((_url, form) => revokeForm(form) ? down() : undefined, () => l.logout());
  expect(l.seen.diagnostics.at(-1)).toEqual({ state: "degraded", message: "Signed out; revoking the grant failed and stays queued for the next login (HTTP 503 text/plain)", operation: "logout", code: "revoke_queued" });
  expect((await l.read())!.revoke).toHaveLength(1);
  expect(liveGrants()).toBe(1);
  await l.logout();
  expect((await l.read())!.revoke).toBeUndefined();
  expect(l.seen.diagnostics).toHaveLength(2);
  expect(liveGrants()).toBe(0);
  expect(audits("oauth.refresh_replay_revoked")).toBe(0);
});
