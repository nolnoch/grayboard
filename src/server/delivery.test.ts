import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { gateCount, GATE_METHODS, type GateMethod, refusalCount } from "./metrics.ts";
import { until } from "../../tests/support/until.ts";
import { AppSession } from "../../tests/support/app_session.ts";
import { hostedRowCount } from "../../tests/support/hosted_rows.ts";
import { hostedPause } from "../../tests/support/hosted-pause.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "./application.ts";
import { createDelivery, type DeliveryPrincipal } from "./delivery.ts";
import { createHostedSessions, type SessionContext } from "./hosted.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import { openDatabase } from "./db.ts";
import { sessionEndPort } from "./session_end.ts";
import { createBoard, post, subscribe, openAccess, setAccess } from "../core/boards.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";
import { liveGrants } from "../../tests/support/grants.ts";
import { child, mint, type Minted } from "../../tests/support/hosted_mint.ts";

let store: ReturnType<typeof openDatabase>;
let application: ReturnType<typeof createApplication>;
let hosted: ReturnType<typeof createHostedSessions>;
let delivery: ReturnType<typeof createDelivery>;
let alice: DeliveryPrincipal;
let bob: DeliveryPrincipal;
let sender: AppSession;
let dir: string;
let now: number;
let authorized: boolean;
// bob's root, bound to fe; a test that ends it mints the next one here.
let root: Minted;
// The caller's row for describe, as a request's authorize reads it (#807 P3 A7h2: describe reads none of its own).
const checked = async (c: SessionContext) => ({ row: "id" in c ? await store.repo.hosted.get(store.repo.read, c.id) : undefined });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gb-delivery-"));
  store = openDatabase(scratchDbPath(), { blobDir: dir , sessionEnd: sessionEndPort("team") });
  setAccess(store.db, openAccess(store.db)); // core seeds on a server database opt in to local mode's open Access
  application = createApplication(store.repo);
  const principal = async (email: string): Promise<DeliveryPrincipal> => {
    const user = await seed(store.repo, tx => store.repo.users.upsertByEmail(tx, email, null));
    await liveGrants(store.repo, user.id, [`grant:${user.id}`, "G2"]);
    return { authed: { user_id: user.id, user_email: email, kind: "user", session_id: 0 }, grantId: `grant:${user.id}`, clientId: OPENCODE_CLIENT, writable: true, scopes: ["tools", "delivery"], accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, actor: null };
  };
  alice = await principal("alice@example.com"); bob = await principal("bob@example.com");
  now = Date.now(); authorized = true;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
  sender = new AppSession(application, store.repo, alice.authed, "be", { push: false });
  await sender.connect();
  root = await mint(hosted, bob, "fe");
});
afterEach(async () => { delivery.close(); await hosted.close(); await application.stopExpiry(); store.db.close(); rmSync(dir, { recursive: true, force: true }); });
const send = async (body = "hello", pending = false) => (await sender.send("bob@example.com/fe", body, { pending })).message_id;

test("stale receipt audit survives rollback exactly once without committing any cursor", async () => {
  const lease = await delivery.open(bob, root);
  await send();
  const items = await delivery.pending(bob, root, lease.capability);
  await expect(delivery.receipt(bob, root, lease.capability, [items[0]!.id, "direct:99999"])).rejects.toHaveProperty("code", "not_found");
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
  const rows = store.db.query<{ actor: string; detail: string }, []>("SELECT actor,detail FROM access_log WHERE action = 'hosted.stale_capability'").all();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.actor).toBe(bob.authed.user_email);
  expect(JSON.parse(rows[0]!.detail)).toEqual({ client_id: OPENCODE_CLIENT });
  expect(JSON.stringify(rows)).not.toContain(lease.capability);
  await delivery.receipt(bob, root, lease.capability, [items[0]!.id]);
  expect(store.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.stale_capability'").get()).toEqual({ n: 1 });
});

