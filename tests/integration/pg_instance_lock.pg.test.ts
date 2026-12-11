// One server per Postgres database, end to end (#1754 spec §8, server): two main.ts processes on one database. The
// second exits 1 naming the first, which keeps serving; a server that loses its lock to another exits 1 at once and
// writes nothing more. Without GRAYBOARD_TEST_PG_URL they skip.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { hostname } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { INSTANCE_LOCK } from "../../src/server/store/pg/instance_lock.ts";
import { describePg, pgDatabase, type PgDatabase } from "../support/pg.ts";
import { ServerProcess } from "../support/server.ts";
import { until } from "../support/until.ts";

const ROOT = join(import.meta.dir, "../..");
const MAIN = [process.execPath, join(ROOT, "src/server/main.ts")];

const lockBackend = async (db: PgDatabase): Promise<number> =>
  (await db.sql`SELECT backend_pid FROM server_instance WHERE id = 1`)[0].backend_pid;
const auditRows = async (db: PgDatabase): Promise<number> => (await db.sql`SELECT count(*)::int AS n FROM access_log`)[0].n;

describePg("Postgres instance lock: servers", () => {
  test("a second server on the database exits 1 naming the first, which keeps serving", async () => {
    await using db = await pgDatabase({ max: 2 });
    const first = await ServerProcess.start(MAIN, { url: db.url });
    try {
      expect(first.log()).toMatch(/instance lock postgres advisory lock \(backend \d+; keepalives 10s?\/5s?\/3, tcp_user_timeout 25(000|s)\)/);
      const refused = await ServerProcess.start(MAIN, { url: db.url }).then(() => "listened", (e: Error) => e.message);
      expect(refused).toContain("exited before listening (code 1)");
      expect(refused).toContain("another grayboard-server holds this database's instance lock");
      expect(refused).toContain(`on host ${hostname()}, release ${pkg.version}`);
      expect(refused).toContain(`Postgres backend ${await lockBackend(db)}`);
      expect(await first.login("alice@example.com")).toBeString();
    } finally {
      await first.stop();
    }
  });

  test("a server that loses its lock to another taker exits 1 with the reason, and writes nothing after", async () => {
    await using db = await pgDatabase({ max: 2 });
    const srv = await ServerProcess.start(MAIN, { url: db.url });
    const other = new SQL({ url: db.url, max: 1 });
    try {
      expect(await srv.login("alice@example.com")).toBeString();
      const old = await lockBackend(db);
      // Queued behind the server's lock: granted as its backend exits, before the server can reconnect.
      const taken = other`SELECT pg_advisory_lock(${INSTANCE_LOCK.toString()}::int8)`;
      await until(async () => (await db.sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].n === 1, 5000, "the second taker waiting");
      const before = await auditRows(db);
      await db.sql`SELECT pg_terminate_backend(${old}, 5000)`;
      await taken;
      expect(await srv.proc.exited).toBe(1);
      expect(srv.log()).toContain("grayboard server: lost the instance lock: another server holds the instance lock");
      expect(srv.log()).toContain("exiting so two servers never serve one database");
      expect(await auditRows(db)).toBe(before);
    } finally {
      await other.close();
      await srv.stop();
    }
  });
});
