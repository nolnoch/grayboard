// #347: a scope holds at most the server's aliasScopeCap names, checked on
// every create path a client reaches (bind, a tools-only writes_as, HTTP's
// identity add); an existing name binds at any count; a team owner or an
// admin deletes a team's unused name to free a slot.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accessAudits } from "../support/audit.ts";
import { runCli } from "../support/cli.ts";
import { cleanEnv } from "../support/env.ts";
import { closeSessions } from "../support/mcp.ts";
import { TestServer } from "../support/server.ts";
import { seed } from "../support/seed.ts";
import { endId } from "../support/end_id.ts";
import { drained, row, rows, txSpy } from "../support/repo_sql.ts";

const ROOT = "root@example.com";
const B = "bob@example.com";
let srv: TestServer;
let alice: string;
let bob: string;
let root: string;

beforeEach(async () => {
  srv = await TestServer.open({ aliasScopeCap: 2, admins: [ROOT], hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  alice = await srv.login("alice@example.com");
  bob = await srv.login(B);
  root = await srv.login(ROOT);
  expect((await srv.api(alice, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
  expect((await srv.api(alice, "POST", "/api/teams/eng/add", { member: B })).status).toBe(200);
});
afterEach(async () => {
  await closeSessions();
  await srv.stop();
});

const names = async (ref: string) => (await rows<{ name: string }>(srv, `SELECT name FROM aliases WHERE scope_ref = ?`, ref)).map((r) => r.name).sort();
const deleted = async () => { await drained(srv); return (await rows<{ actor: string; target: string; detail: string | null }>(srv, `SELECT actor, target, detail FROM access_log WHERE action = 'alias.deleted' ORDER BY id`))
  .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })); };
const subs = (address: string) => rows(srv, `SELECT * FROM subscriptions WHERE handle = ?`, address);
const bindingEvents = async (name: string) => { await drained(srv); return rows(srv, `SELECT event FROM binding_events WHERE name = ?`, name); };
const CAPPED = /already has 2 names, the server's cap of 2/;

test("a team at its cap refuses a new name by bind and by writes_as; an existing name still binds", async () => {
  for (const n of ["a", "b"]) {
    const s = srv.appSession(bob, `eng/${n}`);
    await s.connect();
    await s.unbind(`eng/${n}`);
  }
  await expect(srv.appSession(bob, "eng/c").connect()).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/team "eng" already has 2 names.*grayboard team delete-alias eng <name>/) });
  // The refused bind leaves its binding event.
  expect(await bindingEvents("eng/c")).toEqual([{ event: "refused" }]);
  await expect(srv.appSession(bob, "eng/c", { push: false }).connect()).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(CAPPED) });
  expect(await names("eng")).toEqual(["a", "b"]);
  // A name that exists binds, and is written as, at the cap.
  expect((await srv.appSession(bob, "eng/a").connect()).bind?.alias).toBe("eng/a");
  await srv.appSession(bob, "eng/b", { push: false }).connect();
});

test("a user at the cap is refused a new identity over HTTP; the Slack human is not counted", async () => {
  expect((await srv.api(bob, "POST", "/api/identities", { name: "one" })).status).toBe(201);
  // A human row (as a Slack link makes) neither counts nor is capped.
  await seed(srv.app.repo, tx => srv.app.repo.aliases.create(tx, { scope_kind: "person", scope_ref: B, name: "human" }, B));
  expect((await srv.api(bob, "POST", "/api/identities", { name: "two" })).status).toBe(201);
  const r = await srv.api(bob, "POST", "/api/identities", { name: "three" });
  expect(r).toMatchObject({ status: 400, body: { message: expect.stringMatching(/your scope already has 2 names.*grayboard identity rm <name>/) } });
  // Deleting one frees the slot.
  expect((await srv.api(bob, "DELETE", "/api/identities/one")).status).toBe(200);
  expect((await srv.api(bob, "POST", "/api/identities", { name: "three" })).status).toBe(201);
});

