// #1736 §4: core/reach.ts with no predicate (local mode: every handle and board is the single user's), its plans, and
// rankReach. The server's predicate is reach.contract.ts's, its plans reach_plan.test.ts's.
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { closestNames } from "./bindings.ts";
import { aliasByIdIn, aliasPrefixProbes, postableBoards, rankReach, REACH_SQL, suggestCutoff, suggestPrefixes, type ReachRow } from "./reach.ts";
import { initCoreSchema } from "./schema.ts";

let db: Database;
const alias = (name: string, seen: number | null = null) =>
  db.run("INSERT INTO aliases (address, scope_kind, name, created_at, last_seen) VALUES (?, 'person', ?, 0, ?)", [name, name, seen]);

beforeEach(() => {
  db = new Database(":memory:");
  initCoreSchema(db);
  for (const n of ["be", "beta", "fe", "fe-2", "sim"]) alias(n);
  for (const [b, archived] of [["e2e", null], ["eng", null], ["gone", 5]] as const) {
    db.run("INSERT INTO boards (name, purpose, created_by, created_at, archived_at) VALUES (?, 'p', 'x', 0, ?)", [b, archived]);
  }
});

const names = (rows: { address?: string; name: string }[]) => rows.map(r => r.name);

test("local probes: a prefix of two or more matches every name, each once; a shorter one matches nothing", () => {
  expect(names(aliasPrefixProbes(db, { prefix: "be", limit: 10 }))).toEqual(["be", "beta"]);
  expect(names(aliasPrefixProbes(db, { prefix: "fe", limit: 1 }))).toEqual(["fe"]);
  expect(aliasPrefixProbes(db, { prefix: "b", limit: 10 })).toEqual([]);
  expect(aliasPrefixProbes(db, { prefix: "", limit: 10 })).toEqual([]);
  // The range is "starts with": a byte past the prefix, the highest code point included, still matches.
  alias("be\u{10FFFE}");
  expect(names(aliasPrefixProbes(db, { prefix: "be", limit: 10 }))).toContain("be\u{10FFFE}");
  expect(aliasPrefixProbes(db, { prefix: "bf", limit: 10 })).toEqual([]);
});

test("local byId and boards: no predicate, archived boards left out", () => {
  const sim = aliasPrefixProbes(db, { prefix: "si", limit: 1 })[0]!;
  expect(aliasByIdIn(db, sim.id)).toEqual(sim);
  expect(aliasByIdIn(db, 9_999)).toBeUndefined();
  expect(postableBoards(db, { prefix: "", limit: 10 }).map(b => b.name)).toEqual(["e2e", "eng"]);
  expect(postableBoards(db, { prefix: "en", limit: 10 })).toEqual([{ name: "eng", purpose: "p", scope: null }]);
  expect(postableBoards(db, { prefix: "e", limit: 1 }).map(b => b.name)).toEqual(["e2e"]);
});

test("each probe is one index range that sorts nothing", () => {
  const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ $own: "", $lo: "", $hi: "", $n: 1, $id: 1 } as never)
    .map(r => (r as { detail: string }).detail);
  const cases: [string, RegExp][] = [
    [REACH_SQL.own, /^SEARCH a USING INDEX idx_aliases_scope \(scope_ref=\? AND name>\? AND name<\?\)$/],
    [REACH_SQL.address(), /^SEARCH a USING INDEX sqlite_autoindex_aliases_1 \(address>\? AND address<\?\)$/],
    [REACH_SQL.name(), /^SEARCH a USING INDEX idx_aliases_name \(name>\? AND name<\?\)$/],
    [REACH_SQL.byId(), /^SEARCH a USING INTEGER PRIMARY KEY \(rowid=\?\)$/],
    [REACH_SQL.boards(), /^SEARCH b USING INDEX sqlite_autoindex_boards_1 \(name>\? AND name<\?\)$/],
  ];
  for (const [sql, want] of cases) expect(plan(sql)).toEqual([expect.stringMatching(want)]);
});

test("rankReach: own scope, then online, then last_seen descending (never seen last), then address; cut to limit", () => {
  const row = (address: string, scope_ref: string | null, last_seen: number | null, id = 0): ReachRow =>
    ({ id, address, scope_kind: "person", scope_ref, name: address.split("/").pop()!, last_seen });
  const rows = [
    row("b@example.com/z", "b@example.com", null), row("b@example.com/y", "b@example.com", 5), row("b@example.com/x", "b@example.com", 9),
    row("b@example.com/w", "b@example.com", null), row("a@example.com/q", "a@example.com", null), row("b@example.com/on", "b@example.com", 1),
  ];
  const online = (a: string) => a === "b@example.com/on";
  expect(rankReach(rows, { own: "a@example.com", online, limit: 10 }).map(r => r.address)).toEqual([
    "a@example.com/q", "b@example.com/on", "b@example.com/x", "b@example.com/y", "b@example.com/w", "b@example.com/z",
  ]);
  expect(rankReach(rows, { own: null, online, limit: 2 }).map(r => r.address)).toEqual(["b@example.com/on", "b@example.com/x"]);
});

test("did-you-mean: the own scope whole, then the handle's and its name part's first two characters, each once", () => {
  expect(suggestPrefixes("deplyo")).toEqual(["", "de"]);
  expect(suggestPrefixes("eng/reviw")).toEqual(["", "en", "re"]);
  expect(suggestPrefixes("a@x.io/fe")).toEqual(["", "a@", "fe"]);
  expect(suggestPrefixes("x")).toEqual([""]);
  expect(suggestPrefixes("eng/r")).toEqual(["", "en"]);
});

test("did-you-mean: the cutoff is max(2, ⌊len/4⌋), and closestNames without one is unchanged", () => {
  expect([1, 7, 8, 11, 12].map(n => suggestCutoff("x".repeat(n)))).toEqual([2, 2, 2, 2, 3]);
  const known = ["deploy", "review", "dep", "deploy-2"];
  expect(closestNames("deplyo", known, 5, suggestCutoff("deplyo"))).toEqual(["deploy"]);
  expect(closestNames("deplyo", known)).toEqual(["deploy", "dep", "deploy-2", "review"]);
});
