// A service's owners manage its credentials (#1699): the /api/services routes as an owner, an org admin and a
// bootstrap admin; everyone else reads 404 as for a missing service; IDs of another service's credentials are not
// found under this one; a disabled service takes no new secret; the owner binding is held through the write
// (Postgres races at the hold); the list never carries a secret. The CLI's owner path runs in
// service_credentials.test.ts against the compiled server (acceptance 1).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessAudits } from "../support/audit.ts";
import { describePg } from "../support/pg.ts";
import { hashToken } from "../../src/server/auth.ts";
import { hostedPause } from "../support/hosted-pause.ts";
import { blockedOrSettled, holdCall, settle } from "../support/pg_race.ts";
import { pgServers } from "../support/pg_server.ts";
import { drained, row } from "../support/repo_sql.ts";
import { seed } from "../support/seed.ts";
import { TestServer } from "../support/server.ts";

const A = "alice@example.com", B = "bob@example.com", C = "carol@example.com", ROOT = "root@example.com";
const SVC = "ingest", OTHER = "deploy", ISSUER = "https://issuer.example.com";
const LIMIT = { burst: 10_000, perSec: 10_000 };

let srv: TestServer;
beforeEach(async () => { srv = await TestServer.open({ admins: [ROOT], hostedRequestLimit: LIMIT, federation: { issuers: [ISSUER], maxAssertionSeconds: 600 } }); });
afterEach(() => srv.stop());

type Api = (token: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const api: Api = (token, method, path, body) => srv.api(token, method, path, body);
const path = (service: string, rest = "") => `/api/services/${encodeURIComponent(service)}/credentials${rest}`;

// ingest owned by alice, deploy by bob; carol an org admin by binding who owns neither. Returns everyone's tokens.
async function world(s: TestServer = srv) {
  const root = await s.login(ROOT);
  const alice = await s.login(A), bob = await s.login(B), carol = await s.login(C);
  for (const [name, owner] of [[SVC, A], [OTHER, B]] as const) {
    expect((await s.api(root, "POST", "/api/admin/services", { name, owners: [owner] })).status).toBe(201);
  }
  expect((await s.api(root, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: C })).status).toBe(201);
  return { root, alice, bob, carol };
}

const binding = async (holder: string, role: string, scope: string | null) => (await row<{ id: number }>(srv,
  `SELECT b.id FROM role_bindings b JOIN principals h ON h.id = b.principal_id LEFT JOIN principals s ON s.id = b.scope_id
    WHERE h.name = ? AND b.role = ? AND ${scope === null ? "b.scope_id IS NULL" : "s.name = ?"}`, ...(scope === null ? [holder, role] : [holder, role, scope])))?.id;
const decisions = async (s: TestServer = srv) => (await accessAudits(s, "authz.decision")).filter(d => d.detail.verb === "service.manage");
const live = async (s: TestServer = srv) => (await row<{ n: number }>(s, "SELECT count(*) AS n FROM service_credentials"))!.n;

