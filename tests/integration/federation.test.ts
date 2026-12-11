// Workload federation (#1691 §6b, test 13): a CI platform's signed token is a service credential's proof in place of a
// secret, through the JWT-bearer grant (RFC 7523). Each refusal below is one the verifier or the store must make; an
// issuer's outage answers 503 uncharged; a revoked rule's tokens are refused at their next call.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/server/config.ts";
import { JWT_BEARER } from "../../src/server/federation.ts";
import { assertionCount } from "../../src/server/metrics.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";
import { RELEASE } from "../../src/shared/release.ts";
import { accessAudits } from "../support/audit.ts";
import { runCli } from "../support/cli.ts";
import { cleanEnv } from "../support/env.ts";
import { startFakeOidc, type FakeOidc } from "../support/fake_oidc.ts";
import { HostedSession } from "../support/hosted_session.ts";
import { TestServer } from "../support/server.ts";
import { holderOf } from "../support/hosted_rows.ts";
import { row } from "../support/repo_sql.ts";

const A = "alice@example.com", ROOT = "root@example.com", SVC = "ingest";
const SUB = "repo:o/r:ref:refs/heads/main";
const LIMIT = { burst: 10_000, perSec: 10_000 };

type Minted = { status: number; body: Record<string, any>; headers: Headers };
type Credential = { client_id: string; client_secret: string; secret_id: number };

let f: FakeOidc;
let srv: TestServer;
let audience: string;
let sessions: HostedSession[] = [];

async function open(overrides: Partial<Config> = {}) {
  await srv?.stop();
  srv = await TestServer.open({ admins: [ROOT], hostedRequestLimit: LIMIT, federation: { issuers: [f.issuer], maxAssertionSeconds: 600 }, ...overrides });
  audience = ((await (await fetch(`${srv.base}/.well-known/oauth-authorization-server`)).json()) as { issuer: string }).issuer;
}
beforeEach(async () => {
  // The fake's clientId is its assertions' default aud; each test sets aud to the AS's issuer explicitly.
  f = await startFakeOidc({ clientId: "unused", clientSecret: "s", user: { sub: SUB } });
  srv = undefined as unknown as TestServer;
  await open();
});
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.drop()));
  await srv.stop();
  f.stop();
});

