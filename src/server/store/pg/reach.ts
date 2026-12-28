// The picker's probes on Postgres (#1736 §4): core/reach.ts's statements and db.ts's reach predicate (REACH_ALIAS_SQL,
// REACH_BOARD_SQL), restated, since no module here may reach db.ts at runtime (pg/isolation.test.ts). core/reach.ts is
// imported for its pure helpers. What differs from SQLite: $all is a boolean, and the planner picks the index for each
// range on its own; reach.pg.test.ts asserts it does, on a seeded table.
import { mergeReach, prefixRange, REACH_MIN_PREFIX, type PostableBoard, type Reacher, type ReachRow } from "../../../core/reach.ts";
import { HUMAN_NAME } from "../../../shared/addressing.ts";
import { int8, int8OrNull } from "./sql.ts";
import type { PgFragment, PgSql } from "./tx.ts";

type Row = Record<string, unknown>;
const toReach = (r: Row): ReachRow => ({
  id: int8(r.id), address: r.address as string, scope_kind: r.scope_kind as ReachRow["scope_kind"], scope_ref: r.scope_ref as string | null,
  name: r.name as string, last_seen: int8OrNull(r.last_seen),
});
const cols = (sql: PgSql) => sql.fragment`a.id, a.address, a.scope_kind, a.scope_ref, a.name, a.last_seen`;

// db.ts REACH_MEMBER_SQL: the viewer is a member of the unarchived team named `team`.
const member = (sql: PgSql, v: Reacher, team: PgFragment) => sql.fragment`EXISTS (SELECT 1 FROM users me JOIN team_members m ON m.user_id = me.id
    JOIN teams t ON t.id = m.team_id AND t.archived_at IS NULL WHERE me.email = ${v.email} AND t.name = ${team})`;
// db.ts REACH_INVOKE_SQL: INVOKE_BINDING_SQL's two arms, the team unarchived.
const invoke = (sql: PgSql, v: Reacher, service: PgFragment) => sql.fragment`(EXISTS (SELECT 1 FROM principals h
    JOIN principals s ON s.name = ${service} AND s.kind = 'service'
    JOIN role_bindings b ON b.principal_id = h.id AND b.role = 'service_invoke' AND b.scope_id = s.id
    WHERE h.name = ${v.email} AND h.kind = 'user')
  OR EXISTS (SELECT 1 FROM principals h JOIN team_members tm ON tm.user_id = h.user_id
    JOIN teams t ON t.id = tm.team_id AND t.archived_at IS NULL
    JOIN principals pt ON pt.team_id = tm.team_id AND pt.kind = 'team'
    JOIN principals s ON s.name = ${service} AND s.kind = 'service'
    JOIN role_bindings b ON b.principal_id = pt.id AND b.role = 'service_invoke' AND b.scope_id = s.id
    WHERE h.name = ${v.email} AND h.kind = 'user'))`;

// db.ts REACH_ALIAS_SQL over alias row `a`.
export function reachAliasPredicate(sql: PgSql, v: Reacher): PgFragment {
  const ref = sql.fragment`a.scope_ref`;
  const notHuman = sql.fragment`(a.name <> ${HUMAN_NAME} OR ${v.reachAll}::boolean)`;
  return sql.fragment`CASE a.scope_kind
    WHEN 'person' THEN a.name <> ${HUMAN_NAME} OR a.scope_ref = ${v.email} OR ${v.reachAll}::boolean
      OR EXISTS (SELECT 1 FROM users me JOIN team_members ta ON ta.user_id = me.id
        JOIN teams t ON t.id = ta.team_id AND t.archived_at IS NULL
        JOIN users u ON u.email = a.scope_ref JOIN team_members tb ON tb.team_id = ta.team_id AND tb.user_id = u.id
        WHERE me.email = ${v.email})
    WHEN 'team' THEN ${notHuman} AND ${member(sql, v, ref)}
    WHEN 'service' THEN ${notHuman} AND ${invoke(sql, v, ref)}
    ELSE false END`;
}

// db.ts REACH_BOARD_SQL over board row `b`.
const boardPredicate = (sql: PgSql, v: Reacher) => sql.fragment`b.scope IS NULL
    OR substr(b.scope, 1, 5) = 'team:' AND ${member(sql, v, sql.fragment`substr(b.scope, 6)`)}
    OR substr(b.scope, 1, 8) = 'service:' AND ${invoke(sql, v, sql.fragment`substr(b.scope, 9)`)}`;

// core REACH_SQL's statements, exported for the plan test.
export const reachStatements = {
  own: (sql: PgSql, own: string, prefix: string, limit: number) => {
    const { lo, hi } = prefixRange(prefix);
    return sql.fragment`SELECT ${cols(sql)} FROM aliases a WHERE a.scope_ref = ${own} AND a.scope_kind = 'person'
      AND a.name >= ${lo} AND a.name < ${hi} ORDER BY a.name LIMIT ${limit}`;
  },
  address: (sql: PgSql, v: Reacher, prefix: string, limit: number) => {
    const { lo, hi } = prefixRange(prefix);
    return sql.fragment`SELECT ${cols(sql)} FROM aliases a WHERE a.address >= ${lo} AND a.address < ${hi}
      AND (${reachAliasPredicate(sql, v)}) ORDER BY a.address LIMIT ${limit}`;
  },
  name: (sql: PgSql, v: Reacher, prefix: string, limit: number) => {
    const { lo, hi } = prefixRange(prefix);
    return sql.fragment`SELECT ${cols(sql)} FROM aliases a WHERE a.name >= ${lo} AND a.name < ${hi}
      AND (${reachAliasPredicate(sql, v)}) ORDER BY a.name LIMIT ${limit}`;
  },
  boards: (sql: PgSql, v: Reacher, prefix: string, limit: number) => {
    const { lo, hi } = prefixRange(prefix);
    return sql.fragment`SELECT b.name, b.purpose, b.scope FROM boards b
      WHERE b.name >= ${lo} AND b.name < ${hi} AND b.archived_at IS NULL AND (${boardPredicate(sql, v)}) ORDER BY b.name LIMIT ${limit}`;
  },
};

// AliasesStore.reachable: core aliasPrefixProbes with the reach predicate.
export async function pgReachable(sql: PgSql, q: { prefix: string; viewer: Reacher; limit: number }): Promise<ReachRow[]> {
  const lists: ReachRow[][] = [(await sql`${reachStatements.own(sql, q.viewer.email, q.prefix, q.limit)}`).map(toReach)];
  if (q.prefix.length >= REACH_MIN_PREFIX) {
    lists.push((await sql`${reachStatements.address(sql, q.viewer, q.prefix, q.limit)}`).map(toReach));
    lists.push((await sql`${reachStatements.name(sql, q.viewer, q.prefix, q.limit)}`).map(toReach));
  }
  return mergeReach(lists);
}

export async function pgReachableById(sql: PgSql, id: number, v: Reacher): Promise<ReachRow | undefined> {
  const [r] = await sql`SELECT ${cols(sql)} FROM aliases a WHERE a.id = ${id} AND (${reachAliasPredicate(sql, v)})`;
  return r ? toReach(r) : undefined;
}

export async function pgPostable(sql: PgSql, q: { prefix: string; viewer: Reacher; limit: number }): Promise<PostableBoard[]> {
  return (await sql`${reachStatements.boards(sql, q.viewer, q.prefix, q.limit)}`)
    .map((r: Row) => ({ name: r.name as string, purpose: r.purpose as string, scope: r.scope as string | null }));
}
