// #807 P3 C1: the Postgres migration runner, on fixture migrations (0001_init's own test is schema parity, C1b).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describePg, pgEmptyDatabase } from "../../../../tests/support/pg.ts";
import { FIXTURES } from "../../../../tests/support/pg_migrate_child.ts";
import { transactionProcess } from "../../../../tests/support/transaction-process.ts";
import { until } from "../../../../tests/support/until.ts";
import { checksum, migrate, MIGRATIONS, validateMigrations, type Migration } from "./migrate.ts";
import { openPg } from "./sql.ts";

const recorded = async (sql: Bun.SQL) =>
  (await sql`SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version`) as { version: number; name: string; checksum: string; applied_at: string }[];
const table = async (sql: Bun.SQL, name: string) => (await sql`SELECT to_regclass(${name}) AS r`)[0].r as string | null;

test("a migration list must run 1, 2, 3… with names starting with their version", () => {
  expect(() => validateMigrations(FIXTURES)).not.toThrow();
  expect(() => validateMigrations([FIXTURES[0]!, FIXTURES[0]!])).toThrow("version 1 at position 2");
  expect(() => validateMigrations([FIXTURES[1]!, FIXTURES[0]!])).toThrow("version 2 at position 1");
  expect(() => validateMigrations([FIXTURES[0]!, FIXTURES[2]!])).toThrow("version 3 at position 2");
  expect(() => validateMigrations([{ ...FIXTURES[0]!, name: "0002_one" }])).toThrow('name "0002_one"');
});

// Shipped migrations are append-only (D7): a kept database records each file's checksum, and a boot refuses an edited
// file, so an in-place edit (a comment counts) would stop every pilot server's boot. Pinned here so CI fails first. A new
// migration adds its line; an existing line never changes.
test("shipped migrations keep their checksums", () => {
  expect(MIGRATIONS.map(m => [m.name, checksum(m)])).toEqual([
    ["0001_init", "0608ca7efd3ccc27a69189776a99aeb9de5ba20ebf410c79c7b08a3a2b840fa1"],
    ["0002_posts_author_root", "9659b2bf7ee83ee72f81db01951b90cc660644283dff75d580f73b4e9cdee9e4"],
    ["0003_users_idp_checked_at", "3e9f4091dc82eb874b8426a707af243820d13b6b219ea8becbd95475a1522134"],
    ["0004_admin_indexes", "37ca01efc2f42e831a3249cc0fb337ec12a19a03176a5015e093170b495887f8"],
    ["0005_hosted_grant_expiry", "9ddc8a1f4432dec20482f8acca943fb39e2201ddeea090e4ee4f3b8462733b3a"],
    ["0006_hosted_handles", "4d1c21728fbf8cc4d07818d7bcf0053c2ba0aa3720de0200d9e87bee92c2b280"],
    ["0007_actors", "0b60e5ab84e9eb01393c8f0cdc980d08943135812c1d11c889ebe4854e0401e0"],
    ["0008_federation", "f12914d19f4f429cedf90358891c2c1e7261138036c059c06cb7578674f55dd9"],
    ["0009_actor_teams", "77476c3d0acbdecce8c32d9e0fc565a0065da0a913d0c11c5e91bf13d60aa7aa"],
    ["0010_client_releases", "c347bd79143a970666c2e75ca6ef66497af9f87e9db48a481ac68bd4a58efb8a"],
    ["0011_server_instance", "76526fd91456c0137b2331a1e6e6c734127302b9fc54ca86b1d375f15581ad7f"],
    ["0012_user_activity", "d0a727d369498b0a340caef1f5a0d86898cde084ea201e04fd6951c0e13711d2"],
  ]);
});