describe("who manages (acceptance 2, 10)", () => {
  test("an owner who is also an org admin writes as the owner: no as_admin, the owner binding's allow", async () => {
    const { root, alice } = await world();
    expect((await api(root, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: A })).status).toBe(201);
    const c = await api(alice, "POST", path(SVC), {});
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await drained(srv);
    expect((await accessAudits(srv, "service.credential_added")).at(-1)).toMatchObject({ actor: A, target: SVC, detail: { client_id: c.body.client_id } });
    expect((await accessAudits(srv, "service.credential_added")).at(-1)!.detail).not.toHaveProperty("as_admin");
    expect((await decisions()).at(-1)).toMatchObject({ actor: A, target: `service:${SVC}`,
      detail: { allow: true, rule: "role.service_owner", binding: await binding(A, "service_owner", SVC), role: "service_owner", scope: SVC } });
  });

  test("an org admin by binding who owns nothing, and a bootstrap admin with no binding, write as_admin", async () => {
    const { root, carol } = await world();
    for (const [token, who, rule] of [[carol, C, "role.org_admin"], [root, ROOT, "admin.env"]] as const) {
      const c = await api(token, "POST", path(SVC), {});
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      const rotated = await api(token, "POST", path(SVC), { rotate: c.body.client_id });
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(201);
      expect((await api(token, "POST", path(SVC, "/revoke"), { secret: c.body.secret_id })).status).toBe(200);
      const f = await api(token, "POST", path(SVC, "/federations"), { client_id: c.body.client_id, issuer: ISSUER, subject: "repo:x/y:ref:main", claims: {} });
      expect(f.status, JSON.stringify(f.body)).toBe(201);
      expect((await api(token, "POST", path(SVC, "/federations/revoke"), { federation: f.body.federation })).status).toBe(200);
      expect((await api(token, "POST", path(SVC, "/revoke"), { client_id: c.body.client_id })).status).toBe(200);
      expect((await api(token, "GET", path(SVC))).status).toBe(200);
      await drained(srv);
      const rows = [...await accessAudits(srv, "service.credential_added"), ...await accessAudits(srv, "service.credential_revoked"),
        ...await accessAudits(srv, "service.credential_federation_added"), ...await accessAudits(srv, "service.credential_federation_revoked")].filter(r => r.actor === who);
      expect(rows).toHaveLength(6);
      for (const r of rows) expect(r).toMatchObject({ target: SVC, detail: { as_admin: true } });
      // Six writes and the list (an admin's read is recorded), each an allow under the admin rule.
      const mine = (await decisions()).filter(d => d.actor === who);
      expect(mine.map(d => [d.detail.allow, d.detail.rule])).toEqual(Array(7).fill([true, rule]));
    }
  });
});

