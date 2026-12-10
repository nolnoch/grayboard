// #1736 §4: the picker's probes on Postgres (pg/reach.ts) plan as an index range on their own column, on a seeded,
// analyzed table: the address probe on aliases_address_key, the name probe on idx_aliases_name, the own scope on
// idx_aliases_scope, the boards probe on boards_pkey, and no Seq Scan of aliases or boards. Without
// GRAYBOARD_TEST_PG_URL it skips (tests/support/pg.ts).
import { expect, test } from "bun:test";
import { describePg, pgDatabase } from "../../../../tests/support/pg.ts";
import { reachStatements } from "./reach.ts";
import { makePgTransactions, pgOf } from "./tx.ts";

type Row = Record<string, unknown>;
const viewer = { email: "me@example.com", reachAll: false };

describePg("reach probes' plans (Postgres)", () => {
  test("each probe is its own index range, no sequential scan of aliases or boards", async () => {
    const db = await pgDatabase({ max: 2 });
    try {
      const sql = db.sql;
      await sql`INSERT INTO aliases (address, scope_kind, scope_ref, name, created_at)
        SELECT 'u' || (n % 500) || '@example.com/t' || n, 'person', 'u' || (n % 500) || '@example.com', 't' || n, 0 FROM generate_series(0, 49999) n`;
      await sql`INSERT INTO boards (name, purpose, created_by, created_at) SELECT 'b' || n, '', 'x', 0 FROM generate_series(0, 19999) n`;
      await sql`ANALYZE`;
      const s = makePgTransactions(db.url, { max: 2, applicationName: "gb-test-reach-plan" });
      try {
        const q = pgOf(s.read);
        const plan = async (f: ReturnType<typeof reachStatements.own>) =>
          (await q`EXPLAIN ${f}` as Row[]).map(r => r["QUERY PLAN"] as string).join("\n");
        const own = await plan(reachStatements.own(q, "u7@example.com", "t1", 100));
        expect(own).toContain("idx_aliases_scope");
        const address = await plan(reachStatements.address(q, viewer, "u7@", 100));
        expect(address).toContain("aliases_address_key");
        const name = await plan(reachStatements.name(q, viewer, "t12", 100));
        expect(name).toContain("idx_aliases_name");
        const boards = await plan(reachStatements.boards(q, viewer, "b1", 100));
        expect(boards).toContain("boards_pkey");
        for (const p of [own, address, name, boards]) expect(p).not.toMatch(/Seq Scan on (aliases|boards)\b/);
      } finally {
        await s.close();
      }
    } finally {
      await db[Symbol.asyncDispose]();
    }
  });
});
