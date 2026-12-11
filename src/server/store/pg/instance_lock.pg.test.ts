// The Postgres instance lock against Postgres (#1754 spec §8): the statements, the GUCs, a dropped and a stolen lock,
// a partition, and makePgRepo's opt-in. The state machine's edges are instance_lock.test.ts's. Without
// GRAYBOARD_TEST_PG_URL they skip.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describePg, pgDatabase, type PgDatabase } from "../../../../tests/support/pg.ts";
import { blackholeProxy } from "../../../../tests/support/pg_proxy.ts";
import { manualClock } from "../../../../tests/support/manual_clock.ts";
import { until } from "../../../../tests/support/until.ts";
import { makePgRepo } from "../../pg_repo.ts";
import { CHECK_MS, FENCE_MS, INSTANCE_LOCK, InstanceLockUnverified, openLockConnection, PgInstanceLockHeld, pgLockOps, takePgInstanceLock, type Me, type TakeOptions } from "./instance_lock.ts";
import { makePgTransactions, pgOf } from "./tx.ts";

const KEY = INSTANCE_LOCK.toString();
const me = (host: string): Me => ({ instance_id: crypto.randomUUID(), pid: 4242, host, release: "9.9.9", started_at: Date.parse("2026-12-11T00:00:00Z") });

// A lock on `url` that records its losses and events; quiet logs.
async function take(url: string, host: string, extra: Partial<TakeOptions> = {}) {
  const lost: Error[] = [];
  const events = { retake: 0, checkFailed: 0, fencedWrite: 0 };
  const lock = await takePgInstanceLock(url, {
    onLost: e => { lost.push(e); }, applicationName: "gb-test-lock", me: me(host), log: () => {},
    events: { retake: () => { events.retake++; }, checkFailed: () => { events.checkFailed++; }, fencedWrite: () => { events.fencedWrite++; } },
    ...extra,
  });
  return { lock, lost, events };
}

async function holderPid(db: PgDatabase): Promise<number | undefined> {
  const [r] = await db.sql`SELECT l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid = ${Number(INSTANCE_LOCK >> 32n)}::oid AND l.objid = ${Number(INSTANCE_LOCK & 0xffffffffn)}::oid AND l.objsubid = 1 AND l.granted`;
  return r?.pid;
}

const row = async (db: PgDatabase) => (await db.sql`SELECT instance_id, host, backend_pid FROM server_instance WHERE id = 1`)[0] as { instance_id: string; host: string; backend_pid: number } | undefined;

