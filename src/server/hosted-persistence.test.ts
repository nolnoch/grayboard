import type { Read } from "./store/tx.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueOAuth } from "../../tests/helpers/oauth.ts";
import { hashToken } from "./auth.ts";
import { createApplication } from "./application.ts";
import { openDatabase } from "./db.ts";
import { createDelivery } from "./delivery.ts";
import { createHostedSessions } from "./hosted.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import type { OAuthPrincipal } from "./oauth.ts";
import { sessionEndPort } from "./session_end.ts";
import { hostedPause } from "../../tests/support/hosted-pause.ts";
import { hostedRowCount } from "../../tests/support/hosted_rows.ts";
import { transactionProcess } from "../../tests/support/transaction-process.ts";
import { child, mint } from "../../tests/support/hosted_mint.ts";
import { seed } from "../../tests/support/seed.ts";

let dir: string, now: number;
let database: ReturnType<typeof openDatabase>;
let application: ReturnType<typeof createApplication>;
let hosted: ReturnType<typeof createHostedSessions>;
let delivery: ReturnType<typeof createDelivery>;
const resource = "https://grayboard.example/mcp";
async function open() {
  database = openDatabase(join(dir, "bus.db"), { blobDir: join(dir, "blobs") , sessionEnd: sessionEndPort("team") });
  application = createApplication(database.repo);
  const isAuthorized = (p: OAuthPrincipal, r: Read = database.repo.read) => database.repo.oauth.isGrantActive(r, p.grantId, now);
  hosted = createHostedSessions(application, { now: () => now, isAuthorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized });
}
async function close() { delivery.close(); await hosted.close(); await application.stopExpiry(); database.db.close(); }
async function issue(email = "you@example.com") {
  const issued = await issueOAuth(database.repo, resource, email, ["grayboard:tools", "grayboard:delivery"], now, OPENCODE_CLIENT);
  const principal: OAuthPrincipal = { authed: issued.authed, clientId: OPENCODE_CLIENT, writable: true, grantId: issued.grantId, accessHash: hashToken(issued.token), accessExpiry: issued.tokens.accessExpiresAt, scopes: ["tools", "delivery"], actor: null };
  return { ...issued, principal };
}
beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), "gb-hosted-durable-")); now = Date.now(); await open(); });
afterEach(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
const releases = () => database.db.query<{ detail: string }, []>("SELECT detail FROM binding_events WHERE event='released'").all();

async function overlap(first: Record<string, unknown>, second: Record<string, unknown>, pause: string) {
  delivery.close(); await hosted.close(); await application.stopExpiry();
  const release = join(dir, "release-transaction");
  const start = (operation: Record<string, unknown>, point: string) => transactionProcess("tests/support/hosted-operation.ts", [join(dir, "bus.db"), join(dir, "blobs"), JSON.stringify({ now, ...operation })], point, release);
  const workers = [start(first, pause), start(second, "")];
  try {
    await Promise.all(workers.map(w => w.wait("READY")));
    void workers[0]!.proc.stdin.end();
    await workers[0]!.wait(`test pause hit: ${pause}`);
    void workers[1]!.proc.stdin.end();
    await workers[1]!.wait("OPERATING");
    await Bun.write(release, "release");
    await Promise.all(workers.map(async w => { expect(await w.proc.exited).toBe(0); await w.done; }));
    return workers.map(w => JSON.parse(w.output().trim().split("\n").at(-1)!));
  } finally {
    await Bun.write(release, "release");
    for (const w of workers) { w.proc.kill(); await w.proc.exited; }
  }
}

for (const revokeFirst of [false, true]) test(`forced attachment/revoke transaction overlap, revoke first=${revokeFirst}`, async () => {
  const first = await issue(), second = await issue();
  const root = await mint(hosted, first.principal, "fe");
  await child(hosted, first.principal, root, "child");
  const attach = { operation: "bind", principal: second.principal, session: root.session };
  const revoke = { operation: "revoke", principal: second.principal, refreshHash: hashToken(second.refreshToken) };
  const results = await overlap(revokeFirst ? revoke : attach, revokeFirst ? attach : revoke, revokeFirst ? "hosted:revoke:in-txn" : "hosted:attach:in-txn");
  if (revokeFirst) {
    expect(results[1]).toMatchObject({ ok: false, code: "unauthenticated" });
    expect((await database.repo.hosted.all(database.repo.read)).every(row => row.grant_id === first.grantId)).toBe(true);
    expect(releases()).toEqual([]);
  } else {
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);   // on a failure, prints both workers' results (#1134)
    expect(hostedRowCount(database.db)).toBe(0);
    expect(releases()).toEqual([{ detail: "revoked" }]);
  }
}, 15_000);