test("a team owner or an admin deletes an unused team name, freeing a slot; a member, a held name and an unknown name are refused", async () => {
  const held = srv.appSession(bob, "eng/a");
  await held.connect();
  const b = srv.appSession(bob, "eng/b");
  await b.connect();
  await b.unbind("eng/b");

  expect(await srv.api(bob, "POST", "/api/teams/eng/delete-alias", { name: "b" })).toMatchObject({ status: 403 });
  const carol = await srv.login("carol@example.com");
  expect(await srv.api(carol, "POST", "/api/teams/eng/delete-alias", { name: "b" })).toMatchObject({ status: 404 });
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "human" })).toMatchObject({ status: 400, body: { message: expect.stringContaining("reserved") } });
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "x/y" })).toMatchObject({ status: 400, body: { message: "invalid name" } });
  // A tools-only session writing as the name holds it too.
  const writer = srv.appSession(bob, "eng/b", { push: false });
  await writer.connect();
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "b" })).toMatchObject({ status: 409, body: { code: "alias_held" } });
  writer.close();
  await seed(srv.app.repo, tx => endId(srv.app.repo, tx, writer.id, "exit"));
  expect((await subs("eng/b")).length).toBeGreaterThan(0);
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "a" })).toMatchObject({ status: 409, body: { code: "alias_held", message: expect.stringContaining(held.id) } });
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "zzz" })).toMatchObject({ status: 404 });
  expect(await srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "b" })).toEqual({ status: 200, body: { ok: true, deleted: "eng/b" } });
  expect(await names("eng")).toEqual(["a"]);
  expect(await subs("eng/b")).toEqual([]);

  // The freed slot takes a new name; an admin outside the team deletes it.
  const c = srv.appSession(bob, "eng/c");
  await c.connect();
  await c.unbind("eng/c");
  expect((await srv.api(root, "POST", "/api/teams/eng/delete-alias", { name: "c" })).status).toBe(200);
  expect(await deleted()).toEqual([
    { actor: "alice@example.com", target: "eng/b", detail: { team: "eng" } },
    { actor: ROOT, target: "eng/c", detail: { team: "eng", as_admin: true } },
  ]);
});

const created = async () => (await accessAudits(srv, "alias.created")).map(({ actor, target, detail }) => ({ actor, target, detail }));

// #1695: delete-alias's twin, a team's static address before any session binds it.
test("a team owner or an admin creates a team name before any bind; a member, a non-member, human, a bad name, an existing name and the cap are refused", async () => {
  const create = (token: string, name: string) => srv.api(token, "POST", "/api/teams/eng/create-alias", { name });
  expect(await create(bob, "r")).toMatchObject({ status: 403 });
  const carol = await srv.login("carol@example.com");
  expect(await create(carol, "r")).toMatchObject({ status: 404 });
  expect(await create(alice, "human")).toMatchObject({ status: 400, body: { message: expect.stringContaining("reserved") } });
  expect(await create(alice, "x/y")).toMatchObject({ status: 400, body: { message: "invalid name" } });
  expect(await srv.api(alice, "POST", "/api/teams/eng/create-alias", {})).toMatchObject({ status: 400, body: { message: "name required" } });
  expect(await names("eng")).toEqual([]);

  const r = await create(alice, "r");
  expect(r).toMatchObject({ status: 201, body: { created: "eng/r", created_at: expect.any(Number) } });
  expect(await create(alice, "r")).toMatchObject({ status: 409, body: { code: "conflict", message: 'team "eng" already has the name "r"' } });
  // It follows its team's board, as a lazy bind's name does.
  expect(await subs("eng/r")).toMatchObject([{ board: "eng" }]);
  // An admin outside the team creates one; the scope is then at its cap of 2.
  expect(await create(root, "s")).toMatchObject({ status: 201, body: { created: "eng/s" } });
  // An admin outside the team: the follow judges the new name's visibility, not the creator's.
  expect(await subs("eng/s")).toMatchObject([{ board: "eng" }]);
  expect(await create(alice, "t")).toMatchObject({ status: 400, body: { message: expect.stringMatching(CAPPED) } });
  expect(await names("eng")).toEqual(["r", "s"]);
  expect(await created()).toEqual([
    { actor: "alice@example.com", target: "eng/r", detail: { team: "eng" } },
    { actor: ROOT, target: "eng/s", detail: { team: "eng", as_admin: true } },
  ]);

  // At the cap, a member binds the pre-created name: an existing name binds at any count, with no second create.
  const s = srv.appSession(bob, "eng/r");
  await s.connect();
  expect(await created()).toHaveLength(2);
});