describe("everyone else reads 404 (acceptance 3)", () => {
  test("a non-owner, a missing service and an invalid name get the same 404 on every route, with a deny row, whatever the body", async () => {
    const { alice, bob } = await world();
    const c = await api(alice, "POST", path(SVC), {});
    const before = await live();
    const routes: [string, string, unknown][] = [
      ["GET", "", undefined],
      ["POST", "", { token_seconds: "soon", source: 7 }],
      ["POST", "/revoke", { client_id: c.body.client_id, secret: 1 }],
      ["POST", "/federations", { client_id: c.body.client_id, issuer: "https://elsewhere.example.com", subject: "" }],
      ["POST", "/federations/revoke", { federation: "x" }],
    ];
    const cases = [[SVC, SVC], ["nope", "nope"], ["Bad.Name", "bad.name"]] as const;
    for (const [name, said] of cases) {
      for (const [method, rest, body] of routes) {
        expect(await api(bob, method, path(name, rest), body), `${method} ${name}${rest}`).toEqual({ status: 404, body: { code: "not_found", message: `no service named "${said}"` } });
      }
    }
    // A body that isn't JSON reads the same.
    const raw = await fetch(`${srv.base}${path(SVC)}`, { method: "POST", headers: { Authorization: `Bearer ${bob}` }, body: "{" });
    expect(raw.status).toBe(404);
    expect(await live()).toBe(before);
    await drained(srv);
    const denies = (await decisions()).filter(d => d.actor === B);
    expect(denies).toHaveLength(cases.length * routes.length + 1);
    for (const d of denies) expect(d.detail).toMatchObject({ allow: false, code: "not_found", rule: "service.manage" });
  });

  // A service's CLI session, which no auth path issues today (service_principals.test.ts #1695), is still refused here.
  test("a service principal gets the same 404 on every route, its own service included, with a deny row", async () => {
    const { alice } = await world();
    const c = await api(alice, "POST", path(SVC), {});
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const id = (await row<{ id: number }>(srv, "SELECT id FROM users WHERE email = ?", SVC))!.id;
    const svc = "service-cli-token";
    await seed(srv.app.repo, tx => srv.app.repo.sessions.create(tx, id, hashToken(svc), null));
    const before = await live();
    for (const name of [SVC, OTHER]) {
      for (const [method, rest, body] of [["GET", "", undefined], ["POST", "", {}], ["POST", "/revoke", { client_id: c.body.client_id }],
        ["POST", "/federations", { client_id: c.body.client_id, issuer: ISSUER, subject: "s", claims: {} }], ["POST", "/federations/revoke", { federation: 1 }]] as const) {
        expect(await api(svc, method, path(name, rest), body), `${method} ${name}${rest}`).toEqual({ status: 404, body: { code: "not_found", message: `no service named "${name}"` } });
      }
    }
    expect(await live()).toBe(before);
    await drained(srv);
    const denies = (await decisions()).filter(d => d.actor === SVC);
    expect(denies).toHaveLength(10);
    for (const d of denies) expect(d.detail).toMatchObject({ allow: false, code: "not_found", rule: "service.manage" });
  });

  test("an admin naming a missing service gets the 404, recorded as the deny it answers, not an allow", async () => {
    const { root, carol } = await world();
    for (const [token, who, rule] of [[carol, C, "role.org_admin"], [root, ROOT, "admin.env"]] as const) {
      for (const [method, rest, body] of [["GET", "", undefined], ["POST", "", {}], ["POST", "/revoke", { client_id: "svc_x" }]] as const) {
        expect(await api(token, method, path("nope", rest), body)).toEqual({ status: 404, body: { code: "not_found", message: `no service named "nope"` } });
      }
      await drained(srv);
      const mine = (await decisions()).filter(d => d.actor === who);
      expect(mine.map(d => [d.detail.allow, d.detail.code, d.detail.rule])).toEqual(Array(3).fill([false, "not_found", rule]));
    }
  });

  test("/api/services lists only the caller's own owner bindings, a page at a time (acceptance 9)", async () => {
    const { root, alice, bob, carol } = await world();
    for (const name of ["zeta", "eta"]) expect((await api(root, "POST", "/api/admin/services", { name, owners: [A] })).status).toBe(201);
    const first = await api(alice, "GET", "/api/services?limit=2");
    expect(first).toMatchObject({ status: 200, body: { services: [{ name: SVC }, { name: "zeta" }] } });
    expect(first.body.next).toEqual(expect.any(Number));
    const second = await api(alice, "GET", `/api/services?limit=2&after=${first.body.next}`);
    expect(second.body).toEqual({ services: [{ name: "eta", binding: expect.any(Number) }], next: null });
    expect((await api(bob, "GET", "/api/services")).body).toEqual({ services: [{ name: OTHER, binding: expect.any(Number) }], next: null });
    // An admin owns nothing by being one.
    expect((await api(carol, "GET", "/api/services")).body).toEqual({ services: [], next: null });
    expect((await api(alice, "GET", "/api/services?after=x")).status).toBe(400);
  });
});

test("an owner of one service naming another's client, secret or rule ID gets 404, and the other is unchanged (acceptance 4)", async () => {
  const { alice, bob } = await world();
  const mine = await api(alice, "POST", path(SVC), {});
  const theirs = await api(bob, "POST", path(OTHER), {});
  const rule = await api(bob, "POST", path(OTHER, "/federations"), { client_id: theirs.body.client_id, issuer: ISSUER, subject: "repo:x/y:ref:main", claims: {} });
  expect(rule.status).toBe(201);
  const snapshot = async () => (await api(bob, "GET", path(OTHER))).body;
  const before = await snapshot();
  for (const [rest, body] of [
    ["/revoke", { client_id: theirs.body.client_id }],
    ["/revoke", { secret: theirs.body.secret_id }],
    ["", { rotate: theirs.body.client_id }],
    ["/federations", { client_id: theirs.body.client_id, issuer: ISSUER, subject: "repo:a/b:ref:main", claims: {} }],
    ["/federations/revoke", { federation: rule.body.federation }],
  ] as const) {
    const r = await api(alice, "POST", path(SVC, rest), body);
    expect(r.status, `${rest} ${JSON.stringify(r.body)}`).toBe(404);
    expect(r.body.message).toStartWith(`service ${SVC} has no live`);
  }
  expect(await snapshot()).toEqual(before);
  // Alice's own still answers to her.
  expect((await api(alice, "POST", path(SVC, "/revoke"), { client_id: mine.body.client_id })).status).toBe(200);
});

