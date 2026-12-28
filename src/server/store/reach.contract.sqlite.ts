// The SQLite store as a reach-contract backend (reach.contract.ts), registered by db.test.ts: the Repo's aliases and
// boards groups, with the harness's fixture statements on its connection.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db.ts";
import { scratchDbPath } from "../../../tests/support/scratch_db.ts";
import type { ReachBackend, ReachHarness } from "./reach.contract.ts";
import { sqliteOf } from "./tx.ts";

export const sqliteReachBackend: ReachBackend = {
  kind: "sqlite",
  async open(): Promise<ReachHarness> {
    const { repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
    return {
      aliases: repo.aliases,
      boards: repo.boards,
      read: repo.read,
      exec: sql => repo.write(async tx => { sqliteOf(tx).run(sql); }),
      close: () => repo.close(),
    };
  },
};