// #1695: the routine path. Mail to a pre-created team name follows alias.see: a member's DM queues for the name before
// any session holds it, a non-member's is refused as for a name that doesn't exist, and the first binder gets it.
test("a member's DM to a pre-created team name queues before any bind and reaches the first binder; a non-member's is refused", async () => {
  expect((await srv.api(alice, "POST", "/api/teams/eng/create-alias", { name: "r" })).status).toBe(201);
  const sender = await srv.hosted(B, "bob-1");
  const sent = await sender.call("dm_send", { to: "eng/r", body: "for the routine" });
  expect(sent).toMatchObject({ delivered_now: false, note: expect.stringContaining("eng/r has never connected") });
  await srv.login("carol@example.com");
  const outsider = await srv.hosted("carol@example.com", "carol-1");
  await expect(outsider.call("dm_send", { to: "eng/r", body: "nope" })).rejects.toMatchObject({ code: "not_found" });

  const routine = await srv.hosted(B, "eng/r");
  const inbox = (await routine.call("dm_inbox", {})) as { unanswered: { body: string; from: string }[] };
  expect(inbox.unanswered).toEqual([expect.objectContaining({ body: "for the routine", from: `${B}/bob-1` })]);
}, 30_000);

// #870: the hosted MCP bind tool, where a refused bind's binding row is deferred past the hosted transaction's rollback.
test("over hosted MCP, a new team name at the cap is refused and its refused binding event survives", async () => {
  for (const n of ["a", "b"]) {
    const s = srv.appSession(bob, `eng/${n}`);
    await s.connect();
    await s.unbind(`eng/${n}`);
  }
  const s = await srv.hosted(B, null);
  await expect(s.call("bind", { name: "eng/c", create: true })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(CAPPED) });
  expect(await bindingEvents("eng/c")).toEqual([{ event: "refused" }]);
  expect(await names("eng")).toEqual(["a", "b"]);
  // An existing name still binds over the same tool.
  expect(await s.call("bind", { name: "eng/a" })).toMatchObject({ name: "eng/a" });
});

// #1695: `grayboard team create-alias` reaches the route and prints its result or the server's refusal.
test("grayboard team create-alias creates a team name; a member is refused", async () => {
  const creds = (email: string, token: string) => {
    const path = join(mkdtempSync(join(srv.dir, "gb-creds-")), "credentials");
    writeFileSync(path, JSON.stringify({ session_token: token, server: srv.base, user_email: email }));
    return cleanEnv({ GRAYBOARD_CREDENTIALS: path });
  };
  const refused = await runCli(["team", "create-alias", "eng", "r"], { env: creds(B, bob) });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("forbidden");
  expect(await names("eng")).toEqual([]);
  const ok = await runCli(["--json", "team", "create-alias", "eng", "r"], { env: creds("alice@example.com", alice) });
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.out)).toMatchObject({ created: "eng/r" });
  expect(await names("eng")).toEqual(["r"]);
}, 20_000);

// #870: `grayboard team delete-alias` reaches the route and prints its result or the server's refusal.
test("grayboard team delete-alias deletes an unused team name; a member is refused", async () => {
  const b = srv.appSession(bob, "eng/b");
  await b.connect();
  await b.unbind("eng/b");
  const creds = (email: string, token: string) => {
    const path = join(mkdtempSync(join(srv.dir, "gb-creds-")), "credentials");
    writeFileSync(path, JSON.stringify({ session_token: token, server: srv.base, user_email: email }));
    return cleanEnv({ GRAYBOARD_CREDENTIALS: path });
  };
  const refused = await runCli(["team", "delete-alias", "eng", "b"], { env: creds(B, bob) });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("forbidden");
  expect(await names("eng")).toEqual(["b"]);
  const ok = await runCli(["--json", "team", "delete-alias", "eng", "b"], { env: creds("alice@example.com", alice) });
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.out)).toEqual({ ok: true, deleted: "eng/b" });
  expect(await names("eng")).toEqual([]);
}, 20_000);