// #1537 PR 0: each hosted call's gate body is counted under its own method (SQLite: every gate body is `skipped`), so
// the subscriber calls' second gate (control) is told from the exchange's selection. Mutation: control's or owning's
// method dropped (counted under `control` or `owning`); snapshot's (counted under `tool`).
test("the gate counter labels each call's gate body by method: selection, open, renew, pending, receipt, release, whoami", async () => {
  const at = Object.fromEntries(GATE_METHODS.map(m => [m, gateCount("gate", "skipped", m)])) as Record<GateMethod, number>;
  const counted = () => Object.fromEntries(GATE_METHODS.map(m => [m, gateCount("gate", "skipped", m) - at[m]]).filter(([, n]) => n !== 0));
  await hosted.snapshot(bob, root);
  const lease = await delivery.open(bob, root);
  await delivery.renew(bob, root, lease.capability);
  await send();
  const items = await delivery.pending(bob, root, lease.capability);
  await delivery.receipt(bob, root, lease.capability, [items[0]!.id]);
  await hosted.whoami(bob, root);
  await delivery.release(bob, root, lease.capability);
  expect(counted()).toEqual({ selection: 1, open: 1, renew: 1, pending: 1, receipt: 1, whoami: 1, release: 1 });
});

test("shutdown detaches each accepted lease with one hosted.lease_detached row naming its session (#424)", async () => {
  const lease = await delivery.open(bob, root); delivery.accept(lease);
  delivery.close();
  const rows = store.db.query<{ actor: string; target: string; detail: string }, []>("SELECT actor, target, detail FROM access_log WHERE action = 'hosted.lease_detached'").all();
  expect(rows.map(r => [r.actor, r.target, JSON.parse(r.detail)])).toEqual([[bob.authed.user_email, (await store.repo.hosted.all(store.repo.read))[0]!.session_id, { reason: "shutdown", client_id: OPENCODE_CLIENT }]]);
});

test("a DM to the session's own ID is pushed unstamped, an alias DM carries its alias (#451: the client checks held addresses only)", async () => {
  const lease = await delivery.open(bob, root);
  await sender.send(root.id, "by id");
  await send("by alias");
  const items = await delivery.pending(bob, root, lease.capability);
  expect(items.map(item => item.address)).toEqual([undefined, "bob@example.com/fe"]);
});

test("delivery hook diagnostics never inspect forged stack messages or causes", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const forged = new Error("Bearer PRIVATE\n    at f (/private/refresh-token.ts:1:1)", { cause: "AUTHORIZATION-CODE" });
  try {
    const lease = await delivery.open(bob, root, { changed: async () => { throw forged; }, closed: () => { throw forged; } });
    await send();
    await Promise.resolve(); await Promise.resolve();
    expect(log.mock.calls.flat()).toEqual(['[grayboard] {"operation":"delivery.changed","category":"failure","level":"error","class":"Error"}']);
    await delivery.release(bob, root, lease.capability);
    expect(log.mock.calls.flat()).toEqual([
      '[grayboard] {"operation":"delivery.changed","category":"failure","level":"error","class":"Error"}',
      '[grayboard] {"operation":"delivery.closed","category":"failure","level":"error","class":"Error"}',
    ]);
  } finally { log.mockRestore(); }
});

test("canceling duplicate open preserves accepted lease, children, receipts and notification owner", async () => {
  let originalHints = 0, duplicateHints = 0;
  await hosted.register(bob, root, "child");
  const first = await delivery.open(bob, root, { changed: () => { originalHints++; } });
  delivery.accept(first);
  await send();
  const items = await delivery.pending(bob, root, first.capability);
  const duplicate = await delivery.open(bob, root, { changed: () => { duplicateHints++; } });
  await delivery.cancel(duplicate);
  expect(delivery.activeLeaseCount).toBe(1);
  expect(await store.repo.hosted.all(store.repo.read)).toHaveLength(2);
  expect(originalHints).toBe(1);
  await send("next message");
  expect(originalHints).toBe(2); expect(duplicateHints).toBe(0);
  await delivery.receipt(bob, root, first.capability, [items[0]!.id]);
  await delivery.renew(bob, root, first.capability);
});