const api = (t: string, method: string, path: string, body?: unknown) => srv.api(t, method, path, body);
// A JWT-bearer token request as a CI job sends it: no Authorization, the client_id and the assertion in the form.
async function exchange(clientId: string, assertion: string, extra: Record<string, string> = {}): Promise<Minted> {
  const r = await fetch(`${srv.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: JWT_BEARER, client_id: clientId, assertion, ...extra }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, any>, headers: r.headers };
}
const assertion = (claims: Record<string, unknown> = {}, shape: { alg?: string; foreignKey?: boolean } = {}) =>
  f.assertion({ claims: { aud: audience, ...claims }, ...shape });
async function setup(rule: { subject?: string; claims?: Record<string, string> } = {}): Promise<{ root: string; c: Credential; federation: number }> {
  const root = await srv.login(ROOT);
  await srv.login(A);
  expect((await api(root, "POST", "/api/admin/services", { name: SVC, owners: [A] })).status).toBe(201);
  const r = await api(root, "POST", `/api/services/${SVC}/credentials`, {});
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const c = r.body as Credential;
  const fed = await api(root, "POST", `/api/services/${SVC}/credentials/federations`, { client_id: c.client_id, issuer: f.issuer, subject: rule.subject ?? SUB, claims: rule.claims ?? {} });
  expect(fed.status, JSON.stringify(fed.body)).toBe(201);
  return { root, c, federation: (fed.body as { federation: number }).federation };
}
const session = async (token: string | (() => Promise<string>), identity = "w-1") => {
  const s = new HostedSession(`${srv.base}/mcp`, typeof token === "string" ? token : "", identity, { delivery: false, ...(typeof token === "string" ? {} : { token }) });
  sessions.push(s);
  await s.connect();
  return s;
};
const refusedReasons = async () => (await accessAudits(srv, "oauth.assertion_refused")).map(r => r.detail);
// grayboard_oauth_assertions_total's series this file drives. The server is in this process, and the counters are
// process-wide, so a test compares two reads.
const COUNTED = ["minted", "no_match", "replay", "issuer_unavailable", "throttled", "signature"] as const;
type AssertionCounts = Record<typeof COUNTED[number], number>;
const assertionCounts = (): AssertionCounts => Object.fromEntries(COUNTED.map(k => [k, assertionCount(k)])) as AssertionCounts;
const delta = (a: AssertionCounts, b: AssertionCounts): AssertionCounts => Object.fromEntries(COUNTED.map(k => [k, b[k] - a[k]])) as AssertionCounts;

describe("the JWT-bearer grant", () => {
  test("a matching assertion mints a run token, audited with the rule and the assertion's iss, sub and jti, never the assertion", async () => {
    const { c, federation } = await setup({ claims: { repository: "o/r" } });
    const a = await assertion({ repository: "o/r", jti: "jti-1" });
    const m = await exchange(c.client_id, a);
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body).toEqual({ access_token: expect.any(String), token_type: "Bearer", expires_in: expect.any(Number), scope: "grayboard:delivery grayboard:tools" });
    const issued = await accessAudits(srv, "oauth.token_issued");
    expect(issued.map(r => r.detail)).toEqual([{ client_id: c.client_id, federation_id: federation, iss: f.issuer, sub: SUB, jti: "jti-1", claims: { repository: "o/r" }, expires_at: expect.any(Number) }]);
    expect(JSON.stringify(issued)).not.toContain(a);
    expect(await session(m.body.access_token)).toBeDefined();
    const meta = await (await fetch(`${srv.base}/.well-known/oauth-authorization-server`)).json() as { grant_types_supported: string[] };
    expect(meta.grant_types_supported).toContain(JWT_BEARER);
  });

  test("each bad assertion is invalid_grant with its reason audited, and nothing is minted", async () => {
    const { c } = await setup({ claims: { repository: "o/r" } });
    const t = Math.floor(Date.now() / 1000);
    const cases: [string, Promise<string>][] = [
      ["no_match", assertion({ repository: "o/r", sub: "repo:o/r:ref:refs/heads/other" })],
      ["no_match", assertion({ repository: "o/other" })],
      ["issuer_not_configured", assertion({ repository: "o/r", iss: "https://elsewhere.example.com" })],
      ["claim_aud", assertion({ repository: "o/r", aud: `${srv.base}/mcp` })],
      ["claim_aud", assertion({ repository: "o/r", aud: "https://other.example.com" })],
      ["claim_aud", assertion({ repository: "o/r", aud: [audience, "https://other.example.com"] })],
      ["algorithm", assertion({ repository: "o/r" }, { alg: "none" })],
      ["algorithm", assertion({ repository: "o/r" }, { alg: "HS256" })],
      ["signature", assertion({ repository: "o/r" }, { foreignKey: true })],
      ["claim_jti", assertion({ repository: "o/r", jti: undefined })],
      ["claim_iat", assertion({ repository: "o/r", iat: undefined })],
      ["expired", assertion({ repository: "o/r", iat: t - 900, exp: t - 300 })],
      ["lifetime", assertion({ repository: "o/r", iat: t, exp: t + 601 })],
    ];
    for (const [reason, a] of cases) {
      const m = await exchange(c.client_id, await a);
      expect({ reason, status: m.status, body: m.body }).toEqual({ reason, status: 400, body: { error: "invalid_grant" } });
    }
    // One assertion_refused row per credential per streak: the first refusal's.
    expect(await refusedReasons()).toEqual([{ credential: c.client_id, iss: f.issuer, reason: "no_match" }]);
    expect(await accessAudits(srv, "oauth.token_issued")).toEqual([]);
  });

  test("each refusal's reason, one per fresh credential streak", async () => {
    // The streak keeps one row per credential, so each reason is checked on its own credential.
    const root = await srv.login(ROOT);
    await srv.login(A);
    expect((await api(root, "POST", "/api/admin/services", { name: SVC, owners: [A] })).status).toBe(201);
    const fresh = async () => {
      const c = (await api(root, "POST", `/api/services/${SVC}/credentials`, {})).body as Credential;
      expect((await api(root, "POST", `/api/services/${SVC}/credentials/federations`, { client_id: c.client_id, issuer: f.issuer, subject: SUB, claims: {} })).status).toBe(201);
      return c;
    };
    const t = Math.floor(Date.now() / 1000);
    const cases: [string, () => Promise<string>][] = [
      ["no_match", () => assertion({ sub: "other" })],
      ["issuer_not_configured", () => assertion({ iss: "https://elsewhere.example.com" })],
      ["claim_aud", () => assertion({ aud: `${srv.base}/mcp` })],
      ["claim_aud", () => assertion({ aud: "https://other.example.com" })],
      ["claim_aud", () => assertion({ aud: [audience, "https://other.example.com"] })],
      ["claim_jti", () => assertion({ jti: undefined })],
      ["claim_iat", () => assertion({ iat: undefined })],
      ["algorithm", () => assertion({}, { alg: "none" })],
      ["algorithm", () => assertion({}, { alg: "HS256" })],
      ["signature", () => assertion({}, { foreignKey: true })],
      ["expired", () => assertion({ iat: t - 900, exp: t - 300 })],
      ["lifetime", () => assertion({ iat: t, exp: t + 601 })],
    ];
    const want: Record<string, unknown>[] = [];
    for (const [reason, make] of cases) {
      const c = await fresh();
      expect((await exchange(c.client_id, await make())).status).toBe(400);
      want.push({ credential: c.client_id, iss: reason === "issuer_not_configured" ? null : f.issuer, reason });
    }
    expect(await refusedReasons()).toEqual(want);
  });

  test("an assertion expired inside the verifier's skew is refused by the mint and audited, its jti unspent", async () => {
    const { c } = await setup();
    const t = Math.floor(Date.now() / 1000);
    // jose accepts an exp up to 60 s past; the store's mint refuses any exp not in the future (#1724 item 1).
    expect(await exchange(c.client_id, await assertion({ iat: t - 90, exp: t - 30 }))).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await refusedReasons()).toEqual([{ credential: c.client_id, iss: f.issuer, reason: "expired" }]);
    expect(await row(srv, "SELECT count(*) AS n FROM oauth_assertion_jtis")).toEqual({ n: 0 });
    expect(await accessAudits(srv, "oauth.token_issued")).toEqual([]);
  });

  test("a held credential's hold is answered only after the assertion verifies: a bad one is invalid_grant, never slow_down", async () => {
    await open({ serviceTokens: { maxSeconds: 3600, mintsPerMinute: 1, unexpired: 1000 } });
    const { c } = await setup();
    const before = assertionCounts();
    expect((await exchange(c.client_id, await assertion())).status).toBe(200);
    expect(await exchange(c.client_id, await assertion())).toMatchObject({ status: 429, body: { error: "slow_down" } });
    // Held now (#1724 item 4): an unverified request neither learns that nor becomes the probe.
    expect(await exchange(c.client_id, await assertion({}, { foreignKey: true }))).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await exchange(c.client_id, await assertion())).toMatchObject({ status: 429, body: { error: "slow_down" } });
    // Both slow_downs are counted throttled (#1683 C): the first at the bucket, after its insert spent the jti; the second
    // at the hold. The foreign-key assertion is a refusal, never a throttle.
    expect(delta(before, assertionCounts())).toEqual({ minted: 1, no_match: 0, replay: 0, issuer_unavailable: 0, throttled: 2, signature: 1 });
  });

  test("a replayed jti is invalid_grant: the first mint spent it", async () => {
    const { c } = await setup();
    const a = await assertion();
    expect((await exchange(c.client_id, a)).status).toBe(200);
    expect(await exchange(c.client_id, a)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await refusedReasons()).toEqual([{ credential: c.client_id, iss: f.issuer, reason: "replay" }]);
    expect(await accessAudits(srv, "oauth.token_issued")).toHaveLength(1);
  });

  test("an assertion with a secret, or a secret's grant with an assertion, is refused", async () => {
    const { c } = await setup();
    const basic = `Basic ${btoa(`${c.client_id}:${c.client_secret}`)}`;
    const withSecret = await fetch(`${srv.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams({ grant_type: JWT_BEARER, assertion: await assertion() }) });
    expect(withSecret.status).toBe(401);
    const ccWithAssertion = await fetch(`${srv.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams({ grant_type: "client_credentials", assertion: await assertion() }) });
    expect(ccWithAssertion.status).toBe(400);
    expect(await accessAudits(srv, "oauth.token_issued")).toEqual([]);
  });

  test("bad assertions are charged to the address bucket; an issuer's outage answers 503 with Retry-After, uncharged", async () => {
    await open({ oauthLimit: { burst: 3, perSec: 0.001 } });
    const { c } = await setup();
    f.discovery({ jwks_uri: "http://127.0.0.1:1/keys" });
    const before = assertionCounts();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        const m = await exchange(c.client_id, await assertion());
        expect(m.status, JSON.stringify(m.body)).toBe(503);
        expect(m.body).toEqual({ error: "temporarily_unavailable" });
        expect(m.headers.get("retry-after")).toBe("30");
      }
      // The outage is logged by its cause's class, never the assertion, and once: the issuer keeps its keys failure for
      // its retry window and rethrows it without refetching (#1724 item 2).
      const lines = logged.mock.calls.map(c => String(c[0])).filter(l => l.includes("oauth.federation"));
      expect(lines).toEqual(Array(1).fill(`[grayboard] ${JSON.stringify({ operation: "oauth.federation", category: "failure", level: "error", class: "OidcKeysError" })}`));
    } finally { logged.mockRestore(); }
    expect(await refusedReasons()).toEqual([{ credential: c.client_id, iss: f.issuer, reason: "issuer_unavailable" }]);
    // One audit row, five counted (#1683 C).
    expect(delta(before, assertionCounts())).toEqual({ minted: 0, no_match: 0, replay: 0, issuer_unavailable: 5, throttled: 0, signature: 0 });
    // The bucket is whole: three bad assertions (refused before any fetch) spend it, and only then does the address wait.
    for (let i = 0; i < 3; i++) expect((await exchange(c.client_id, await assertion({ iss: "https://elsewhere.example.com" }))).status).toBe(400);
    expect(await exchange(c.client_id, await assertion())).toMatchObject({ status: 429, body: { error: "temporarily_unavailable" } });
  });
});

describe("rules", () => {
  test("revoking a rule refuses its tokens at their next call; a session on a secret's token is untouched", async () => {
    const { root, c, federation } = await setup();
    const fed = await session((await exchange(c.client_id, await assertion())).body.access_token);
    const secretToken = await (async () => {
      const r = await fetch(`${srv.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${c.client_id}:${c.client_secret}`)}` }, body: new URLSearchParams({ grant_type: "client_credentials" }) });
      return ((await r.json()) as { access_token: string }).access_token;
    })();
    const sec = await session(secretToken, "w-2");
    expect(await fed.call("whoami")).toMatchObject({ primary: `${SVC}/w-1` });
    const held = await holderOf(srv, `${SVC}/w-1`);
    expect(held).not.toBeNull();
    expect((await api(root, "POST", `/api/services/${SVC}/credentials/federations/revoke`, { federation })).status).toBe(200);
    // Sessions belong to the grant and stay: the federated one's row and its hold survive its token's revoke (#1724 item 7).
    expect(await row(srv, "SELECT session_id FROM hosted_sessions WHERE session_id = ?", held)).toEqual({ session_id: held });
    expect(await holderOf(srv, `${SVC}/w-1`)).toBe(held);
    expect((await accessAudits(srv, "service.credential_federation_revoked")).map(r => r.detail)).toEqual([{ client_id: c.client_id, federation_id: federation, as_admin: true }]);
    await expect(fed.call("whoami")).rejects.toThrow();
    expect(await sec.call("whoami")).toMatchObject({ primary: `${SVC}/w-2` });
    expect(await exchange(c.client_id, await assertion())).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect((await api(root, "POST", `/api/services/${SVC}/credentials/federations/revoke`, { federation })).status).toBe(404);
  });

  test("disabling the service refuses a federated token at its next call, and refuses the next assertion (#1683 C)", async () => {
    const { root, c } = await setup();
    const token = (await exchange(c.client_id, await assertion())).body.access_token as string;
    const fed = await session(token);
    expect(await fed.call("whoami")).toMatchObject({ primary: `${SVC}/w-1` });
    // A bare request on the token, outside any session, so the refusal shown is the token lookup's, not a dropped session's.
    const bare = async () => {
      const r = await fetch(`${srv.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, [RELEASE_HEADER]: RELEASE, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "federation-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) });
      await r.body?.cancel();
      return r.status;
    };
    expect(await bare()).toBe(200);
    expect(await api(root, "POST", "/api/admin/services/disable", { name: SVC })).toMatchObject({ status: 200 });
    expect(await bare()).toBe(401);
    await expect(fed.call("whoami")).rejects.toThrow();
    // A disabled service's credential is no client at all: refused before its assertion is read.
    expect(await exchange(c.client_id, await assertion())).toMatchObject({ status: 401, body: { error: "invalid_client" } });
  });

  test("grayboard_oauth_assertions_total counts every assertion, past the audit row's per-minute budget (#1683 C)", async () => {
    const { c } = await setup({ claims: { repository: "o/r" } });
    const before = assertionCounts();
    const ok = await assertion({ repository: "o/r", jti: "jti-m" });
    expect((await exchange(c.client_id, ok)).status).toBe(200);
    expect((await exchange(c.client_id, ok)).body).toEqual({ error: "invalid_grant" });
    for (const jti of ["n-1", "n-2", "n-3"]) expect((await exchange(c.client_id, await assertion({ repository: "x/y", jti }))).status).toBe(400);
    expect(delta(before, assertionCounts())).toEqual({ minted: 1, no_match: 3, replay: 1, issuer_unavailable: 0, throttled: 0, signature: 0 });
    // The audit rows stay budgeted: the replay began the streak, so the three no_match wrote none.
    expect((await refusedReasons()).map(r => (r as { reason: string }).reason)).toEqual(["replay"]);
  });

  test("a federation-only credential: its secret revoked, assertions still mint and the secret is refused; its last rule can't be revoked alone", async () => {
    const { root, c, federation } = await setup();
    expect((await api(root, "POST", `/api/services/${SVC}/credentials/revoke`, { secret: c.secret_id })).status).toBe(200);
    const m = await exchange(c.client_id, await assertion());
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(await (await session(m.body.access_token)).call("whoami")).toMatchObject({ primary: `${SVC}/w-1` });
    const cc = await fetch(`${srv.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${c.client_id}:${c.client_secret}`)}` }, body: new URLSearchParams({ grant_type: "client_credentials" }) });
    expect(cc.status).toBe(401);
    expect((await api(root, "POST", `/api/services/${SVC}/credentials/federations/revoke`, { federation })).status).toBe(409);
  });

  test("the route refuses an unconfigured issuer, a bad subject or claims, and a 17th live rule; a non-owner reads 404 even with a bad body", async () => {
    const { root, c } = await setup();
    const add = (body: Record<string, unknown>) => api(root, "POST", `/api/services/${SVC}/credentials/federations`, { client_id: c.client_id, issuer: f.issuer, subject: SUB, claims: {}, ...body });
    expect((await add({ issuer: "https://elsewhere.example.com" })).status).toBe(400);
    expect((await add({ subject: "" })).status).toBe(400);
    expect((await add({ claims: { sub: "x" } })).status).toBe(400);
    expect((await add({ claims: { repository: 1 } })).status).toBe(400);
    // `__proto__` from raw JSON is an own key, not the prototype: refused, never stored (#1724 item 5).
    expect((await add({ claims: JSON.parse('{"__proto__": "x"}') })).status).toBe(400);
    expect((await add({ client_id: "svc_nope" })).status).toBe(404);
    // A non-owner learns nothing from the body's refusals (they name the configured issuers): 404 either way.
    const bob = await srv.login("bob@example.com");
    for (const body of [{ client_id: c.client_id, issuer: f.issuer, subject: SUB, claims: {} }, { client_id: c.client_id, issuer: "https://elsewhere.example.com" }]) {
      expect(await api(bob, "POST", `/api/services/${SVC}/credentials/federations`, body)).toMatchObject({ status: 404, body: { message: `no service named "${SVC}"` } });
    }
    for (let i = 1; i < 16; i++) expect((await add({ subject: `${SUB}-${i}` })).status).toBe(201);
    expect((await add({ subject: `${SUB}-16` })).status).toBe(409);
    expect(await row(srv, "SELECT count(*) AS n FROM service_credential_federations WHERE revoked_at IS NULL")).toEqual({ n: 16 });
    expect((await accessAudits(srv, "service.credential_federation_added"))).toHaveLength(16);
  });

  test("the CLI's federate add parses --claim and prints the rule; federate revoke takes its id", async () => {
    const { c } = await setup();
    // The service's owner drives it (#1699).
    const owner = await srv.login(A);
    const dir = mkdtempSync(join(tmpdir(), "gb-federate-cli-"));
    try {
      const creds = join(dir, "owner.credentials");
      writeFileSync(creds, JSON.stringify({ session_token: owner, server: srv.base, user_email: A }), { mode: 0o600 });
      const cli = (...args: string[]) => runCli(args, { cwd: dir, env: cleanEnv({ GRAYBOARD_CREDENTIALS: creds }) });
      const federate = (...args: string[]) => cli("service", "credential", "federate", ...args);
      const before = await row(srv, "SELECT count(*) AS n FROM service_credential_federations");
      for (const bad of [["--claim", "workflow"], ["--claim", "workflow=a", "--claim", "workflow=b"], ["--claim", "__proto__=x"]]) {
        const r = await federate("add", SVC, c.client_id, "--issuer", f.issuer, "--subject", `${SUB}-cli`, ...bad);
        expect(r.code).not.toBe(0);
        expect(r.err).toContain("--claim");
      }
      expect(await row(srv, "SELECT count(*) AS n FROM service_credential_federations")).toEqual(before);

      const added = await federate("add", SVC, c.client_id, "--issuer", f.issuer, "--subject", `${SUB}-cli`, "--claim", "workflow=nightly=v2", "--claim", "ref=main");
      expect(added.code, added.err).toBe(0);
      const id = Number(/^federation: (\d+)$/m.exec(added.out)![1]);
      const stored = await row<{ subject: string; claims: string }>(srv, "SELECT subject, claims FROM service_credential_federations WHERE id = ?", id);
      expect({ subject: stored!.subject, claims: JSON.parse(stored!.claims) }).toEqual({ subject: `${SUB}-cli`, claims: { workflow: "nightly=v2", ref: "main" } });
      const m = await exchange(c.client_id, await assertion({ sub: `${SUB}-cli`, workflow: "nightly=v2", ref: "main" }));
      expect(m.status, JSON.stringify(m.body)).toBe(200);

      expect((await federate("revoke", SVC, "x1")).code).not.toBe(0);
      const revoked = await cli("--json", "service", "credential", "federate", "revoke", SVC, String(id));
      expect(revoked.code, revoked.err).toBe(0);
      expect(JSON.parse(revoked.out)).toEqual({ ok: true, client_id: c.client_id, federation: id });
      expect((await exchange(c.client_id, await assertion({ sub: `${SUB}-cli`, workflow: "nightly=v2", ref: "main" }))).status).toBe(400);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a server with no federation issuers refuses every rule", async () => {
    await open({ federation: { issuers: [], maxAssertionSeconds: 600 } });
    const root = await srv.login(ROOT);
    await srv.login(A);
    expect((await api(root, "POST", "/api/admin/services", { name: SVC, owners: [A] })).status).toBe(201);
    const c = (await api(root, "POST", `/api/services/${SVC}/credentials`, {})).body as Credential;
    const r = await api(root, "POST", `/api/services/${SVC}/credentials/federations`, { client_id: c.client_id, issuer: f.issuer, subject: SUB, claims: {} });
    expect(r.status).toBe(400);
  });
});