test("the list carries secrets' ids, never a secret or hash, with Cache-Control: no-store (acceptance 6)", async () => {
  const { alice } = await world();
  const c = await api(alice, "POST", path(SVC), {});
  const r = await fetch(`${srv.base}${path(SVC)}`, { headers: { Authorization: `Bearer ${alice}` } });
  expect(r.headers.get("cache-control")).toBe("no-store");
  const text = await r.text();
  const hash = (await row<{ hash: string }>(srv, "SELECT hash FROM service_credential_secrets"))!.hash;
  expect(text).not.toContain(c.body.client_secret);
  expect(text).not.toContain(hash);
  expect(JSON.parse(text)).toEqual({ service: SVC, next: null, credentials: [expect.objectContaining({ client_id: c.body.client_id, secrets: [{ id: c.body.secret_id, created_at: expect.any(Number) }], federations: [] })] });
});

// The 4.0.x CLI's admin credential routes stay until 5.0.0 (#1734), running the /api/services handlers; the
// federation admin routes never shipped and are gone (acceptance 7).
test("the 4.0.x admin credential routes write as_admin under service.manage; the federation ones are gone (acceptance 7)", async () => {
  const { root, alice } = await world();
  const old = (rest: string, body: unknown) => api(root, "POST", `/api/admin/services/credentials${rest}`, body);
  const c = await old("", { service: SVC, source: "opencode" });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  expect([c.body.service, c.body.source, c.body.client_id.startsWith("svc_"), typeof c.body.client_secret]).toEqual([SVC, "opencode", true, "string"]);
  const rotated = await old("", { service: SVC, rotate: c.body.client_id });
  expect(rotated.status, JSON.stringify(rotated.body)).toBe(201);
  expect(await old("/revoke", { secret: c.body.secret_id })).toMatchObject({ status: 200, body: { ok: true, client_id: c.body.client_id, secret_id: c.body.secret_id } });
  expect(await old("/revoke", { client_id: c.body.client_id })).toMatchObject({ status: 200, body: { ok: true, client_id: c.body.client_id } });
  // A revoke body names no service: one naming no credential or secret answers 4.0.x's 404.
  expect(await old("/revoke", { client_id: "svc_" + "0".repeat(32) })).toMatchObject({ status: 404, body: { message: `no live credential svc_${"0".repeat(32)}` } });
  expect(await old("/revoke", { secret: 999_999 })).toMatchObject({ status: 404, body: { message: "no live secret 999999" } });
  expect((await old("/revoke", { client_id: c.body.client_id, secret: 1 })).status).toBe(400);
  expect((await old("", {})).status).toBe(400);
  expect((await old("", { service: "nobody" })).status).toBe(404);
  await drained(srv);
  const rows = [...await accessAudits(srv, "service.credential_added"), ...await accessAudits(srv, "service.credential_revoked")].filter(r => r.actor === ROOT);
  expect(rows).toHaveLength(4);
  for (const r of rows) expect(r).toMatchObject({ target: SVC, detail: { as_admin: true } });
  // Four writes allowed under the bootstrap admin's rule; the missing service's allow is recorded as the deny.
  expect((await decisions()).filter(d => d.actor === ROOT).map(d => [d.detail.allow, d.detail.rule])).toEqual([...Array(4).fill([true, "admin.env"]), [false, "admin.env"]]);
  // Still behind the /api/admin/ gate: an owner who isn't an admin is refused there.
  expect((await api(alice, "POST", "/api/admin/services/credentials", { service: SVC })).status).toBe(403);
  for (const rest of ["/federations", "/federations/revoke"]) expect((await old(rest, { service: SVC })).status).toBe(404);
});

