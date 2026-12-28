// #1736 §4: the picker's probes with the server's reach predicate (db.ts REACH_ALIAS_SQL, REACH_BOARD_SQL) on a server
// database as openDatabase leaves it. Each probe's outer row comes from its own index range, sorted by it; every
// predicate subquery is a keyed lookup, never a SCAN of a table. The Postgres plans are pg/reach.pg.test.ts's.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, reachAliasFilter, reachBoardFilter } from "../db.ts";
import { REACH_SQL, type SqlFilter } from "../../core/reach.ts";
import { scratchDbPath } from "../../../tests/support/scratch_db.ts";
import { sqliteOf } from "./tx.ts";

const viewer = { email: "me@example.com", reachAll: false };

const plan = (sql: string, where: SqlFilter) => {
  const { repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
  try {
    return sqliteOf(repo.read).prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ $lo: "a", $hi: "b", $n: 1, $id: 1, ...where.args } as never)
      .map(r => (r as { detail: string }).detail);
  } finally { void repo.close(); }
};

const cases: [string, string, SqlFilter, RegExp][] = [
  ["address", REACH_SQL.address(reachAliasFilter(viewer)), reachAliasFilter(viewer), /^SEARCH a USING INDEX sqlite_autoindex_aliases_1 \(address>\? AND address<\?\)$/],
  ["name", REACH_SQL.name(reachAliasFilter(viewer)), reachAliasFilter(viewer), /^SEARCH a USING INDEX idx_aliases_name \(name>\? AND name<\?\)$/],
  ["byId", REACH_SQL.byId(reachAliasFilter(viewer)), reachAliasFilter(viewer), /^SEARCH a USING INTEGER PRIMARY KEY \(rowid=\?\)$/],
  ["boards", REACH_SQL.boards(reachBoardFilter(viewer)), reachBoardFilter(viewer), /^SEARCH b USING INDEX sqlite_autoindex_boards_1 \(name>\? AND name<\?\)$/],
];

for (const [name, sql, where, outer] of cases) {
  test(`${name}: its own index range, sorted by it, every subquery a keyed lookup`, () => {
    const lines = plan(sql, where);
    expect(lines[0]).toMatch(outer);
    expect(lines.filter(l => /^SCAN /.test(l) && !/^SCAN CONSTANT ROW/.test(l))).toEqual([]);
    expect(lines.filter(l => l.includes("TEMP B-TREE"))).toEqual([]);
    // A service's invoke binding is found from the viewer's side (idx_role_bindings_scoped), never by walking the
    // service's holders (idx_role_bindings_scope), as INVOKE_BINDING_SQL pins it.
    expect(lines.filter(l => l.includes("idx_role_bindings_scope "))).toEqual([]);
    expect(lines.filter(l => l.includes("idx_role_bindings_scoped"))).toHaveLength(2);
  });
}