describePg("instance lock on Postgres", () => {
  test("a second take on one database is refused, naming the holder's pid, host and release", async () => {
    await using db = await pgDatabase({ max: 2 });
    const a = await take(db.url, "host-a");
    try {
      await a.lock.writeHolder();
      const refused = await take(db.url, "host-b").then(() => undefined, (e: Error) => e);
      expect(refused).toBeInstanceOf(PgInstanceLockHeld);
      expect(refused!.message).toContain("pid 4242 on host host-a, release 9.9.9, since 2026-12-11T00:00:00.000Z");
      expect(refused!.message).toContain(`Postgres backend ${await holderPid(db)}`);
    } finally { await a.lock.close(); }
  });

  test("two databases on one cluster: each refusal names its own database's holder", async () => {
    await using one = await pgDatabase({ max: 2 });
    await using two = await pgDatabase({ max: 2 });
    const a = await take(one.url, "host-one");
    const b = await take(two.url, "host-two");
    try {
      await a.lock.writeHolder();
      await b.lock.writeHolder();
      const r1 = await take(one.url, "x").then(() => undefined, (e: Error) => e.message);
      const r2 = await take(two.url, "x").then(() => undefined, (e: Error) => e.message);
      expect(r1).toContain("on host host-one");
      expect(r1).toContain(`Postgres backend ${await holderPid(one)}`);
      expect(r2).toContain("on host host-two");
      expect(r2).toContain(`Postgres backend ${await holderPid(two)}`);
    } finally { await a.lock.close(); await b.lock.close(); }
  });

  test("the lock backend killed with no other taker: re-taken at once, the row still ours, on the new backend", async () => {
    await using db = await pgDatabase({ max: 2 });
    const a = await take(db.url, "host-a");
    try {
      await a.lock.writeHolder();
      const before = (await row(db))!;
      await db.sql`SELECT pg_terminate_backend(${before.backend_pid}, 5000)`;
      // Under CHECK_MS: the onclose check re-takes it, not the next tick.
      await until(() => a.events.retake === 1, CHECK_MS - 2000, "the re-take");
      const after = (await row(db))!;
      expect(after.instance_id).toBe(before.instance_id);
      expect(after.backend_pid).not.toBe(before.backend_pid);
      expect(await holderPid(db)).toBe(after.backend_pid);
      expect(a.lost).toEqual([]);
      expect(a.lock.state()).toBe("held");
    } finally { await a.lock.close(); }
  });

  test("the lock backend killed while a second taker waits: the second holds it and the first is lost", async () => {
    await using db = await pgDatabase({ max: 2 });
    const a = await take(db.url, "host-a");
    const other = new SQL({ url: db.url, max: 1 });
    try {
      await a.lock.writeHolder();
      const old = (await row(db))!.backend_pid;
      // Queued behind A's lock, so it's granted as A's backend exits, before A's client can reconnect.
      const taken = other`SELECT pg_advisory_lock(${KEY}::int8)`.then(() => true);
      await until(async () => (await db.sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND objid = ${Number(INSTANCE_LOCK & 0xffffffffn)}::oid`)[0].n === 1, 5000, "the second taker waiting");
      await db.sql`SELECT pg_terminate_backend(${old}, 5000)`;
      expect(await taken).toBe(true);
      await other`UPDATE server_instance SET instance_id = 'other', host = 'host-b', backend_pid = pg_backend_pid(),
        backend_start = (SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid()) WHERE id = 1`;
      await until(() => a.lost.length === 1, CHECK_MS - 2000, "onLost (the onclose check)");
      expect(a.lost[0]!.message).toContain("another server holds the instance lock");
      expect(() => a.lock.fence()).toThrow(InstanceLockUnverified);
      expect(a.events.retake).toBe(0);
    } finally { await a.lock.close(); await other.close(); }
  });

  test("the lock still held but the row another instance's: the check fails, the re-take finds the row, and onLost fires", async () => {
    await using db = await pgDatabase({ max: 2 });
    const a = await take(db.url, "host-a");
    try {
      await a.lock.writeHolder();
      const pid = await holderPid(db);
      await db.sql`UPDATE server_instance SET instance_id = 'other', host = 'host-b' WHERE id = 1`;
      await until(() => a.lost.length === 1, CHECK_MS * 2, "onLost");
      expect(a.lost[0]!.message).toContain("another server (pid 4242 on host host-b");
      // Its backend held the lock throughout: the lock alone didn't pass the check.
      expect(await holderPid(db)).toBe(pid);
      expect(() => a.lock.fence()).toThrow(InstanceLockUnverified);
    } finally { await a.lock.close(); }
  });

  test("a guarded row write from a backend that doesn't hold the lock affects no row", async () => {
    await using db = await pgDatabase({ max: 2 });
    const ops = pgLockOps(db.url, "gb-test-lock", () => {});
    try {
      expect(await ops.writeHolder(me("host-x"), Date.now())).toBeUndefined();
      expect(await row(db)).toBeUndefined();
    } finally { await ops.close(); }
  });

  test("the lock connection carries its keepalive, user-timeout and statement-timeout settings", async () => {
    await using db = await pgDatabase({ max: 2 });
    const sql = openLockConnection(db.url, "gb-test-lock", () => {});
    try {
      const rows = await sql`SELECT name, setting FROM pg_settings WHERE name IN ('tcp_keepalives_idle', 'tcp_keepalives_interval', 'tcp_keepalives_count', 'tcp_user_timeout', 'statement_timeout')`;
      expect(Object.fromEntries(rows.map((r: { name: string; setting: string }) => [r.name, r.setting]))).toEqual({
        tcp_keepalives_idle: "10", tcp_keepalives_interval: "5", tcp_keepalives_count: "3", tcp_user_timeout: "25000", statement_timeout: "3000",
      });
      const [a] = await sql`SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
      expect(a.application_name).toBe("gb-test-lock");
    } finally { await sql.close(); }
  });

  test("a slow statement fails on the same backend, which keeps the lock", async () => {
    await using db = await pgDatabase({ max: 2 });
    const sql = openLockConnection(db.url, "gb-test-lock", () => {});
    try {
      const [t] = await sql`SELECT pg_try_advisory_lock(${KEY}::int8) AS got, pg_backend_pid() AS pid`;
      expect(t.got).toBe(true);
      const slow = await sql`SELECT pg_sleep(4)`.then(() => "finished", (e: Error) => e.message);
      expect(slow).toContain("statement timeout");
      const [after] = await sql`SELECT pg_backend_pid() AS pid`;
      expect(after.pid).toBe(t.pid);
      expect(await holderPid(db)).toBe(t.pid);
    } finally { await sql.close(); }
  });

  test("a partition: the lock goes unverified and a commit is fenced, while the old backend still holds the lock", async () => {
    await using db = await pgDatabase({ max: 2 });
    const proxy = blackholeProxy(db.url);
    const clock = manualClock();
    const a = await take(proxy.url, "host-a", { now: clock.now, timers: clock });
    const t = makePgTransactions(db.url, { max: 1, applicationName: "gb-test-fenced", fence: () => a.lock.fence() });
    try {
      await a.lock.writeHolder();
      const backend = (await row(db))!.backend_pid;
      proxy.blackhole();
      // The 5 s tick's check gets no answer; its 5 s timeout counts the failure.
      await clock.advance(CHECK_MS * 2);
      await until(() => a.events.checkFailed >= 1, 5000, "the unanswered check");
      await clock.advance(FENCE_MS - CHECK_MS * 2);
      expect(a.lock.state()).toBe("held");
      clock.set(FENCE_MS + 1);
      expect(a.lock.state()).toBe("unverified");
      const write = await t.write(async tx => { await pgOf(tx)`UPDATE server_instance SET host = 'fenced' WHERE id = 1`; }).then(() => undefined, (e: Error) => e);
      expect(write).toBeInstanceOf(InstanceLockUnverified);
      expect(a.events.fencedWrite).toBe(1);
      expect((await row(db))!.host).toBe("host-a");
      expect(await holderPid(db)).toBe(backend);
      expect(a.lost).toEqual([]);
    } finally {
      await t.close();
      proxy.stop();
      await a.lock.close();
    }
  });

  test("makePgRepo: without instanceLock two Repos open on one database; with it the second is refused until the first closes", async () => {
    await using db = await pgDatabase({ max: 2 });
    const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
    const onLost = () => { throw new Error("unexpected onLost"); };
    try {
      const plain1 = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-repo", max: 1 });
      const plain2 = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-repo", max: 1 });
      expect(plain1.instanceLock).toBeUndefined();
      await plain1.close();
      await plain2.close();

      const first = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-repo", max: 1, instanceLock: { onLost } });
      expect(first.instanceLock?.state()).toBe("held");
      const refused = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-repo", max: 1, instanceLock: { onLost } }).then(() => undefined, (e: Error) => e);
      expect(refused).toBeInstanceOf(PgInstanceLockHeld);
      // close() frees the lock.
      await first.close();
      expect(await holderPid(db)).toBeUndefined();
      const second = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-repo", max: 1, instanceLock: { onLost } });
      expect((await row(db))!.backend_pid).toBe((await holderPid(db))!);
      await second.close();
    } finally { rmSync(blobDir, { recursive: true, force: true }); }
  });
});