// Both mint from one authContext: the second finds the first's root never presented and ends it unconfirmed (#1690
// §2), so the name still has one holder, the second's.
test("forced bind/bind overlap on one name gives it one holder (#387 item 23)", async () => {
  const { principal } = await issue();
  const results = await overlap({ operation: "bind", principal }, { operation: "bind", principal }, "hosted:bind:in-txn");
  expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  const rows = await database.repo.hosted.all(database.repo.read);
  const holds = await Promise.all(rows.map(row => application.hostedHolds(application.repo.read, row.session_id)));
  const holders = rows.filter((_, i) => holds[i]!.map(short).includes("fe"));
  expect(holders).toHaveLength(1);
  expect(holders[0]?.session_id).toBe(results[1].result.structuredContent.id);
  expect(rows.map(row => row.session_id)).not.toContain(results[0].result.structuredContent.id);
}, 15_000);

test("forced release/bind overlap hands the name to the contender only after the release commits (#387 item 23)", async () => {
  const { principal } = await issue();
  const root = await mint(hosted, principal, "fe");
  const results = await overlap({ operation: "end", principal, session: root.session }, { operation: "bind", principal }, "hosted:release:in-txn");
  expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  const rows = await database.repo.hosted.all(database.repo.read);
  expect(rows.map(row => row.session_id)).toEqual([results[1].result.structuredContent.id]);
  expect((await application.hostedHolds(application.repo.read, rows[0]!.session_id)).map(short)).toEqual(["fe"]);
  expect(releases()).toHaveLength(1);
}, 15_000);

test("forced root registration/end overlap cannot leave an orphan child", async () => {
  const { principal } = await issue();
  const root = await mint(hosted, principal, "fe");
  const results = await overlap({ operation: "register", principal, session: root.session, child: "child" }, { operation: "end", principal, session: root.session }, "hosted:register:in-txn");
  expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  expect(hostedRowCount(database.db)).toBe(0);
  expect(releases()).toHaveLength(1);
}, 15_000);

// The contender is a new session's minting bind: an ended session's handle never revives (#1690 §2).
test("forced expiry/rebind overlap releases only the expired ownership", async () => {
  const { principal } = await issue();
  const root = await mint(hosted, principal, "fe");
  const lease = await delivery.open(principal, root);
  const results = await overlap({ operation: "sweep", principal, sweepAt: now + 30_001 }, { operation: "bind", principal }, "hosted:lease-expire:in-txn");
  expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  const rows = await database.repo.hosted.all(database.repo.read);
  expect(rows.map(row => row.session_id)).toEqual([results[1].result.structuredContent.id]);
  expect(rows[0]?.ownership_id).not.toBe(lease.ownership);
  expect((await application.hostedHolds(application.repo.read, rows[0]!.session_id)).map(short)).toEqual(["fe"]);
  expect(releases()).toEqual([{ detail: "expired" }]);
}, 15_000);

const short = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function external(operation: Record<string, unknown>) {
  const result = Bun.spawnSync([process.execPath, "tests/support/hosted-operation.ts", join(dir, "bus.db"), join(dir, "blobs"), JSON.stringify({ now, ...operation })], { stdin: Buffer.from(""), env: { ...process.env, BUS_TEST_PAUSE: "", BUS_TEST_PAUSE_FILE: "" } });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!);
}

// The external end, then a new session's bind of another name: the paused call's session is gone for good, and the
// new one (its own ID, never the ended one's: #1690 §2) is untouched by it.
for (const owning of ["bind", "open", "register"] as const) test(`owning ${owning} refuses an external end and rebind before its transaction`, async () => {
  const first = await issue(), second = await issue(), p = second.principal;
  const root = await mint(hosted, first.principal, "fe");
  const operation = (): Promise<unknown> => owning === "bind" ? hosted.bind(p, root, { name: "new", create: true })
    : owning === "open" ? delivery.open(p, root) : hosted.register(p, root, "new-child");
  const point = owning === "register" ? "hosted:register:before-txn" : "hosted:owning:before-txn";
  let recreated!: string;
  await expect(hostedPause(point, operation, async () => {
    expect(external({ operation: "end", principal: first.principal, session: root.session }).ok).toBe(true);
    const bound = external({ operation: "bind", name: "be", principal: first.principal });
    expect(bound.ok).toBe(true);
    recreated = bound.result.structuredContent.id;
  })).rejects.toBeDefined();
  expect(await database.repo.hosted.get(database.repo.read, root.id)).toBeUndefined();
  const fresh = (await database.repo.hosted.get(database.repo.read, recreated))!;
  expect(fresh.grant_id).toBe(first.grantId);
  expect((await application.hostedHolds(application.repo.read, fresh.session_id)).map(short)).toEqual(["be"]);
  expect(await database.repo.aliases.find(database.repo.read, `${p.authed.user_email}/new`)).toBeUndefined();
  expect((await database.repo.hosted.all(database.repo.read)).some(row => row.source_session_id === "new-child")).toBe(false);
  expect(delivery.activeLeaseCount).toBe(0);
});