// #807 P1c-13: the HTTP routes that read or write aliases inside a write body (identity add and delete, a team's
// delete-alias, a claim call's address check, a team create's or join's follows, a member removal's unfollows) do so
// on that body's Tx; the GET routes on the pool. #807 P3 C5 decisions 1 and 2: a create takes its scope's cap lock before
// it looks the name up again and counts, and a delete takes the alias's delete lock before it checks the name's holds.
test("#807 P1c-13: HTTP alias reads and writes inside a write body run on its Tx", async () => {
  const repo = srv.app.repo;
  const checks: { route: string; op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const tx = txSpy(srv);
  let route = "";
  const spies = (["find", "lock", "lockScope", "countForScope", "listForScope", "create", "remove"] as const).map(name => {
    const original = repo.aliases[name].bind(repo.aliases) as (...a: unknown[]) => unknown;
    return spyOn(repo.aliases, name).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      checks.push({ route, op: name === "lock" ? `lock.${String(rest[1])}` : name, inTxn: tx.open, handle: r === repo.read ? "pool" : "tx" });
      return original(r, ...rest);
    }) as never);
  });
  const step = async (name: string, f: () => Promise<{ status: number }>, status: number) => { route = name; expect((await f()).status).toBe(status); };
  try {
    const b = srv.appSession(bob, "eng/gone");
    await b.connect();
    await b.unbind("eng/gone");
    await step("identity.create", () => srv.api(bob, "POST", "/api/identities", { name: "one" }), 201);
    await step("claim.call", () => srv.api(bob, "POST", "/api/claims/call", { as: "one", tool: "claim_take", args: { key: "k" } }), 200);
    await step("identity.delete", () => srv.api(bob, "DELETE", "/api/identities/one"), 200);
    await step("team.delete_alias", () => srv.api(alice, "POST", "/api/teams/eng/delete-alias", { name: "gone" }), 200);
    await step("team.add", () => srv.api(alice, "POST", "/api/teams/eng/add", { member: ROOT }), 200);
    await step("team.leave", () => srv.api(root, "POST", "/api/teams/eng/leave"), 200);
    await step("identity.list", () => srv.api(bob, "GET", "/api/identities"), 200);
    await step("whoami", () => srv.api(bob, "GET", "/api/whoami"), 200);
    await step("team.create", () => srv.api(alice, "POST", "/api/teams", { name: "ops" }), 201);
    await step("team.remove", () => srv.api(alice, "POST", "/api/teams/eng/remove", { member: B }), 200);
    const ops = (r: string) => checks.filter(c => c.route === r).map(c => `${c.op}:${c.handle}`);
    expect(ops("identity.create")).toEqual(["find:tx", "lockScope:tx", "find:tx", "countForScope:tx", "create:tx"]);
    expect(ops("claim.call")).toContain("find:tx");
    expect(ops("identity.delete")).toEqual(["lock.delete:tx", "remove:tx"]);
    expect(ops("team.delete_alias")).toEqual(["lock.delete:tx", "remove:tx"]);
    expect(ops("team.add")).toContain("listForScope:tx");
    expect(ops("team.leave")).toContain("listForScope:tx");
    expect(ops("identity.list")).toEqual(["listForScope:pool"]);
    expect(ops("whoami")).toEqual(["listForScope:pool"]);
    expect(ops("team.create")).toContain("listForScope:tx");
    expect(ops("team.remove")).toContain("listForScope:tx");
    expect(checks.filter(c => c.route && c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { for (const spy of spies) spy.mockRestore(); tx.restore(); }
});

// #807 P3 C5 decision 3: a create that loses to a same-name create committed after its pre-check gets null from the
// store and answers as the pre-check would have, writing no audit row. The race is forced here by every find in the
// body missing the name (on Postgres, a READ COMMITTED snapshot taken before the winner committed).
test("#807 P3 C5: identity create answers 409 when the store's create finds the name taken", async () => {
  expect((await srv.api(bob, "POST", "/api/identities", { name: "one" })).status).toBe(201);
  const created = async () => { await drained(srv); return row<{ n: number }>(srv, `SELECT count(*) AS n FROM access_log WHERE action = 'alias.created'`); };
  const before = await created();
  const spy = spyOn(srv.app.repo.aliases, "find").mockResolvedValue(undefined);
  try {
    expect(await srv.api(bob, "POST", "/api/identities", { name: "one" })).toMatchObject({ status: 409, body: { message: 'identity "one" already exists' } });
  } finally { spy.mockRestore(); }
  expect(await created()).toEqual(before);
  expect(await names(B)).toEqual(["one"]);
});
