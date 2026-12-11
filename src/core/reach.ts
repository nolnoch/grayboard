// What a Slack user may pick (#1736 §4): the bounded, indexed probes behind the bridges' handle and board pickers, the
// `peers` and `boards` lists and did-you-mean. One module for both modes: local mode runs the probes with no scope
// predicate (every handle and board is its single user's), and the server's SQLite store (db.ts) passes the reach
// predicate it owns. The Postgres store (store/pg/aliases.ts, boards.ts) restates the SQL and imports this module for its
// types and pure helpers only, so nothing here may import bun:sqlite at runtime.
//
// No timer bounds a probe; its plan does. Each probe is one index range, ordered by that index, with LIMIT: the own
// scope on idx_aliases_scope (scope_ref, name), an address prefix on the unique address index, a name prefix on
// idx_aliases_name, a board name on the boards primary key. A predicate filters inside the range, so a busy range costs
// its rows, which is why a prefix outside the own scope needs REACH_MIN_PREFIX characters. Addresses, names and board
// names are stored lowercased and compare by bytes (SQLite BINARY, Postgres COLLATE "C"), so the range
// [p, p || U+10FFFF) is exactly "starts with p" and uses the index, where SQLite's LIKE folds case and skips it.
import type { Database } from "bun:sqlite";
import type { ScopeKind } from "./addresses.ts";

// A prefix outside the viewer's own scope shorter than this probes only the own scope (§4): aliases are fleet task names
// that outlive sessions, and one character matches a large share of the table.
export const REACH_MIN_PREFIX = 2;

// An alias a viewer may reach, with what ranking needs.
export type ReachRow = {
  id: number; address: string; scope_kind: ScopeKind; scope_ref: string | null; name: string; last_seen: number | null;
};

// A board a viewer may post to.
export type PostableBoard = { name: string; purpose: string; scope: string | null };

// The viewer a server probe judges for: a linked user's email (their person scope and their `human`), and whether the
// server's human reach is "all" (GRAYBOARD_SLACK_REACH=all, humanRule's reach_all).
export type Reacher = { email: string; reachAll: boolean };

// A predicate over the probe's alias row `a` (or board row `b`), with its named parameters ($name keys). Its text is
// fixed per call site, so the statement cache (core/sqlite.ts) holds one statement per probe and predicate.
export type SqlFilter = { sql: string; args: Record<string, string | number | null> };

// The range of values starting with `prefix`: [lo, hi).
export const prefixRange = (prefix: string): { lo: string; hi: string } => ({ lo: prefix, hi: `${prefix}\u{10FFFF}` });

const COLS = "a.id, a.address, a.scope_kind, a.scope_ref, a.name, a.last_seen";
const and = (where?: SqlFilter) => (where ? ` AND (${where.sql})` : "");

// The three probes' statements, exported for the plan test (reach.test.ts, db.test.ts on the server's predicate).
export const REACH_SQL = {
  // The viewer's own person scope: every name, no predicate (alias.see_person, human.self).
  own: `SELECT ${COLS} FROM aliases a WHERE a.scope_ref = $own AND a.scope_kind = 'person' AND a.name >= $lo AND a.name < $hi ORDER BY a.name LIMIT $n`,
  address: (where?: SqlFilter) => `SELECT ${COLS} FROM aliases a WHERE a.address >= $lo AND a.address < $hi${and(where)} ORDER BY a.address LIMIT $n`,
  name: (where?: SqlFilter) => `SELECT ${COLS} FROM aliases a WHERE a.name >= $lo AND a.name < $hi${and(where)} ORDER BY a.name LIMIT $n`,
  byId: (where?: SqlFilter) => `SELECT ${COLS} FROM aliases a WHERE a.id = $id${and(where)}`,
  boards: (where?: SqlFilter) => `SELECT b.name, b.purpose, b.scope FROM boards b
    WHERE b.name >= $lo AND b.name < $hi AND b.archived_at IS NULL${and(where)} ORDER BY b.name LIMIT $n`,
};