test("registration keeps the ownership and never extends a sticky deadline", async () => {
  const { principal: p } = await issue();
  const root = await mint(hosted, p, "fe");
  const ownership = (await database.repo.hosted.get(database.repo.read, root.id))!.ownership_id;
  const lease = await delivery.open(p, root);
  now += 20_000;
  await hosted.register(p, root, "second");
  await hosted.register(p, root, "first");
  expect(await database.repo.hosted.get(database.repo.read, root.id)).toMatchObject({ ownership_id: ownership, lease_deadline: lease.expiresAt, last_seen_at: now });
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(3);
  now = lease.expiresAt + 1;
  await hosted.sweep();
  expect(hostedRowCount(database.db)).toBe(0);
});

test("a registration that arrives while its root rebinds waits for the bind and lands under the same ownership", async () => {
  const { principal: p } = await issue();
  const root = await mint(hosted, p, "fe");
  const before = (await database.repo.hosted.get(database.repo.read, root.id))!;
  let registering!: ReturnType<typeof hosted.register>;
  // The bind holds the root's gate; the registration starts (and reads the root) while it waits for it.
  await hostedPause("hosted:owning:before-txn", () => hosted.bind(p, root, { name: "be", create: true }), async () => {
    registering = hosted.register(p, root, "child");
  });
  const registered = await registering;
  expect(registered).toMatchObject({ message: "registered", root: root.id });
  const after = (await database.repo.hosted.get(database.repo.read, root.id))!;
  expect(after).toMatchObject({ ownership_id: before.ownership_id, bind_gen: before.bind_gen + 1 });
  expect((await database.repo.hosted.get(database.repo.read, registered.child))?.root_session_id).toBe(root.id);
});

// A repeat registration replaces the earlier child (#1690 §4) and refreshes activity as a new one does.
test("successful new and repeat registration refresh activity but refusals do not", async () => {
  const first = await issue(), second = await issue(), p = first.principal;
  const root = await mint(hosted, p, "fe");
  await hosted.register(p, root, "first");
  now += 899_000;
  const sub = await child(hosted, p, root, "second");
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.last_seen_at).toBe(now);
  now += 899_000;
  const current = await child(hosted, p, root, "second");
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.last_seen_at).toBe(now);
  const active = now;
  now += 1_001;
  await hosted.sweep();
  // The root and the new "second" stay active; "first", idle since its registration, is parked (#566); the replaced
  // "second" ended.
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(2);
  expect(await database.repo.hosted.children(database.repo.read, root.id)).toHaveLength(2);
  await expect(hosted.resolve(p, sub.session, "whoami")).rejects.toMatchObject({ code: "session_ended" });
  // A refused registration, under another grant of the same authContext: it doesn't renew, but its gate attached the
  // ownership to that grant before the registration refused (#1690 §2: the valid handle is the proof).
  await expect(hosted.register(second.principal, current, "blocked")).rejects.toMatchObject({ code: "root_is_child" });
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.last_seen_at).toBe(active);
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.grant_id).toBe(second.grantId);
  now = active + 900_001;
  await hosted.sweep();
  expect(hostedRowCount(database.db)).toBe(0);
});

