// Service principals, step 2 (#270 D1, D8 step 2): the service rows, their owners, the admin routes and CLI, and the
// sites that hardcoded "a user is a person". A service session here gets its token from the test-only issuance
// (tests/helpers/oauth.ts); the credential grant that issues one for real is a later step.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessAudits } from "../support/audit.ts";
import { runCli } from "../support/cli.ts";
import { cleanEnv } from "../support/env.ts";
import { hostedPause } from "../support/hosted-pause.ts";
import { hostedRowCount } from "../support/hosted_rows.ts";
import { HostedToolError } from "../support/hosted_session.ts";
import { ROOT as REPO_ROOT } from "../support/paths.ts";
import { hashToken } from "../../src/server/auth.ts";
import { seed } from "../support/seed.ts";
import { ServerProcess, TestServer } from "../support/server.ts";
import { execOn, row, rows as sqlRows } from "../support/repo_sql.ts";

const A = "alice@example.com", B = "bob@example.com", ROOT = "root@example.com", SVC = "ingest";

let srv: TestServer;
beforeEach(async () => { srv = await TestServer.open({ admins: [ROOT], hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }); });
afterEach(() => srv.stop());

const api = (token: string, method: string, path: string, body?: unknown) => srv.api(token, method, path, body);
const create = (token: string, name: string, owners: unknown) => api(token, "POST", "/api/admin/services", { name, owners });
const serviceRows = async () => await sqlRows(srv, "SELECT p.name, p.kind, u.email FROM principals p LEFT JOIN users u ON u.id = p.user_id WHERE p.kind = 'service' ORDER BY p.id");
const ownerRows = async () => await sqlRows(srv, "SELECT h.name AS holder, s.name AS service FROM role_bindings b JOIN principals h ON h.id = b.principal_id JOIN principals s ON s.id = b.scope_id WHERE b.role = 'service_owner' ORDER BY b.id");
const refusedText = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { if (e instanceof HostedToolError) return e.message; throw e; }
  throw new Error("the call wasn't refused");
};

// A service, created by the bootstrap admin with alice as its owner.
async function service(name = SVC, owners = [A]) {
  const root = await srv.login(ROOT);
  for (const o of owners) await srv.login(o);
  const r = await create(root, name, owners);
  expect(r.status).toBe(201);
  return root;
}