test("a disabled service takes no new credential or secret from its owner; revokes still work (acceptance 8)", async () => {
  const { root, alice } = await world();
  const c = await api(alice, "POST", path(SVC), {});
  const second = await api(alice, "POST", path(SVC), { rotate: c.body.client_id });
  expect(second.status).toBe(201);
  expect((await api(root, "POST", "/api/admin/services/disable", { name: SVC })).status).toBe(200);
  for (const body of [{}, { rotate: c.body.client_id }]) {
    expect(await api(alice, "POST", path(SVC), body)).toMatchObject({ status: 409, body: { message: `service ${SVC} is disabled; enable it first` } });
  }
  // The disable revoked the grant: the credential is no longer live, so its revokes find nothing to end.
  expect((await api(alice, "POST", path(SVC, "/revoke"), { client_id: c.body.client_id })).status).toBe(404);
  expect((await api(alice, "GET", path(SVC))).body.credentials).toEqual([]);
});

test("an owner revoked before the write gets 404 with a deny row, and nothing is written (acceptance 5)", async () => {
  const { root, alice } = await world();
  // A second owner, so the revoke isn't the last.
  expect((await api(root, "POST", "/api/admin/roles/grant", { role: "service_owner", principal: B, scope: SVC })).status).toBe(201);
  expect((await api(root, "POST", "/api/admin/roles/revoke", { role: "service_owner", principal: A, scope: SVC })).status).toBe(200);
  expect(await api(alice, "POST", path(SVC), {})).toMatchObject({ status: 404, body: { message: `no service named "${SVC}"` } });
  expect(await live()).toBe(0);
  await drained(srv);
  expect((await decisions()).at(-1)).toMatchObject({ actor: A, detail: { allow: false, code: "not_found" } });
});

