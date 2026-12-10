// #1736 §4: the reach contract (reach.contract.ts) on Postgres: the same rows SQLite runs from db.test.ts, over
// makePgAliases and makePgBoards. Each row gets its own database. Without GRAYBOARD_TEST_PG_URL it skips
// (tests/support/pg.ts).
import { describePg, pgDatabase } from "../../../../tests/support/pg.ts";
import { reachContract, type ReachBackend, type ReachHarness } from "../reach.contract.ts";
import { makePgAliases } from "./aliases.ts";
import { makePgBoards } from "./boards.ts";
import { makePgTransactions } from "./tx.ts";

const pgReachBackend: ReachBackend = {
  kind: "postgres",
  async open(): Promise<ReachHarness> {
    const db = await pgDatabase({ max: 2 });
    const s = makePgTransactions(db.url, { max: 4, applicationName: "gb-test-reach" });
    return {
      aliases: makePgAliases({ clock: () => 0 }),
      boards: makePgBoards({ clock: () => 0 }),
      read: s.read,
      async exec(text) { await db.sql.unsafe(text); },
      async close() {
        await s.close();
        await db[Symbol.asyncDispose]();
      },
    };
  },
};

describePg("reach contract (Postgres)", () => reachContract(pgReachBackend));