for (const operation of ["revoke", "bind"] as const) {
  test(`external ${operation} before receipt lock cannot consume an issued batch`, async () => {
    const issued = await issue(), { principal } = issued;
    const root = await mint(hosted, principal, "fe");
    const lease = await delivery.open(principal, root);
    await seed(database.repo, tx => database.repo.messages.insert(tx, "sender@example.com/be", "user", "you@example.com/fe", "must remain", null, false));
    const batch = await delivery.pending(principal, root, lease.capability);
    const receipt = hostedPause("hosted:receipt:before-txn", () => delivery.receipt(principal, root, lease.capability, batch.map(item => item.id)), async () => {
      expect(external({ operation, principal, session: root.session, name: "be", refreshHash: hashToken(issued.refreshToken) }).ok).toBe(true);
    });
    await expect(receipt).rejects.toHaveProperty("code", "not_found");
    expect(await database.repo.cursors.directFor(database.repo.read, "you@example.com/fe")).toBe(0);
  });

  test(`receipt lock precedes external ${operation}, consumes only the authorized batch`, async () => {
    const issued = await issue(), { principal } = issued;
    const root = await mint(hosted, principal, "fe");
    const message = await seed(database.repo, tx => database.repo.messages.insert(tx, "sender@example.com/be", "user", "you@example.com/fe", "admitted", null, false));
    const results = await overlap({ operation: "receipt", principal, session: root.session }, { operation, principal, session: root.session, name: "be", refreshHash: hashToken(issued.refreshToken) }, "hosted:receipt:in-txn");
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await database.repo.cursors.directFor(database.repo.read, "you@example.com/fe")).toBe(message.id);
  }, 15_000);
}

for (const asChild of [false, true]) test(`external rebind during native dispatch await fences old snapshot, child=${asChild}`, async () => {
  const { principal } = await issue();
  const root = await mint(hosted, principal, "fe");
  const caller = asChild ? await child(hosted, principal, root, "child") : root;
  let dispatched = false;
  const call = hostedPause("hosted:tool:in-gate", () => hosted.run(principal, caller, "peer_status", (session, tx) => {
    dispatched = true;
    return application.call(tx, session, "peer_status", { text: "stale write" });
  }), async () => { expect(external({ operation: "bind", principal, session: root.session, name: "be" }).ok).toBe(true); });
  await expect(call).rejects.toHaveProperty("code", "unbound");
  expect(dispatched).toBe(false);
  expect(database.db.query<{ status: string | null }, [string]>("SELECT status FROM ids WHERE id=?").get(caller.id)?.status).not.toBe("stale write");
});

test("two restarts retain ownership and deadline; downtime is credited; expiry releases exactly once", async () => {
  const { principal } = await issue();
  const root = await mint(hosted, principal, "fe");
  await child(hosted, principal, root, "child");
  const before = await hosted.whoami(principal, root);
  const lease = await delivery.open(principal, root);
  await close(); now += 5_000; await open();
  expect(await hosted.whoami(principal, await hosted.resolve(principal, root.session, "whoami"))).toMatchObject(before);
  expect(database.db.query("SELECT address, id FROM alias_holds").all()).toEqual([{ address: "you@example.com/fe", id: root.id }]);
  const reopened = await delivery.open(principal, root);
  expect(reopened.ownership).toBe(lease.ownership);
  expect(reopened.capability).not.toBe(lease.capability);
  await close(); now += 5_000; await open();
  expect(releases()).toEqual([]);
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM binding_events WHERE event='bound'").get()?.count).toBe(1);
  // Downtime longer than the TTL doesn't count against the lease (#423)...
  await close(); now += 31_000; await open();
  expect(releases()).toEqual([]);
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(2);
  // ...but time while the server is up does.
  now += 31_000; await hosted.sweep();
  expect(hostedRowCount(database.db)).toBe(0);
  expect(releases()).toEqual([{ detail: "expired" }]);
  await close(); await open();
  expect(releases()).toEqual([{ detail: "expired" }]);
});

test("a G2 ordinary write attaches; G1 revoke leaves it live, G2 revoke releases atomically including children", async () => {
  const first = await issue(), second = await issue();
  const root = await mint(hosted, first.principal, "fe");
  const sub = await child(hosted, first.principal, root, "child");
  await hosted.run(second.principal, root, "peer_status", () => true);
  await seed(database.repo, tx => database.repo.oauth.revokeToken(tx, hashToken(first.refreshToken), OPENCODE_CLIENT, now));
  expect(hostedRowCount(database.db)).toBe(2);
  expect(releases()).toEqual([]);
  await seed(database.repo, tx => database.repo.oauth.revokeToken(tx, hashToken(second.refreshToken), OPENCODE_CLIENT, now));
  expect(hostedRowCount(database.db)).toBe(0);
  expect(releases()).toEqual([{ detail: "revoked" }]);
  expect(await application.aliasHolderId(application.repo.read, "you@example.com/fe")).toBeNull();
  // The revoked sessions' handles stay ended: the name is a new session's.
  const third = await issue();
  await expect(hosted.resolve(third.principal, root.session, "whoami")).rejects.toMatchObject({ code: "session_ended" });
  await expect(hosted.resolve(third.principal, sub.session, "whoami")).rejects.toMatchObject({ code: "session_ended" });
  const rebound = await mint(hosted, third.principal, "fe", { create: false });
  expect(await hosted.whoami(third.principal, rebound)).toHaveProperty("primary", "you@example.com/fe");
});