// The probes for `prefix` (already lowercased), merged without duplicates and unranked: at most 3 × limit rows. `own`, a
// person scope's ref, adds the own-scope probe, which runs for any prefix, the empty one included; the address and name
// probes run only for a prefix of REACH_MIN_PREFIX or more. Local mode passes neither `own` nor `where`.
export function aliasPrefixProbes(db: Database, q: { prefix: string; limit: number; own?: string; where?: SqlFilter }): ReachRow[] {
  const { lo, hi } = prefixRange(q.prefix);
  const range = { $lo: lo, $hi: hi, $n: q.limit };
  const filtered = { ...range, ...q.where?.args };
  const lists: ReachRow[][] = [];
  if (q.own !== undefined) lists.push(db.query<ReachRow, [Record<string, string | number>]>(REACH_SQL.own).all({ ...range, $own: q.own }));
  if (q.prefix.length >= REACH_MIN_PREFIX) {
    lists.push(db.query<ReachRow, [Record<string, string | number | null>]>(REACH_SQL.address(q.where)).all(filtered));
    lists.push(db.query<ReachRow, [Record<string, string | number | null>]>(REACH_SQL.name(q.where)).all(filtered));
  }
  return mergeReach(lists);
}

// The alias with this id, when `where` admits it: an `alias:<id>` a picker returned resolves only through the
// predicate the picker listed it by, so an unknown id and a hidden one read alike (#348).
export function aliasByIdIn(db: Database, id: number, where?: SqlFilter): ReachRow | undefined {
  return db.query<ReachRow, [Record<string, string | number | null>]>(REACH_SQL.byId(where)).get({ $id: id, ...where?.args }) ?? undefined;
}

// Unarchived boards whose name starts with `prefix`, in name order, at most `limit`. Bounded for any prefix, one
// character included: the primary key's order is the result's.
export function postableBoards(db: Database, q: { prefix: string; limit: number; where?: SqlFilter }): PostableBoard[] {
  const { lo, hi } = prefixRange(q.prefix);
  return db.query<PostableBoard, [Record<string, string | number | null>]>(REACH_SQL.boards(q.where)).all({ $lo: lo, $hi: hi, $n: q.limit, ...q.where?.args });
}

// The probes' lists as one, each id once, first occurrence kept.
export function mergeReach(lists: ReachRow[][]): ReachRow[] {
  const seen = new Set<number>();
  const out: ReachRow[] = [];
  for (const row of lists.flat()) if (!seen.has(row.id)) { seen.add(row.id); out.push(row); }
  return out;
}

// The picker's order (§4): the viewer's own scope first, then online (as peer_list reports it), then last_seen
// descending with never-seen last, then address; cut to `limit`. `own` is the viewer's person scope ref, null in local
// mode.
export function rankReach(rows: ReachRow[], q: { own: string | null; online: (address: string) => boolean; limit: number }): ReachRow[] {
  const key = (r: ReachRow) => ({
    own: q.own !== null && r.scope_kind === "person" && r.scope_ref === q.own ? 0 : 1,
    online: q.online(r.address) ? 0 : 1,
  });
  const keyed = rows.map(r => ({ r, k: key(r) }));
  keyed.sort((x, y) =>
    x.k.own - y.k.own || x.k.online - y.k.online || (y.r.last_seen ?? -1) - (x.r.last_seen ?? -1)
    || (x.r.address < y.r.address ? -1 : x.r.address > y.r.address ? 1 : 0));
  return keyed.slice(0, q.limit).map(x => x.r);
}

// Did-you-mean (§4). Each probe a suggestion makes reads at most this many rows. It is the default per-scope alias cap
// (server/alias_cap.ts), so the own scope's probe reads that scope whole at the default; a server whose cap is raised past
// it can miss a handle in a fuller own scope, as a busy prefix outside it can (the limit §4 accepts).
export const SUGGEST_PROBE_LIMIT = 500;

// The suggestions shown for one unknown handle.
export const SUGGEST_MAX = 5;

// The prefixes did-you-mean probes for a typed handle (lowercased): "" (the own scope whole; local mode, which has no
// own-scope probe, reads nothing for it), then the first REACH_MIN_PREFIX characters of the handle and of its name part
// (after the last "/"), each once. A typo in those characters misses outside the own scope: the limit §4 accepts.
export function suggestPrefixes(typed: string): string[] {
  const name = typed.slice(typed.lastIndexOf("/") + 1);
  return [...new Set(["", typed.slice(0, REACH_MIN_PREFIX), name.slice(0, REACH_MIN_PREFIX)])].filter(p => p === "" || p.length >= REACH_MIN_PREFIX);
}

// How far a suggestion may be from what was typed, in edits: max(2, ⌊len/4⌋).
export const suggestCutoff = (typed: string): number => Math.max(2, Math.floor(typed.length / 4));