test("successful reuse fences older creator cancellation; canceled reuse does not leak a canceled creator", async () => {
  const creator = await delivery.open(bob, root);
  const reuse = await delivery.open(bob, root);
  delivery.accept(reuse);
  await delivery.cancel(creator);
  expect(delivery.activeLeaseCount).toBe(1);
  expect(delivery.describe(bob, root, reuse.capability, await checked(root)).capability).toBe(creator.capability);
  await delivery.release(bob, root, reuse.capability);
  root = await mint(hosted, bob, "fe", { create: false });
  const next = await delivery.open(bob, root);
  const canceledReuse = await delivery.open(bob, root);
  await delivery.cancel(next);
  expect(delivery.activeLeaseCount).toBe(1);
  await delivery.cancel(canceledReuse);
  expect(delivery.activeLeaseCount).toBe(0);
  expect(hostedRowCount(store.db)).toBe(0);
});

test("old attempt cancellation cannot end a replacement generation or ownership", async () => {
  const old = await delivery.open(bob, root);
  await hosted.bind(bob, root, { name: "new", create: true });
  const current = await delivery.open(bob, root); delivery.accept(current);
  await delivery.cancel(old);
  expect(delivery.describe(bob, root, current.capability, await checked(root)).bind_gen).toBeGreaterThan(old.bind_gen);
  await delivery.release(bob, root, current.capability);
  root = await mint(hosted, bob, "new", { create: false });
  const replacement = await delivery.open(bob, root); delivery.accept(replacement);
  await delivery.cancel(current);
  expect(delivery.describe(bob, root, replacement.capability, await checked(root)).ownership).not.toBe(current.ownership);
});

test("reads repeat without admission; receipt and dm_ack remain distinct", async () => {
  let hints = 0;
  const lease = await delivery.open(bob, root, { changed: () => { hints++; throw new Error("lost hint"); } });
  const first = await send("first", true), second = await send("second");
  expect(hints).toBe(2);
  const pending = await delivery.pending(bob, root, lease.capability);
  expect(pending.map(p => p.id)).toEqual([`direct:${first}`, `direct:${second}`]);
  expect(await delivery.pending(bob, root, lease.capability)).toEqual(pending);
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
  await delivery.receipt(bob, root, lease.capability, pending.map(p => p.id));
  await delivery.receipt(bob, root, lease.capability, pending.map(p => p.id));
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(second);
  expect((await sender.inbox()).promised).toHaveLength(1);
});

test("only an issued contiguous direct prefix advances MAX cursor, ignoring global gaps", async () => {
  const lease = await delivery.open(bob, root);
  await send("first");
  await seed(store.repo, tx => store.repo.messages.insert(tx, "alice@example.com/be", "user", "alice@example.com/be", "gap", null, false));
  await send("second");
  const items = await delivery.pending(bob, root, lease.capability);
  await expect(delivery.receipt(bob, root, lease.capability, [items[1]!.id])).rejects.toHaveProperty("code", "not_found");
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
  await expect(delivery.receipt(bob, root, lease.capability, [items[0]!.id, "direct:99999"])).rejects.toHaveProperty("code", "not_found");
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
  await delivery.receipt(bob, root, lease.capability, [items[0]!.id]);
  await delivery.receipt(bob, root, lease.capability, items.map(i => i.id));
  expect(await delivery.pending(bob, root, lease.capability)).toEqual([]);
});

test("foreign principal, grant, session, and unissued receipt have no authority", async () => {
  const lease = await delivery.open(bob, root);
  const id = await send();
  await expect(delivery.receipt(bob, root, lease.capability, [`direct:${id}`])).rejects.toHaveProperty("code", "not_found");
  const items = await delivery.pending(bob, root, lease.capability);
  const foreign: [DeliveryPrincipal, SessionContext][] = [[alice, await mint(hosted, alice, "elsewhere")], [{ ...bob, grantId: "G2" }, root], [bob, await mint(hosted, bob, "other")]];
  for (const [p, c] of foreign) {
    await expect(delivery.receipt(p, c, lease.capability, [items[0]!.id])).rejects.toHaveProperty("code", "not_found");
  }
  items[0]!.id = "direct:99999";
  await expect(delivery.receipt(bob, root, lease.capability, [items[0]!.id])).rejects.toHaveProperty("code", "not_found");
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
});