// The hold (S2) on Postgres: two servers on one database, the write on a (gb-test-a), the revoke on b (gb-test-b).
describePg("the owner binding is held through the write (acceptance 5, Postgres)", () => {
  async function pods() {
    const p = await pgServers(2, { overrides: { admins: [ROOT], hostedRequestLimit: LIMIT } });
    const [a, b] = p.servers as [TestServer, TestServer];
    const tokens = await world(a);
    // A second owner, so revoking alice isn't the last; and revokes go through b.
    expect((await a.api(tokens.root, "POST", "/api/admin/roles/grant", { role: "service_owner", principal: B, scope: SVC })).status).toBe(201);
    const root = await b.login(ROOT);
    const revoke = (principal: string, role = "service_owner", scope: string | null = SVC) =>
      b.api(root, "POST", "/api/admin/roles/revoke", { role, principal, ...(scope ? { scope } : {}) });
    return { p, a, b, ...tokens, revoke };
  }

  test("a revoke committed between authorize and hold: 404, a deny row, nothing written", async () => {
    const { p, a, alice, revoke } = await pods();
    await using _ = p;
    const write = await hostedPause("http:service-manage:before-hold", () => a.api(alice, "POST", path(SVC), {}), async () => {
      expect((await revoke(A)).status).toBe(200);
    });
    expect(write).toMatchObject({ status: 404, body: { message: `no service named "${SVC}"` } });
    expect(await live(a)).toBe(0);
    await drained(a);
    const mine = (await decisions(a)).filter(d => d.actor === A);
    expect(mine.map(d => [d.detail.allow, d.detail.code])).toEqual([[false, "not_found"]]);
  });

  test("a revoke started after the hold waits for the write, and lands after it", async () => {
    const { p, a, alice, revoke } = await pods();
    await using _ = p;
    const held = holdCall(a.app.repo.roles, "hold", { after: true });
    let done = false, clientId = "";
    try {
      const write = a.api(alice, "POST", path(SVC), {});
      await held.reached;
      const r = settle(revoke(A)).finally(() => { done = true; });
      expect(await blockedOrSettled(p, () => done)).not.toBeNull();
      held.open();
      const w = await write;
      expect(w.status).toBe(201);
      clientId = w.body.client_id;
      const out = await r;
      expect(out.ok && out.value.status).toBe(200);
      // The revoke read the service's credentials after its DELETE waited: the one the write committed is named (S4b).
      expect(out.ok && out.value.body.rotate).toEqual([{ service: SVC, client_ids: [clientId] }]);
    } finally { held.undo(); }
    await drained(a);
    const added = (await row<{ id: number }>(a, "SELECT id FROM access_log WHERE action = 'service.credential_added'"))!.id;
    const revoked = (await row<{ id: number }>(a, "SELECT id FROM access_log WHERE action = 'role.revoked' AND target = ?", A))!.id;
    expect(added).toBeLessThan(revoked);
    expect((await accessAudits(a, "role.revoked")).filter(r => r.target === A).map(r => r.detail.rotate)).toEqual([[{ service: SVC, client_ids: [clientId] }]]);
  });

  test("a disable of the owner committed between authorize and hold: 404, a deny row, nothing written", async () => {
    const { p, a, b, alice } = await pods();
    await using _ = p;
    const root = await b.login(ROOT);
    const write = await hostedPause("http:service-manage:before-hold", () => a.api(alice, "POST", path(SVC), {}), async () => {
      expect((await b.api(root, "POST", "/api/admin/disable-user", { email: A })).status).toBe(200);
    });
    expect(write).toMatchObject({ status: 404, body: { message: `no service named "${SVC}"` } });
    expect(await live(a)).toBe(0);
    await drained(a);
    expect((await decisions(a)).filter(d => d.actor === A).map(d => [d.detail.allow, d.detail.code])).toEqual([[false, "not_found"]]);
  });

  test("a disable of the owner started after the hold waits for the write, and its rotate names the new credential", async () => {
    const { p, a, b, alice } = await pods();
    await using _ = p;
    const root = await b.login(ROOT);
    const held = holdCall(a.app.repo.roles, "hold", { after: true });
    let done = false, clientId = "";
    try {
      const write = a.api(alice, "POST", path(SVC), {});
      await held.reached;
      const r = settle(b.api(root, "POST", "/api/admin/disable-user", { email: A })).finally(() => { done = true; });
      expect(await blockedOrSettled(p, () => done)).not.toBeNull();
      expect(done).toBe(false);
      held.open();
      const w = await write;
      expect(w.status).toBe(201);
      clientId = w.body.client_id;
      const out = await r;
      expect(out.ok && out.value.status).toBe(200);
      expect(out.ok && out.value.body.rotate).toEqual([{ service: SVC, client_ids: [clientId] }]);
    } finally { held.undo(); }
    await drained(a);
    expect((await accessAudits(a, "auth.user_disabled")).filter(r => r.target === A).map(r => r.detail.rotate)).toEqual([[{ service: SVC, client_ids: [clientId] }]]);
  });

  test("an owner who is also an org admin, losing the owner binding at the hold, still writes, as_admin", async () => {
    const { p, a, root, alice, revoke } = await pods();
    await using _ = p;
    expect((await a.api(root, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: A })).status).toBe(201);
    const write = await hostedPause("http:service-manage:before-hold", () => a.api(alice, "POST", path(SVC), {}), async () => {
      expect((await revoke(A)).status).toBe(200);
    });
    expect(write.status).toBe(201);
    await drained(a);
    expect((await accessAudits(a, "service.credential_added")).at(-1)).toMatchObject({ actor: A, detail: { as_admin: true } });
    expect((await decisions(a)).filter(d => d.actor === A).map(d => d.detail.rule)).toEqual(["role.org_admin"]);
  });
});