test("a reattach with no open lease audits no lease_closed (#387 item 15)", async () => {
  const first = await issue(), second = await issue();
  const root = await mint(hosted, first.principal, "fe");
  await child(hosted, first.principal, root, "child");
  await hosted.register(second.principal, root, "child");
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.grant_attached'").get()?.count).toBe(1);
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.lease_closed'").get()?.count).toBe(0);
});

test("successful G2 root registration reattaches once; G1 revoke cannot end it, disable does", async () => {
  const first = await issue(), second = await issue();
  const root = await mint(hosted, first.principal, "fe");
  await child(hosted, first.principal, root, "child");
  const lease = await delivery.open(first.principal, root);
  await hosted.register(second.principal, root, "child");
  expect(delivery.activeLeaseCount).toBe(0);
  // The old lease can't be renewed. Under G2: a call under G1 would attach the ownership back to it (#1690 §2).
  await expect(delivery.renew(second.principal, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
  // The repeat registration replaces the first child (#1690 §4).
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.child_registered'").get()?.count).toBe(2);
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.child_replaced'").get()?.count).toBe(1);
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.grant_attached'").get()?.count).toBe(1);
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM access_log WHERE action='hosted.lease_closed'").get()?.count).toBe(1);
  await seed(database.repo, tx => database.repo.oauth.revokeToken(tx, hashToken(first.refreshToken), OPENCODE_CLIENT, now));
  expect(await hosted.whoami(second.principal, root)).toHaveProperty("primary", "you@example.com/fe");
  expect(releases()).toEqual([]);
  await seed(database.repo, tx => database.repo.users.setDisabled(tx, second.authed.user_id, true));
  expect(hostedRowCount(database.db)).toBe(0);
  expect(releases()).toEqual([{ detail: "disabled" }]);
  expect(await application.aliasHolderId(application.repo.read, "you@example.com/fe")).toBeNull();
});

test("opening a pre-hosted SQLite schema adds tables without changing users, messages or OAuth", async () => {
  const first = await issue();
  const message = await seed(database.repo, async tx => {
    await database.repo.aliases.create(tx, { scope_kind: "person", scope_ref: first.authed.user_email, name: "fe" }, first.authed.user_email);
    return await database.repo.messages.insert(tx, "you@example.com/fe", "user", "you@example.com/fe", "existing", null, false);
  });
  database.db.exec("DROP TABLE hosted_sessions; DROP TABLE hosted_ownerships; DROP TABLE hosted_handles;");
  await close(); await open();
  expect((await database.repo.aliases.listForScope(database.repo.read, "person", first.authed.user_email)).map(row => row.name)).toEqual(["fe"]);
  expect(await database.repo.oauth.isGrantActive(database.repo.read, first.grantId, now)).toBe(true);
  expect(database.db.query<{ body: string }, [number]>("SELECT body FROM messages WHERE id=?").get(message.id)?.body).toBe("existing");
  expect(hostedRowCount(database.db)).toBe(0);
  const root = await mint(hosted, first.principal, "fe", { create: false });
  expect(await hosted.whoami(first.principal, root)).toHaveProperty("primary", "you@example.com/fe");
});

test("a database a v2.x release wrote, with a hosted root bound under its single name, opens and keeps that hold (#451)", async () => {
  const first = await issue();
  const root = await mint(hosted, first.principal, "fe");
  const id = root.id;
  // The v2.x shape: the name on the row under its partial unique index, no writes_as, and the hold row its bind also wrote.
  await seed(database.repo, () => { database.db.exec(`ALTER TABLE hosted_sessions DROP COLUMN writes_as; UPDATE hosted_sessions SET name = 'fe'; CREATE UNIQUE INDEX idx_hosted_name ON hosted_sessions(user_id, name) WHERE name IS NOT NULL;`); });
  await close(); await open();
  expect(database.db.query("SELECT name FROM hosted_sessions").get()).toEqual({ name: null });
  expect(database.db.query("SELECT 1 AS x FROM sqlite_master WHERE name = 'idx_hosted_name'").get()).toBeNull();
  expect((await application.hostedHolds(application.repo.read, id))).toEqual(["you@example.com/fe"]);
  expect(await hosted.whoami(first.principal, root)).toMatchObject({ held: ["you@example.com/fe"], primary: "you@example.com/fe" });
  // A second open changes nothing.
  await close(); await open();
  expect((await application.hostedHolds(application.repo.read, id))).toEqual(["you@example.com/fe"]);
});