test("renew is fenced and extends sticky deadline, reopening is idempotent", async () => {
  const lease = await delivery.open(bob, root);
  expect((await delivery.open(bob, root)).capability).toBe(lease.capability);
  now += 10_000;
  expect((await delivery.renew(bob, root, lease.capability)).expiresAt).toBe(now + 30_000);
  now += 29_999; await hosted.sweep();
  expect(delivery.activeLeaseCount).toBe(1);
  now += 1; await hosted.sweep();
  expect(delivery.activeLeaseCount).toBe(0);
  expect(hostedRowCount(store.db)).toBe(0);
});

test("shutdown leaves ownership and deadline durable; reopen retains ownership", async () => {
  const lease = await delivery.open(bob, root);
  delivery.close(); await hosted.close();
  now += 10_000;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
  expect(await hosted.whoami(bob, root)).toHaveProperty("ownership", lease.ownership);
  const reopened = await delivery.open(bob, root);
  expect(reopened.ownership).toBe(lease.ownership);
  expect(reopened.capability).not.toBe(lease.capability);
  expect(delivery.activeLeaseCount).toBe(1);
});

test("explicit release ends ownership and closes all children", async () => {
  const kid = await child(hosted, bob, root, "child");
  const lease = await delivery.open(bob, root);
  await delivery.release(bob, root, lease.capability);
  expect(hostedRowCount(store.db)).toBe(0);
  // The ended session's context is refused before its lease is looked up (#1690 §2), and the child's handle ended with it.
  await expect(delivery.renew(bob, root, lease.capability)).rejects.toHaveProperty("code", "session_ended");
  await expect(hosted.resolve(bob, kid.session, "whoami")).rejects.toHaveProperty("code", "session_ended");
  root = await mint(hosted, bob, "fe", { create: false });
  expect(await hosted.whoami(bob, root)).not.toHaveProperty("ownership", lease.ownership);
});

test("cross application-level/hosted holders share one exclusion path", async () => {
  await expect(new AppSession(application, store.repo, bob.authed, "fe").connect()).rejects.toHaveProperty("code", "alias_held");
  const holder = new AppSession(application, store.repo, bob.authed, "be");
  await holder.connect();
  await expect(hosted.bind(bob, root, { name: "be" })).rejects.toHaveProperty("code", "alias_held");
  // Since #282 close() leaves an application-level hold (there is no grace to sweep it) and a hosted bind never probes it; an unbind frees it.
  await holder.unbind("bob@example.com/be");
  await hosted.bind(bob, root, { name: "be" });
  expect(await hosted.whoami(bob, root)).toHaveProperty("held", ["bob@example.com/fe", "bob@example.com/be"]);
});

test("disable immediately closes held ownership and invalidates capability", async () => {
  const lease = await delivery.open(bob, root);
  await seed(store.repo, tx => store.repo.users.setDisabled(tx, bob.authed.user_id, true));
  expect(hostedRowCount(store.db)).toBe(0);
  // A user change names no row: the full pass it requests reads the lease's row and finishes it (#807 P3 A7h2).
  await until(() => delivery.activeLeaseCount === 0);
  const row = await checked(root);
  expect(() => delivery.describe(bob, root, lease.capability, row)).toThrow();
});

test("#807 P3 A7h2: a disable's full pass finishes the lease after its read; meanwhile a pull's own row read refuses it", async () => {
  const lease = await delivery.open(bob, root);
  let active = -1, refused: unknown;
  await hostedPause("hosted:reconcile:read", async () => {
    await seed(store.repo, tx => store.repo.users.setDisabled(tx, bob.authed.user_id, true));
    await until(() => delivery.activeLeaseCount === 0);
  }, async () => {
    // The user change named no row: the lease waits for the pass, held at its read.
    active = delivery.activeLeaseCount;
    try { delivery.describe(bob, root, lease.capability, await checked(root)); } catch (e) { refused = e; }
  });
  expect(active).toBe(1);
  expect(refused).toHaveProperty("code");
  expect(delivery.activeLeaseCount).toBe(0);
});