describe("create, list, disable, enable: audited (acceptance 1)", () => {
  test("create writes both rows and the owner bindings, audited with the admin and the service", async () => {
    const root = await srv.login(ROOT);
    await srv.login(A); await srv.login(B);
    const r = await create(root, "Ingest", [B, A, A]);
    expect(r).toMatchObject({ status: 201, body: { name: SVC, owners: [A, B] } });
    expect(await serviceRows()).toEqual([{ name: SVC, kind: "service", email: SVC }]);
    expect(await ownerRows()).toEqual([{ holder: B, service: SVC }, { holder: A, service: SVC }]);
    expect(await accessAudits(srv, "service.created")).toEqual([expect.objectContaining({ actor: ROOT, target: SVC, detail: { owners: [B, A] } })]);
    expect((await accessAudits(srv, "role.granted")).map(r => [r.actor, r.target, r.detail.role])).toEqual([[ROOT, B, "service_owner"], [ROOT, A, "service_owner"]]);
    const l = await api(root, "GET", "/api/admin/services");
    expect(l).toMatchObject({ status: 200, body: { services: [{ name: SVC, disabled_at: null, owners: [A, B] }], next: null } });
  });

  test("create is refused with no owner, a team's or a user's name, an email-shaped name, a taken name, or an owner who never signed in", async () => {
    const root = await srv.login(ROOT);
    const alice = await srv.login(A);
    expect((await api(alice, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
    expect(await create(root, SVC, [])).toMatchObject({ status: 400, body: { message: expect.stringContaining("owners required") } });
    expect(await create(root, SVC, undefined)).toMatchObject({ status: 400 });
    expect(await create(root, SVC, [7])).toMatchObject({ status: 400 });
    expect(await create(root, "eng", [A])).toMatchObject({ status: 409, body: { message: expect.stringContaining("belongs to another") } });
    expect(await create(root, A, [A])).toMatchObject({ status: 400, body: { message: expect.stringContaining("invalid service name") } });
    expect(await create(root, "ingest@example.com", [A])).toMatchObject({ status: 400 });
    expect(await create(root, SVC, ["never@example.com"])).toMatchObject({ status: 404 });
    // The refused owner grant rolled the service's rows back with it.
    expect(await serviceRows()).toEqual([]);
    expect((await create(root, SVC, [A])).status).toBe(201);
    expect(await create(root, SVC, [A])).toMatchObject({ status: 409 });
    // Another service's name can't be an owner: service_owner's holders are users.
    expect(await create(root, "other", [SVC])).toMatchObject({ status: 400 });
    expect(await serviceRows()).toEqual([{ name: SVC, kind: "service", email: SVC }]);
    expect(await accessAudits(srv, "service.created")).toHaveLength(1);
  });

  test("the routes are org_admin's: an owner or another user is refused, with a deny row", async () => {
    await service();
    const alice = await srv.login(A);
    expect((await create(alice, "other", [A])).status).toBe(403);
    expect((await api(alice, "GET", "/api/admin/services")).status).toBe(403);
    expect((await api(alice, "POST", "/api/admin/services/disable", { name: SVC })).status).toBe(403);
    expect((await accessAudits(srv, "authz.decision")).filter(r => r.actor === A).map(r => [r.detail.allow, r.detail.route])).toEqual([
      [false, "/api/admin/services"], [false, "/api/admin/services"], [false, "/api/admin/services/disable"],
    ]);
  });

  test("an org admin revoked between the gate and the write creates nothing", async () => {
    const root = await srv.login(ROOT), alice = await srv.login(A);
    expect((await api(root, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: A })).status).toBe(201);
    const res = await hostedPause("http:admin-service-create:before-write",
      () => create(alice, SVC, [A]),
      async () => { expect((await api(root, "POST", "/api/admin/roles/revoke", { role: "org_admin", principal: A })).status).toBe(200); });
    expect(res).toMatchObject({ status: 403, body: { message: expect.stringContaining("no longer holds") } });
    expect(await serviceRows()).toEqual([]);
    expect(await ownerRows()).toEqual([]);
    expect(await accessAudits(srv, "service.created")).toEqual([]);
  });

  test("list pages by id", async () => {
    const root = await service("s1");
    for (const n of ["s2", "s3"]) expect((await create(root, n, [A])).status).toBe(201);
    const p1 = await api(root, "GET", "/api/admin/services?limit=2");
    expect(p1.body.services.map((s: { name: string }) => s.name)).toEqual(["s1", "s2"]);
    const p2 = await api(root, "GET", `/api/admin/services?limit=2&after=${p1.body.next}`);
    expect(p2.body).toMatchObject({ services: [{ name: "s3" }], next: null });
    expect((await api(root, "GET", "/api/admin/services?after=x")).status).toBe(400);
  });

  test("disable ends the service's sessions in its transaction and is audited; enable revives none of them", async () => {
    const root = await service();
    const s = await srv.hosted(SVC, "w-1");
    expect(await hostedRowCount(srv)).toBe(1);
    expect(await api(root, "POST", "/api/admin/services/disable", { name: SVC })).toMatchObject({ status: 200 });
    expect(await hostedRowCount(srv)).toBe(0);
    await expect(s.call("whoami")).rejects.toThrow();
    // Its grant is gone: the client has nothing left to release.
    await s.drop();
    expect(await api(root, "POST", "/api/admin/services/enable", { name: SVC })).toMatchObject({ status: 200 });
    expect(await hostedRowCount(srv)).toBe(0);
    expect(await accessAudits(srv, "auth.user_disabled")).toEqual([expect.objectContaining({ actor: ROOT, target: SVC, detail: { service: true } })]);
    expect(await accessAudits(srv, "auth.user_enabled")).toEqual([expect.objectContaining({ actor: ROOT, target: SVC, detail: { service: true } })]);
    const l = await api(root, "GET", "/api/admin/services");
    expect(l.body.services[0].disabled_at).toBeNull();
    // A user's email or a team's name is no service to these routes.
    expect(await api(root, "POST", "/api/admin/services/disable", { name: A })).toMatchObject({ status: 404 });
  });

  test("delete-alias deletes a service's unheld name and refuses a held one", async () => {
    const root = await service();
    const s = await srv.hosted(SVC, "w-1");
    await s.bind("w-2");
    const del = (name: string) => api(root, "POST", "/api/admin/services/delete-alias", { service: SVC, name });
    expect(await del("w-2")).toMatchObject({ status: 409 });
    await s.call("unbind", { name: "w-2" });
    // The name's delete lock comes before the remove (#807 P3 C5 decision 2).
    const aliases = srv.app.repo.aliases;
    const order: string[] = [];
    const { lock, remove } = aliases;
    const spies = [
      spyOn(aliases, "lock").mockImplementation((tx, address, mode) => { order.push(`lock.${mode}:${address}`); return lock.call(aliases, tx, address, mode); }),
      spyOn(aliases, "remove").mockImplementation((tx, address) => { order.push(`remove:${address}`); return remove.call(aliases, tx, address); }),
    ];
    try {
      expect(await del("w-2")).toMatchObject({ status: 200, body: { deleted: `${SVC}/w-2` } });
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(order).toEqual([`lock.delete:${SVC}/w-2`, `remove:${SVC}/w-2`]);
    expect(await del("w-2")).toMatchObject({ status: 404 });
    expect(await del("human")).toMatchObject({ status: 400 });
    expect(await api(root, "POST", "/api/admin/services/delete-alias", { service: A, name: "x" })).toMatchObject({ status: 404 });
    expect(await accessAudits(srv, "alias.deleted")).toEqual([expect.objectContaining({ actor: ROOT, target: `${SVC}/w-2`, detail: { service: SVC } })]);
  });

  // #1695: delete-alias's twin, a service's static address before any session binds it.
  const createAlias = (token: string, service: string, name: unknown) => api(token, "POST", "/api/admin/services/create-alias", { service, name });
  const serviceNames = async () => (await srv.app.repo.aliases.listForScope(srv.app.repo.read, "service", SVC)).map(a => a.name);

  test("create-alias creates a service's name for an admin, audited; a non-admin, an unknown or disabled service, human, a bad name and an existing name are refused", async () => {
    const root = await service();
    const alice = await srv.login(A);
    expect(await createAlias(alice, SVC, "w-9")).toMatchObject({ status: 403 });
    // The service is looked up before the name is read: an unknown one is 404 whatever the name.
    expect(await createAlias(root, "nope", "x/y")).toMatchObject({ status: 404 });
    expect(await createAlias(root, A, "w-9")).toMatchObject({ status: 404 });
    expect(await createAlias(root, SVC, "human")).toMatchObject({ status: 400, body: { message: expect.stringContaining("reserved") } });
    expect(await createAlias(root, SVC, "x/y")).toMatchObject({ status: 400, body: { message: "invalid name" } });
    expect(await createAlias(root, SVC, undefined)).toMatchObject({ status: 400, body: { message: "name required" } });
    expect((await api(root, "POST", "/api/admin/services/disable", { name: SVC })).status).toBe(200);
    expect(await createAlias(root, SVC, "w-9")).toMatchObject({ status: 409, body: { message: expect.stringContaining("disabled") } });
    expect((await api(root, "POST", "/api/admin/services/enable", { name: SVC })).status).toBe(200);
    expect(await serviceNames()).toEqual([]);

    expect(await createAlias(root, SVC, "W-9")).toMatchObject({ status: 201, body: { created: `${SVC}/w-9`, created_at: expect.any(Number) } });
    expect(await createAlias(root, SVC, "w-9")).toMatchObject({ status: 409, body: { message: `service "${SVC}" already has the name "w-9"` } });
    expect(await serviceNames()).toEqual(["w-9"]);
    expect(await accessAudits(srv, "alias.created")).toEqual([expect.objectContaining({ actor: ROOT, target: `${SVC}/w-9`, detail: { service: SVC } })]);
  });

  test("create-alias is refused at the scope's cap", async () => {
    await srv.stop();
    srv = await TestServer.open({ admins: [ROOT], aliasScopeCap: 1 });
    const root = await service();
    expect((await createAlias(root, SVC, "w-1")).status).toBe(201);
    expect(await createAlias(root, SVC, "w-2")).toMatchObject({ status: 400, body: { message: expect.stringMatching(/the server's cap of 1/) } });
    expect(await serviceNames()).toEqual(["w-1"]);
  });

  test("an org admin revoked between create-alias's gate and its write creates nothing", async () => {
    const root = await service(), alice = await srv.login(A);
    expect((await api(root, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: A })).status).toBe(201);
    const res = await hostedPause("http:admin-service-create-alias:before-write",
      () => createAlias(alice, SVC, "w-9"),
      async () => { expect((await api(root, "POST", "/api/admin/roles/revoke", { role: "org_admin", principal: A })).status).toBe(200); });
    expect(res).toMatchObject({ status: 403, body: { message: expect.stringContaining("no longer holds org_admin") } });
    expect(await serviceNames()).toEqual([]);
    expect(await accessAudits(srv, "alias.created")).toEqual([]);
  });

  // The routine path: an invoker's DM to the pre-created name queues before any bind (alias.see_service), and a bare
  // bind takes the name as an existing one, with no second create.
  test("a service_invoke holder's DM to a pre-created name queues before any bind; the first bind of the name gets it", async () => {
    const root = await service();
    await srv.login(B);
    expect((await api(root, "POST", "/api/admin/roles/grant", { role: "service_invoke", principal: B, scope: SVC })).status).toBe(201);
    expect((await createAlias(root, SVC, "w-9")).status).toBe(201);
    const sender = await srv.hosted(B, "bob-1");
    expect(await sender.call("dm_send", { to: `${SVC}/w-9`, body: "for the routine" })).toMatchObject({ delivered_now: false });
    // Without service_invoke the name reads as missing (alias.see_service), its owner included.
    const owner = await srv.hosted(A, "alice-1");
    expect(await refusedText(owner.call("dm_send", { to: `${SVC}/w-9`, body: "nope" }))).toContain(`${SVC}/w-9`);
    const w = await srv.hosted(SVC, null);
    await w.bind("w-9");
    const inbox = (await w.call("dm_inbox", {})) as { unanswered: { body: string; from: string }[] };
    expect(inbox.unanswered).toEqual([expect.objectContaining({ body: "for the routine", from: `${B}/bob-1` })]);
    expect((await accessAudits(srv, "alias.created")).filter(a => a.target === `${SVC}/w-9`)).toHaveLength(1);
  }, 30_000);
});

// #1695: the person identity routes write person scope under the caller's name, so a service's CLI session, which no
// auth path issues today, is refused there rather than writing a person-scope row under a service's name.
test("a service's CLI session is refused by the person identity routes and writes nothing", async () => {
  await service();
  const id = (await row<{ id: number }>(srv, "SELECT id FROM users WHERE email = ?", SVC))!.id;
  const raw = "service-cli-token";
  await seed(srv.app.repo, tx => srv.app.repo.sessions.create(tx, id, hashToken(raw), null));
  expect(await api(raw, "POST", "/api/identities", { name: "x" })).toMatchObject({ status: 400, body: { message: expect.stringContaining("admin service create-alias") } });
  expect(await api(raw, "DELETE", "/api/identities/x")).toMatchObject({ status: 400 });
  expect(await srv.app.repo.aliases.listForScope(srv.app.repo.read, "person", SVC)).toEqual([]);
  expect(await accessAudits(srv, "alias.created")).toEqual([]);
});

describe("owners", () => {
  test("revoking an owner names that service's live credentials to rotate, and ends none (#1699 S4b)", async () => {
    const root = await service(SVC, [A, B]);
    expect((await create(root, "solo", [A])).status).toBe(201);
    const cred = await api(root, "POST", `/api/services/${SVC}/credentials`, {});
    expect((await api(root, "POST", "/api/services/solo/credentials", {})).status).toBe(201);
    const rotate = [{ service: SVC, client_ids: [cred.body.client_id] }];
    const r = await api(root, "POST", "/api/admin/roles/revoke", { role: "service_owner", principal: A, scope: SVC });
    expect(r).toEqual({ status: 200, body: { revoked: expect.objectContaining({ role: "service_owner" }), rotate } });
    expect((await accessAudits(srv, "role.revoked")).at(-1)).toMatchObject({ target: A, detail: { role: "service_owner", scope: SVC, rotate } });
    expect((await api(root, "GET", `/api/services/${SVC}/credentials`)).body.credentials).toHaveLength(1);
    // A service with no live credential answers no rotate.
    expect((await api(root, "POST", `/api/services/${SVC}/credentials/revoke`, { client_id: cred.body.client_id })).status).toBe(200);
    expect((await api(root, "POST", "/api/admin/roles/grant", { role: "service_owner", principal: A, scope: SVC })).status).toBe(201);
    const bare = await api(root, "POST", "/api/admin/roles/revoke", { role: "service_owner", principal: A, scope: SVC });
    expect(bare.status).toBe(200);
    expect(bare.body).not.toHaveProperty("rotate");
  });

  test("the store refuses to revoke a service's last owner", async () => {
    const root = await service(SVC, [A, B]);
    const revoke = (p: string) => api(root, "POST", "/api/admin/roles/revoke", { role: "service_owner", principal: p, scope: SVC });
    expect((await revoke(A)).status).toBe(200);
    expect(await revoke(B)).toMatchObject({ status: 409, body: { message: expect.stringContaining(`service "${SVC}" must keep an owner`) } });
    expect(await ownerRows()).toEqual([{ holder: B, service: SVC }]);
    expect(await api(root, "POST", "/api/admin/roles/grant", { role: "service_owner", principal: A, scope: SVC })).toMatchObject({ status: 201 });
    expect((await revoke(B)).status).toBe(200);
  });

  test("service_owner's scope is a service and its holder a user; a service holds no role", async () => {
    const root = await service();
    const alice = await srv.login(A);
    expect((await api(alice, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
    const grant = (role: string, principal: string, scope?: string) => api(root, "POST", "/api/admin/roles/grant", { role, principal, ...(scope ? { scope } : {}) });
    expect(await grant("service_owner", A, "eng")).toMatchObject({ status: 404, body: { message: 'no service named "eng"' } });
    expect((await grant("service_owner", A)).status).toBe(400);
    expect((await grant("org_admin", SVC)).status).toBe(400);
    expect((await grant("team_owner", SVC, "eng")).status).toBe(400);
    // service_invoke is held on a service, not a team (#270 D6).
    expect((await grant("service_invoke", A, "eng")).status).toBe(404);
    expect(await ownerRows()).toEqual([{ holder: A, service: SVC }]);
  });

  test("disable-user names the services it leaves with no enabled owner, and every owned service's live credentials to rotate", async () => {
    const root = await service(SVC, [A, B]);
    expect((await create(root, "solo", [A])).status).toBe(201);
    // #1699 S4b: a credential of a service A shares with B is still one A may hold a secret of; a service with none is
    // left out.
    const cred = await api(root, "POST", `/api/services/${SVC}/credentials`, {});
    expect(cred.status).toBe(201);
    const rotate = [{ service: SVC, client_ids: [cred.body.client_id] }];
    const d = await api(root, "POST", "/api/admin/disable-user", { email: A });
    expect(d).toEqual({ status: 200, body: { ok: true, orphaned_services: ["solo"], rotate } });
    expect((await accessAudits(srv, "auth.user_disabled")).at(-1)).toMatchObject({ target: A, detail: { orphaned_services: ["solo"], rotate } });
    const e = await api(root, "POST", "/api/admin/disable-user", { email: B });
    expect(e.body).toEqual({ ok: true, orphaned_services: [SVC], rotate });
    // The disable ended no credential: rotation is the admin's next step.
    expect((await api(root, "GET", `/api/services/${SVC}/credentials`)).body.credentials).toHaveLength(1);
    // The bindings stay: the owner record outlives the disable.
    expect(await ownerRows()).toHaveLength(3);
  });
});

describe("a service is not a user", () => {
  test("the generic admin user routes and team add refuse a service", async () => {
    const root = await service();
    const alice = await srv.login(A);
    for (const route of ["revoke-session", "disable-user", "enable-user", "unlink-idp"]) {
      expect(await api(root, "POST", `/api/admin/${route}`, { email: SVC }), route).toMatchObject({ status: 400, body: { message: expect.stringContaining("is a service") } });
    }
    expect(await accessAudits(srv, "auth.user_disabled")).toEqual([]);
    expect(await accessAudits(srv, "auth.session_revoked")).toEqual([]);
    expect((await api(alice, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
    expect(await api(alice, "POST", "/api/teams/eng/add", { member: SVC })).toMatchObject({ status: 400, body: { message: expect.stringContaining("is a service; name one of its agents actor:<id>") } });
    expect(await row(srv, "SELECT count(*) AS n FROM team_members")).toEqual({ n: 1 });
  });

  test("no sign-in reaches a service row: upsertByEmail and the IdP sign-in refuse it", async () => {
    await service();
    const repo = srv.app.repo;
    await expect(seed(repo, tx => repo.users.upsertByEmail(tx, SVC, null))).rejects.toThrow();
    const r = await seed(repo, tx => repo.users.signIn(tx, "https://accounts.google.com", "sub-1", SVC, null));
    expect(r.status).toBe("service");
    expect(await row(srv, "SELECT idp_issuer, idp_subject FROM users WHERE email = ?", SVC)).toEqual({ idp_issuer: null, idp_subject: null });
    // The dev sign-in takes an email only, and a service's name is none.
    expect((await fetch(`${srv.base}/api/auth/dev-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: SVC }) })).status).toBe(400);
  });
});

describe("a service session (D4)", () => {
  test("binds a bare name in its own scope and nowhere else; keeps it across a revalidate", async () => {
    const root = await service();
    const alice = await srv.login(A);
    expect((await api(alice, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
    expect((await create(root, "other", [A])).status).toBe(201);
    const s = await srv.hosted(SVC, null);
    expect(await s.bind("w-1")).toMatchObject({ name: "w-1" });
    expect(await s.call("whoami")).toMatchObject({ principal: SVC, primary: `${SVC}/w-1` });
    expect(await sqlRows(srv, "SELECT scope_kind, scope_ref, name FROM aliases WHERE scope_ref = ?", SVC)).toEqual([{ scope_kind: "service", scope_ref: SVC, name: "w-1" }]);
    expect(await refusedText(s.call("bind", { name: `${A}/x`, create: true }))).toContain(`${SVC} is a service; it acts only in its own scope; bind a bare name`);
    // A team's or another service's scope reads as one that doesn't exist (#1240): the refusal names no existing scope.
    for (const scope of ["eng", "other"]) {
      expect(await refusedText(s.call("bind", { name: `${scope}/x`, create: true })), scope).toBe(await refusedText(s.call("bind", { name: "nosuch/x", create: true })).then(t => t.replaceAll("nosuch", scope)));
      expect(await refusedText(s.call("bind", { name: `${scope}/human`, create: true })), scope).toBe(await refusedText(s.call("bind", { name: "nosuch/human", create: true })).then(t => t.replaceAll("nosuch", scope)));
    }
    expect(await refusedText(s.call("bind", { name: "human", create: true }))).toContain("reserved");
    await srv.app.revalidate();
    expect(await s.call("whoami")).toMatchObject({ primary: `${SVC}/w-1` });
    // It posts as the name.
    await s.call("board_create", { name: "svc-out", purpose: "a service's board" });
    await s.call("board_post", { board: "svc-out", body: "from the service" });
    expect(await row(srv, "SELECT author FROM posts WHERE body = 'from the service'")).toEqual({ author: `${SVC}/w-1` });
  });

  test("a user, its owner included, can't bind in a service's scope: it reads as a missing service", async () => {
    await service();
    const owner = await srv.hosted(A, null);
    const there = await refusedText(owner.call("bind", { name: `${SVC}/x`, create: true }));
    const missing = await refusedText(owner.call("bind", { name: "nosvc/x", create: true }));
    expect(there).toBe(missing.replaceAll("nosvc", SVC));
    expect(await row(srv, "SELECT count(*) AS n FROM aliases WHERE scope_kind = 'service'")).toEqual({ n: 0 });
  });

  test("a service's hello carries no human handle; its unbound candidates are its own scope's names", async () => {
    await service();
    const build = spyOn(srv.app.application, "hostedBuild");
    try {
      const first = await srv.hosted(SVC, "w-1");
      await first.close();
      await srv.hosted(SVC, null);
      await srv.hosted(A, null);
      // Each build's info by its principal's kind, the latest last.
      const infos = (kind: string) => build.mock.calls.flatMap((c, i) => (c[0] as { kind: string }).kind === kind ? [(build.mock.results[i]!.value as { info: Record<string, unknown> }).info] : []);
      const svc = infos("service"), user = infos("user");
      expect(svc.length).toBeGreaterThan(0);
      for (const info of svc) expect(info).not.toHaveProperty("human");
      expect(svc.at(-1)!.candidates).toEqual([expect.objectContaining({ name: "w-1" })]);
      expect(user.at(-1)).toHaveProperty("human");
    } finally { build.mockRestore(); }
  });
});

describe("audit fixes (#270 step 2)", () => {
  test("a service's delegate with no launcher has no human to fall back to", async () => {
    await service();
    const s = await srv.hosted(SVC, "w-1");
    expect(await refusedText(s.call("delegate", { persona: "a researcher", task: "t" }))).toContain(`no live launcher session of service ${SVC}`);
  });

  test("a user's mail or delegation to a service's name reads alike whether the name exists or not; a reply still reaches it", async () => {
    await service();
    const s = await srv.hosted(SVC, "w-1");
    const sessions: Record<string, Awaited<ReturnType<typeof srv.hosted>>> = {};
    for (const email of [A, B]) {
      const u = sessions[email] = await srv.hosted(email, email === A ? "fe" : "be");
      const held = await refusedText(u.call("dm_send", { to: `${SVC}/w-1`, body: "hi" }));
      expect(held).toBe(await refusedText(u.call("dm_send", { to: `${SVC}/nope`, body: "hi" })).then(t => t.replaceAll("nope", "w-1")));
      expect(held).toContain("not found");
      const d = await refusedText(u.call("delegate", { persona: "p", task: "t", to: `${SVC}/w-1` }));
      expect(d).toBe(await refusedText(u.call("delegate", { persona: "p", task: "t", to: `${SVC}/nope` })).then(t => t.replaceAll("nope", "w-1")));
    }
    expect(await row(srv, "SELECT count(*) AS n FROM messages WHERE recipient LIKE 'ingest/%'")).toEqual({ n: 0 });
    // The service writes first: the user may answer in that thread (the replyingTo exception).
    const sent = await s.call<{ message_id: number }>("dm_send", { to: `${B}/be`, body: "a question" });
    await sessions[B]!.call("dm_send", { to: `${SVC}/w-1`, body: "an answer", parent_id: sent.message_id });
    expect(await row(srv, "SELECT recipient FROM messages WHERE body = 'an answer'")).toEqual({ recipient: `${SVC}/w-1` });
  });

  test("a claim call as a service's name reads like one in a scope nobody owns", async () => {
    await service();
    const alice = await srv.login(A);
    const call = (as: string) => api(alice, "POST", "/api/claims/call", { as, tool: "claim_take", args: { key: "k" } });
    const there = await call(`${SVC}/x`), missing = await call("nosvc/x");
    expect(there.status).toBe(403);
    expect(there.body.message).toBe(missing.body.message.replaceAll("nosvc", SVC));
    // The deny rows say why (#1402): the service's scope is refused to every user by scope.service, before any team
    // lookup, and the missing one is a scope nobody owns. The rule name is the only observable trace of scope.service:
    // the 403 reads the same with or without it, so this assert is what pins that check.
    expect((await accessAudits(srv, "authz.decision")).filter(r => r.detail.verb === "act_as").map(r => [r.actor, r.detail.address, r.detail.allow, r.detail.rule])).toEqual([
      [A, `${SVC}/x`, false, "scope.service"],
      [A, "nosvc/x", false, "scope.ownerless"],
    ]);
  });

  test("admin role list leaves out a GRAYBOARD_ADMINS entry that is no email", async () => {
    await srv.stop();
    srv = await TestServer.open({ admins: [ROOT, SVC], hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
    const root = await service();
    const l = await api(root, "GET", "/api/admin/roles?role=org_admin");
    expect(l.body.bindings.map((b: { principal: string }) => b.principal)).toEqual([ROOT]);
  });

  test("create refuses a disabled owner and writes nothing", async () => {
    const root = await srv.login(ROOT);
    await srv.login(A); await srv.login(B);
    expect((await api(root, "POST", "/api/admin/disable-user", { email: B })).status).toBe(200);
    expect(await create(root, SVC, [A, B])).toMatchObject({ status: 409, body: { message: expect.stringContaining(`${B} is disabled`) } });
    expect(await serviceRows()).toEqual([]);
    expect(await ownerRows()).toEqual([]);
  });

  test("service-appropriate texts (#1241): the wake note both ways, delegation to a user, and create refuses the name human", async () => {
    const root = await service();
    const s = await srv.hosted(SVC, "w-1");
    const b = await srv.hosted(B, "be", { delivery: false });
    const sent = await s.call<{ message_id: number; wakes?: false; wake_note?: string }>("dm_send", { to: `${B}/be`, body: "a question" });
    expect(sent.wakes).toBe(false);
    expect(sent.wake_note).toBe(`Delivered as mail: ${B}'s agent won't act on it until its user does; a service's agent wakes a user's agents only in a collaborative or delegating team they share (the team tool).`);
    const reply = await b.call<{ wakes?: false; wake_note?: string }>("dm_send", { to: `${SVC}/w-1`, body: "an answer", parent_id: sent.message_id });
    expect(reply.wake_note).toBe(`Delivered as mail: service ${SVC}'s agent isn't woken by a user's direct messages unless the two share a collaborative or delegating team, which its service adds it to.`);
    for (const note of [sent.wake_note, reply.wake_note]) expect(note).not.toContain("grayboard team policy");
    const d = await refusedText(s.call("delegate", { persona: "p", task: "t", to: `${B}/be` }));
    expect(d).toBe(`"${B}/be" belongs to another principal, and a service and a user can't delegate to each other: no team policy grants delegation to or from a service's agent`);
    expect(await create(root, "human", [A])).toMatchObject({ status: 400, body: { message: expect.stringContaining("reserved") } });
    expect(await serviceRows()).toEqual([{ name: SVC, kind: "service", email: SVC }]);
  });

  test("peer_list judges a service's ID rows by its service scope (#1241): the service sees its own sessions' facts, a user none", async () => {
    await service();
    const s = await srv.hosted(SVC, "w-1");
    await s.call("board_create", { name: "svc-out", purpose: "a service's board" });
    // An unbound session of the service's: it bound a name and unbound it (#1690 §2: only a bind mints one).
    const u = await srv.hosted(SVC, "tmp");
    await u.call("unbind", { name: "tmp" });
    const a = await srv.hosted(A, "fe");
    const unboundId = u.id!;
    await seed(srv.app.repo, async tx => {
      await execOn(tx, `INSERT INTO subscriptions (board, handle, mode, cursor, notified_id) VALUES ('svc-out', ?, 'push', 0, 0)`, unboundId);
      await execOn(tx, `UPDATE ids SET place = 'host:/src/pipeline (main)', harness = 'svc_x', model = 'model-s', effort = 'high', status = 'on a run', status_at = ? WHERE id = ?`, Date.now(), unboundId);
    });
    const FACTS = ["where", "status", "harness", "model", "effort"];
    const shown = (r: { peers: Record<string, unknown>[] }) => {
      const row = r.peers.find(p => p.handle === unboundId);
      expect(row).toBeDefined();
      return FACTS.filter(k => row![k] !== undefined);
    };
    expect(shown(await s.call("peer_list", { board: "svc-out", include_offline: true }))).toEqual(FACTS);
    expect(shown(await a.call("peer_list", { board: "svc-out", include_offline: true }))).toEqual([]);
  });

  test("at the alias cap a service is pointed at the admin route", async () => {
    await srv.stop();
    srv = await TestServer.open({ admins: [ROOT], aliasScopeCap: 1, hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
    await service();
    const s = await srv.hosted(SVC, "w-1");
    expect(await refusedText(s.call("bind", { name: "w-2", create: true }))).toContain(`service "${SVC}" already has 1 names, the server's cap of 1; bind an existing name, or an admin frees one with grayboard admin service delete-alias ${SVC} <name>`);
  });
});

test("the CLI creates, lists, disables and enables a service against a server process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-services-cli-"));
  const server = await ServerProcess.start([process.execPath, join(REPO_ROOT, "src/server/main.ts")], { dbPath: join(dir, "bus.db") }, { GRAYBOARD_ADMINS: ROOT });
  try {
    const root = await server.login(ROOT);
    await server.login(A);
    const creds = join(dir, "root.credentials");
    writeFileSync(creds, JSON.stringify({ session_token: root, server: server.base, user_email: ROOT }), { mode: 0o600 });
    const cli = (...args: string[]) => runCli(["--json", "admin", "service", ...args], { cwd: dir, env: cleanEnv({ GRAYBOARD_CREDENTIALS: creds }) });
    const c = await cli("create", SVC, "--owner", A);
    expect(c.code, c.err).toBe(0);
    expect(JSON.parse(c.out)).toMatchObject({ name: SVC, owners: [A] });
    const l = await cli("list");
    expect(l.code, l.err).toBe(0);
    expect(JSON.parse(l.out).services).toEqual([expect.objectContaining({ name: SVC, owners: [A], disabled_at: null })]);
    for (const verb of ["disable", "enable"]) {
      const r = await cli(verb, SVC);
      expect(r.code, r.err).toBe(0);
    }
    const none = await cli("delete-alias", SVC, "w-1");
    expect(none.code).toBe(1);
    expect(none.err).toContain("has no name");
    const made = await cli("create-alias", SVC, "w-1");
    expect(made.code, made.err).toBe(0);
    expect(JSON.parse(made.out)).toMatchObject({ created: `${SVC}/w-1` });
    expect((await cli("create-alias", SVC, "w-1")).code).toBe(1);
    const gone = await cli("delete-alias", SVC, "w-1");
    expect(gone.code, gone.err).toBe(0);
    const dup = await cli("create", SVC, "--owner", A);
    expect(dup.code).toBe(1);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