describePg("migrate", () => {
  test("a fresh database gets every migration, in order, each recorded with its checksum", async () => {
    await using db = await pgEmptyDatabase();
    const order: string[] = [];
    // Each fixture records its own position: order is the runner's, not the list's coincidence.
    const tracked: Migration[] = FIXTURES.map(m => ({ ...m, sql: `${m.sql}\nCREATE TABLE IF NOT EXISTS seen (n serial, v int4); INSERT INTO seen (v) VALUES (${m.version});` }));
    const r = await migrate(db.sql, tracked, { now: () => 1234 });
    expect(r).toEqual({ applied: [1, 2, 3], ahead: [] });
    for (const row of await db.sql`SELECT v FROM seen ORDER BY n`) order.push(String(row.v));
    expect(order).toEqual(["1", "2", "3"]);
    expect(await recorded(db.sql)).toEqual(tracked.map(m => ({ version: m.version, name: m.name, checksum: checksum(m), applied_at: "1234" })));
    expect(checksum(tracked[0]!)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a second run applies nothing; a new migration applies alone", async () => {
    await using db = await pgEmptyDatabase();
    expect(await migrate(db.sql, FIXTURES.slice(0, 2))).toEqual({ applied: [1, 2], ahead: [] });
    expect(await migrate(db.sql, FIXTURES.slice(0, 2))).toEqual({ applied: [], ahead: [] });
    expect(await migrate(db.sql, FIXTURES)).toEqual({ applied: [3], ahead: [] });
    expect((await recorded(db.sql)).map(r => r.version)).toEqual([1, 2, 3]);
    expect(await table(db.sql, "two")).toBe("two");
  });

  test("a failing statement rolls back the whole run: no table, no record", async () => {
    await using db = await pgEmptyDatabase();
    const broken: Migration[] = [FIXTURES[0]!, { version: 2, name: "0002_two", sql: "CREATE TABLE two (id int4);\nCREATE TABLE two (id int4);" }];
    await expect(migrate(db.sql, broken)).rejects.toThrow("already exists");
    expect(await table(db.sql, "one")).toBeNull();
    expect(await table(db.sql, "two")).toBeNull();
    expect(await table(db.sql, "schema_migrations")).toBeNull();
  });

  test("a migration edited after it was applied refuses the boot, naming it", async () => {
    await using db = await pgEmptyDatabase();
    await migrate(db.sql, FIXTURES.slice(0, 2));
    const edited = [FIXTURES[0]!, { ...FIXTURES[1]!, sql: FIXTURES[1]!.sql + "\n-- edited" }, FIXTURES[2]!];
    await expect(migrate(db.sql, edited)).rejects.toThrow("migration 0002_two was edited after this database applied it");
    // Refused before applying 3.
    expect((await recorded(db.sql)).map(r => r.version)).toEqual([1, 2]);
  });

  test("a list out of order is refused by migrate itself, before touching the database", async () => {
    await using db = await pgEmptyDatabase();
    await expect(migrate(db.sql, [FIXTURES[1]!, FIXTURES[0]!])).rejects.toThrow("version 2 at position 1");
    expect(await table(db.sql, "schema_migrations")).toBeNull();
  });

  test("a pending migration below a recorded one is refused, not applied out of order", async () => {
    await using db = await pgEmptyDatabase();
    await migrate(db.sql, FIXTURES.slice(0, 1));
    // Version 3 recorded without 2 (a branch's database, or a hand edit).
    await db.sql`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (3, '0003_three', ${checksum(FIXTURES[2]!)}, 1)`;
    await expect(migrate(db.sql, FIXTURES)).rejects.toThrow("migration 0002_two is not applied but version 3 is");
    expect(await table(db.sql, "two")).toBeNull();
  });

  test("versions this binary doesn't know are reported, not refused (rolling deploy, N-1)", async () => {
    await using db = await pgEmptyDatabase();
    await migrate(db.sql, FIXTURES);
    await db.sql`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (99, '0099_future', 'x', 1)`;
    expect(await migrate(db.sql, FIXTURES.slice(0, 2))).toEqual({ applied: [], ahead: [3, 99] });
  });

  test("two concurrent boots apply each migration once: the second waits on the lock", async () => {
    await using db = await pgEmptyDatabase();
    const dir = mkdtempSync(join(tmpdir(), "gb-migrate-"));
    const release = join(dir, "go");
    const a = transactionProcess("tests/support/pg_migrate_child.ts", [db.url, "3"], "pg:migrate:applied", release);
    const b = openPg(db.url, { max: 1, applicationName: "gb-migrate-b" });
    try {
      await a.wait("test pause hit: pg:migrate:applied");
      const second = migrate(b, FIXTURES);
      second.catch(() => {}); // asserted below; a failure before then must not surface as an unhandled rejection
      await until(async () => (await db.sql`SELECT 1 FROM pg_stat_activity WHERE datname = ${db.name} AND application_name = 'gb-migrate-b' AND wait_event_type = 'Lock' AND wait_event = 'advisory'`).length > 0, 10_000, "boot B waiting on the advisory lock");
      writeFileSync(release, "");
      expect(await a.proc.exited).toBe(0);
      await a.done;
      expect(JSON.parse(a.output().trim())).toEqual({ applied: [1, 2, 3], ahead: [] });
      expect(await second).toEqual({ applied: [], ahead: [] });
      expect((await recorded(db.sql)).map(r => r.version)).toEqual([1, 2, 3]);
    } finally {
      // A first: B may be waiting on A, and close() waits for B's query.
      await a.stop();
      await b.close({ timeout: 0 });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// #930: 0003 starts every user's IdP clock at the upgrade, unlinked ones included (pg twin of the SQLite open's stamp, db.ts).
describePg("0003_users_idp_checked_at", () => {
  test("stamps every row, with an issuer or without", async () => {
    await using db = await pgEmptyDatabase();
    const v3 = MIGRATIONS.findIndex(m => m.version === 3);
    await migrate(db.sql, MIGRATIONS.slice(0, v3));
    await db.sql`INSERT INTO users (email, created_at, idp_issuer, idp_subject) VALUES ('linked@example.com', 1, 'https://idp.example', 's-1'), ('dev@example.com', 1, NULL, NULL)`;
    const before = Date.now();
    await migrate(db.sql, MIGRATIONS.slice(0, v3 + 1));
    const rows = await db.sql`SELECT email, idp_checked_at FROM users ORDER BY email` as { email: string; idp_checked_at: string | number | null }[];
    expect(Number(rows[0]!.idp_checked_at)).toBeGreaterThanOrEqual(before);
    expect(Number(rows[1]!.idp_checked_at)).toBeGreaterThanOrEqual(before);
  });
});

// #1683 B: 0005 backfills every hosted row's grant expiry from its grant, or the cutover time when cleanup already
// deleted the grant (grant_id has no foreign key); the pg twin of the SQLite open's backfill (db.ts migrateHostedHolds).
describePg("0005_hosted_grant_expiry", () => {
  test("backfills from the row's grant, or the cutover time for a deleted grant", async () => {
    await using db = await pgEmptyDatabase();
    const v5 = MIGRATIONS.findIndex(m => m.version === 5);
    await migrate(db.sql, MIGRATIONS.slice(0, v5));
    const [{ id: user }] = await db.sql`INSERT INTO users (email, created_at) VALUES ('you@example.com', 1) RETURNING id` as { id: string }[];
    await db.sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES ('g-live', ${user}, 7777, '{}'::jsonb)`;
    const [{ id: own }] = await db.sql`INSERT INTO hosted_ownerships (session_id, user_id, client_id, started_at) VALUES ('r1', ${user}, 'c', 1) RETURNING id` as { id: string }[];
    for (const [sid, grant] of [["r1", "g-live"], ["r2", "g-gone"]])
      await db.sql`INSERT INTO hosted_sessions (session_id, ownership_id, user_id, client_id, grant_id, source_session_id, created_at, last_seen_at)
        VALUES (${sid}, ${own}, ${user}, 'c', ${grant}, ${sid}, 1, 1)`;
    const before = Date.now();
    await migrate(db.sql, MIGRATIONS.slice(0, v5 + 1));
    const rows = await db.sql`SELECT session_id, grant_expires_at FROM hosted_sessions ORDER BY session_id` as { session_id: string; grant_expires_at: string }[];
    expect(Number(rows[0]!.grant_expires_at)).toBe(7777);
    expect(Number(rows[1]!.grant_expires_at)).toBeGreaterThanOrEqual(before);
    expect(Number(rows[1]!.grant_expires_at)).toBeLessThanOrEqual(Date.now());
  });
});