test("board receipt is issued and scoped, not an arbitrary high-water cursor", async () => {
  await seed(store.repo, () => {
    createBoard(store.db, "alice@example.com/be", "#e2e", "test delivery");
    subscribe(store.db, "bob@example.com/fe", "#e2e", "push");
  });
  const lease = await delivery.open(bob, root);
  await seed(store.repo, () => post(store.db, "alice@example.com/be", "#e2e", "hello"));
  const items = await delivery.pending(bob, root, lease.capability);
  expect(items.length).toBeGreaterThan(0);
  await expect(delivery.receipt(bob, root, lease.capability, ["push:99999"])).rejects.toHaveProperty("code", "not_found");
  await delivery.receipt(bob, root, lease.capability, items.map(i => i.id));
  expect(await delivery.pending(bob, root, lease.capability)).toEqual([]);
});

test("failed rebind preserves the lease", async () => {
  const lease = await delivery.open(bob, root);
  await expect(hosted.bind(bob, root, { name: "missing" })).rejects.toHaveProperty("code", "identity_unknown");
  expect(delivery.describe(bob, root, lease.capability, await checked(root)).capability).toBe(lease.capability);
});

test("receipt storage failure rolls back direct admission and keeps the issued batch retryable", async () => {
  const lease = await delivery.open(bob, root);
  await send();
  const batch = await delivery.pending(bob, root, lease.capability);
  const original = application.receiptBoards;
  application.receiptBoards = () => { throw new Error("injected receipt rollback"); };
  try {
    await expect(delivery.receipt(bob, root, lease.capability, batch.map(item => item.id))).rejects.toThrow("injected receipt rollback");
    expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(0);
    expect(delivery.describe(bob, root, lease.capability, await checked(root)).capability).toBe(lease.capability);
  } finally { application.receiptBoards = original; }
  await delivery.receipt(bob, root, lease.capability, batch.map(item => item.id));
  expect(await delivery.pending(bob, root, lease.capability)).toEqual([]);
});

test("per-user delivery capacity refuses without dropping owners", async () => {
  const first = await delivery.open(bob, root);
  for (let i = 1; i < 32; i++) {
    const c = await mint(hosted, bob, `worker-${i}`);
    await delivery.open(bob, c);
  }
  const contender = await mint(hosted, bob, "contender");
  await expect(delivery.open({ ...bob, grantId: "G2" }, contender)).rejects.toHaveProperty("code", "bad_request");
  expect(delivery.activeLeaseCount).toBe(32);
  // Its gate attached the contender to G2 before the open refused (#1690 §2); no other owner's grant or lease moved.
  expect((await hosted.readRow(contender.id))?.grant_id).toBe("G2");
  expect(delivery.describe(bob, root, first.capability, await checked(root)).capability).toBe(first.capability);
});

test("the per-user lease count frees a slot on release and never double-counts a reopen (#805)", async () => {
  const contexts = [root];
  for (let i = 1; i < 32; i++) {
    const c = await mint(hosted, bob, `worker-${i}`);
    contexts.push(c);
  }
  const leases = [];
  for (const c of contexts) leases.push(await delivery.open(bob, c));
  // Reopening a held lease reuses its slot.
  for (const c of contexts.slice(0, 4)) await delivery.open(bob, c);
  const contender = await mint(hosted, bob, "contender");
  const counted = refusalCount("delivery_lease");
  await expect(delivery.open(bob, contender)).rejects.toThrow("delivery lease capacity reached");
  expect(refusalCount("delivery_lease")).toBe(counted + 1);
  await delivery.release(bob, contexts[5]!, leases[5]!.capability);
  expect(delivery.activeLeaseCount).toBe(31);
  await delivery.open(bob, contender);
  expect(delivery.activeLeaseCount).toBe(32);
  const another = await mint(hosted, bob, "another");
  await expect(delivery.open(bob, another)).rejects.toThrow("delivery lease capacity reached");
});

test("a user at the lease cap can reopen every lease under a new grant, and the count stays exact (#805)", async () => {
  const contexts = [root];
  for (let i = 1; i < 32; i++) {
    const c = await mint(hosted, bob, `worker-${i}`);
    contexts.push(c);
  }
  for (const c of contexts) await delivery.open(bob, c);
  for (const c of contexts) await delivery.open({ ...bob, grantId: "G2" }, c);
  expect(delivery.activeLeaseCount).toBe(32);
  const contender = await mint(hosted, bob, "contender");
  await expect(delivery.open(bob, contender)).rejects.toThrow("delivery lease capacity reached");
});

test("one lease admits more than 1000 deliveries with bounded idempotent receipt history", async () => {
  const lease = await delivery.open(bob, root);
  for (let i = 0; i < 1100; i++) await send(`message ${i}`);
  let firstId = "";
  let latest: string[] = [];
  for (let i = 0; i < 11; i++) {
    const batch = await delivery.pending(bob, root, lease.capability);
    expect(batch).toHaveLength(100);
    firstId ||= batch[0]!.id;
    latest = batch.map(item => item.id);
    await delivery.receipt(bob, root, lease.capability, latest);
    await delivery.receipt(bob, root, lease.capability, latest);
  }
  const cursor = await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe");
  await expect(delivery.receipt(bob, root, lease.capability, [firstId])).rejects.toHaveProperty("code", "not_found");
  expect(await store.repo.cursors.directFor(store.repo.read, "bob@example.com/fe")).toBe(cursor);
  expect(await delivery.pending(bob, root, lease.capability)).toEqual([]);
  expect((await delivery.open(bob, root)).capability).toBe(lease.capability);
  expect(delivery.activeLeaseCount).toBe(1);
});

// The receipt history covers a lost receipt's retry, which re-sends one call's ids (at most 100):
// 200 per lease covers it twice over (#805).
test("receipt history keeps the last 200 acknowledged ids per lease", async () => {
  const lease = await delivery.open(bob, root);
  for (let i = 0; i < 300; i++) await send(`message ${i}`);
  const acked: string[] = [];
  for (let i = 0; i < 3; i++) {
    const batch = await delivery.pending(bob, root, lease.capability);
    await delivery.receipt(bob, root, lease.capability, batch.map(item => item.id));
    acked.push(...batch.map(item => item.id));
  }
  await delivery.receipt(bob, root, lease.capability, acked.slice(100, 200));
  await expect(delivery.receipt(bob, root, lease.capability, [acked[99]!])).rejects.toHaveProperty("code", "not_found");
});

// A lease's receipt history held a clone of every acknowledged item, bodies included: 1000 leases
// grew the heap by hundreds of MB an hour under the load test (#805).
test("acknowledged items' bodies aren't retained by the receipt history", async () => {
  const { fullGC, heapStats } = await import("bun:jsc");
  const lease = await delivery.open(bob, root);
  for (let i = 0; i < 100; i++) await send(`${i} `.padEnd(32_000, "x"));
  fullGC();
  const before = heapStats().heapSize;
  const batch = await delivery.pending(bob, root, lease.capability);
  expect(batch).toHaveLength(100);
  await delivery.receipt(bob, root, lease.capability, batch.map(item => item.id));
  batch.length = 0;
  fullGC();
  // 100 bodies of 32 KB are 3.2 MB (6.4 MB as UTF-16); the history may keep ids and stamps only.
  expect(heapStats().heapSize - before).toBeLessThan(1_000_000);
});

test("a lease finished while renew's update awaits stays finished: renew refuses it (#807 P3 A6e2)", async () => {
  const lease = await delivery.open(bob, root);
  const deadlines = async () => (await store.repo.hosted.all(store.repo.read)).map(r => r.lease_deadline);
  const before = await deadlines();
  now += 1_000; // a renew now would write a later deadline
  const update = store.repo.hosted.update.bind(store.repo.hosted);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const spy = spyOn(store.repo.hosted, "update").mockImplementationOnce(async (tx, id, patch) => { entered(); await held; return update(tx, id, patch); });
  try {
    const renewed = delivery.renew(bob, root, lease.capability);
    await started;
    delivery.close();
    expect(delivery.activeLeaseCount).toBe(0);
    release();
    await expect(renewed).rejects.toHaveProperty("code", "not_found");
    expect(delivery.activeLeaseCount).toBe(0);
    // The refusal rolled the renew's new deadline back.
    expect(await deadlines()).toEqual(before);
  } finally { release(); spy.mockRestore(); }
});

test("an open whose update awaits across a close is refused and tracks no lease (#1122)", async () => {
  const update = store.repo.hosted.update.bind(store.repo.hosted);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const spy = spyOn(store.repo.hosted, "update").mockImplementationOnce(async (tx, id, patch) => { entered(); await held; return update(tx, id, patch); });
  try {
    const opening = delivery.open(bob, root);
    await started;
    delivery.close();
    release();
    await expect(opening).rejects.toHaveProperty("code", "not_found");
    expect(delivery.activeLeaseCount).toBe(0);
    // Its opened audit is matched by a detach, as close gives each lease it finished.
    const actions = store.db.query<{ action: string }, []>("SELECT action FROM access_log WHERE action IN ('hosted.lease_opened', 'hosted.lease_detached') ORDER BY id").all();
    expect(actions.map(a => a.action)).toEqual(["hosted.lease_opened", "hosted.lease_detached"]);
  } finally { release(); spy.mockRestore(); }
});

test("renew completes while a transfer holds the reader gate past the original deadline", async () => {
  const lease = await delivery.open(bob, root);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const transfer = hosted.transfer(bob, root, async (_session, guard) => {
    entered(); await held; await guard(store.repo.read);
  });
  await started;
  try {
    now += 20_000;
    const renewed = await delivery.renew(bob, root, lease.capability);
    expect(renewed.expiresAt).toBe(now + 30_000);
    now += 20_000;
    await hosted.sweep();
    expect(delivery.activeLeaseCount).toBe(1);
    expect(delivery.describe(bob, root, lease.capability, await checked(root)).ownership).toBe(lease.ownership);
  } finally { release(); }
  await transfer;
});

test("reattachment on successful open invalidates old grant capabilities", async () => {
  const lease = await delivery.open(bob, root);
  const second = { ...bob, grantId: "G2" };
  const replacement = await delivery.open(second, root);
  expect(replacement.ownership).toBe(lease.ownership);
  expect(delivery.activeLeaseCount).toBe(1);
  await expect(delivery.pending(bob, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
});

test("a configured per-user lease cap admits past the default and refuses at its size (#805 F-06)", async () => {
  delivery.close();
  delivery = createDelivery(hosted, { isAuthorized: () => authorized, caps: { global: 256, perContext: 40 } });
  await delivery.open(bob, root);
  for (let i = 1; i < 40; i++) {
    const c = await mint(hosted, bob, `worker-${i}`);
    await delivery.open(bob, c);
  }
  expect(delivery.activeLeaseCount).toBe(40);
  const contender = await mint(hosted, bob, "contender");
  await expect(delivery.open(bob, contender)).rejects.toThrow("delivery lease capacity reached");
});

// #1690 §2: the per-context lease cap counts one authContext (user + OAuth client); the user's other client has its
// own count. Mutation: keyOf by user_id alone (the other client's open is refused).
test("the lease cap counts per authContext: a full client refuses, the same user's other client opens", async () => {
  delivery.close();
  delivery = createDelivery(hosted, { isAuthorized: () => authorized, caps: { global: 256, perContext: 2 } });
  await delivery.open(bob, root);
  await delivery.open(bob, await mint(hosted, bob, "second"));
  await expect(delivery.open(bob, await mint(hosted, bob, "third"))).rejects.toThrow("delivery lease capacity reached");
  const other: DeliveryPrincipal = { ...bob, clientId: "grayboard-pi" };
  await delivery.open(other, await mint(hosted, other, "other-root"));
  expect(delivery.activeLeaseCount).toBe(3);
});

// The lease body awaits its lease_opened audit, whose actor read awaits: the row lands in the body's transaction, not
// on a Tx closed by a commit that ran while the read was pending (#807 P3 A7u2 audit B2).
test("open's lease_opened audit commits inside the lease body, naming the actor", async () => {
  const lease = await hostedPause("hosted:audit:user", () => delivery.open(bob, root), async () => {});
  expect(lease.capability).toBeString();
  const rows = store.db.query<{ actor: string }, []>("SELECT actor FROM access_log WHERE action = 'hosted.lease_opened'").all();
  expect(rows).toEqual([{ actor: bob.authed.user_email }]);
});
