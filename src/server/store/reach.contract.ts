// The picker's reach contract (#1736 §4): AliasesStore.reachable and reachableById, and BoardsStore.postable, over a
// seeded org, written once so both stores run the same rows. Not a *.test.ts file: db.test.ts registers it for SQLite
// (reach.contract.sqlite.ts) and pg/reach.contract.pg.test.ts for Postgres. Each probe's plan is a backend's own test
// (reach_plan.test.ts, pg/reach.pg.test.ts); the consistency check against prepareSend is the application's
// (tests/integration/slack_reach.test.ts).
//
// The seeded org (ORG): me shares the unarchived team eng with mate, and only the archived team old with far; ops is
// far's alone. Services: build, invoked by me directly; deploy, through eng; archsvc, only through old; secret, by
// nobody. Fixture writes are plain SQL both backends run as written.
import { expect, test } from "bun:test";
import type { Reacher } from "../../core/reach.ts";
import type { AliasesStore } from "./aliases.ts";
import type { BoardsStore } from "./boards.ts";
import type { Read } from "./tx_base.ts";

export type ReachHarness = {
  aliases: AliasesStore;
  boards: BoardsStore;
  read: Read;
  // One fixture statement, run as written in its own transaction.
  exec(sql: string): Promise<void>;
  close(): void | Promise<void>;
};

export type ReachBackend = { kind: "sqlite" | "postgres"; open(): Promise<ReachHarness> };

const ME = "me@example.com", MATE = "mate@example.com", FAR = "far@example.com";
const me: Reacher = { email: ME, reachAll: false };
const meAll: Reacher = { email: ME, reachAll: true };

const user = (email: string) => `(SELECT id FROM users WHERE email = '${email}')`;
const principal = (name: string) => `(SELECT id FROM principals WHERE name = '${name}')`;
const team = (name: string) => `(SELECT id FROM teams WHERE name = '${name}')`;

const ORG: string[] = [
  ...[ME, MATE, FAR, "build", "deploy", "archsvc", "secret"].map(e => `INSERT INTO users (email, created_at) VALUES ('${e}', 0)`),
  ...[ME, MATE, FAR].map(e => `INSERT INTO principals (kind, name, user_id, created_at) VALUES ('user', '${e}', ${user(e)}, 0)`),
  ...["build", "deploy", "archsvc", "secret"].map(s => `INSERT INTO principals (kind, name, user_id, created_at) VALUES ('service', '${s}', ${user(s)}, 0)`),
  ...[["eng", ME], ["old", ME], ["ops", FAR]].map(([t, by]) => `INSERT INTO teams (name, created_by, created_at) VALUES ('${t}', ${user(by!)}, 0)`),
  `UPDATE teams SET archived_at = 1 WHERE name = 'old'`,
  ...["eng", "old", "ops"].map(t => `INSERT INTO principals (kind, name, team_id, created_at) VALUES ('team', '${t}', ${team(t)}, 0)`),
  ...[["eng", ME], ["eng", MATE], ["old", ME], ["old", FAR], ["ops", FAR]]
    .map(([t, u]) => `INSERT INTO team_members (team_id, user_id, joined_at) VALUES (${team(t!)}, ${user(u!)}, 0)`),
  ...[[ME, "build"], ["eng", "deploy"], ["old", "archsvc"]]
    .map(([p, s]) => `INSERT INTO role_bindings (principal_id, role, scope_id, granted_at) VALUES (${principal(p!)}, 'service_invoke', ${principal(s!)}, 0)`),
  ...[
    ["person", ME, "fe", 50], ["person", ME, "human", 10], ["person", MATE, "fe", 40], ["person", MATE, "human", null],
    ["person", MATE, "me-tool", null], ["person", FAR, "fe", 30], ["person", FAR, "human", null],
    ["team", "eng", "fe", 20], ["team", "eng", "human", null], ["team", "old", "fe", null], ["team", "ops", "fe", null],
    ["service", "build", "fe", null], ["service", "build", "human", null], ["service", "deploy", "fe", null],
    ["service", "archsvc", "fe", null], ["service", "secret", "fe", null],
  ].map(([k, ref, n, seen]) => `INSERT INTO aliases (address, scope_kind, scope_ref, name, created_at, last_seen) VALUES ('${ref}/${n}', '${k}', '${ref}', '${n}', 0, ${seen ?? "NULL"})`),
  ...[
    ["general", null, null], ["team-eng", "team:eng", null], ["team-old", "team:old", null], ["team-ops", "team:ops", null],
    ["svc-build", "service:build", null], ["svc-deploy", "service:deploy", null], ["svc-arch", "service:archsvc", null],
    ["svc-secret", "service:secret", null], ["gone", null, 5],
  ].map(([b, scope, archived]) => `INSERT INTO boards (name, purpose, scope, created_by, created_at, archived_at) VALUES ('${b}', 'p', ${scope === null ? "NULL" : `'${scope}'`}, 'x', 0, ${archived ?? "NULL"})`),
];

export function reachContract(backend: ReachBackend): void {
  const it = (name: string, fn: (h: ReachHarness) => Promise<void>) => test(name, async () => {
    const h = await backend.open();
    try {
      for (const s of ORG) await h.exec(s);
      await fn(h);
    } finally { await h.close(); }
  });
  const reach = async (h: ReachHarness, prefix: string, v = me, limit = 100) =>
    (await h.aliases.reachable(h.read, { prefix, viewer: v, limit })).map(r => r.address).sort();
  const postable = async (h: ReachHarness, prefix: string, v = me, limit = 100) =>
    (await h.boards.postable(h.read, { prefix, viewer: v, limit })).map(b => b.name);

  // R1.
  it("an empty or one-character prefix probes only the viewer's own scope, its human included", async h => {
    expect(await reach(h, "")).toEqual([`${ME}/fe`, `${ME}/human`]);
    expect(await reach(h, "f")).toEqual([`${ME}/fe`]);
    expect(await reach(h, "e")).toEqual([]);
  });

  // R2.
  it("a name prefix reaches person names, member teams' and invokable services', never a hidden scope's", async h => {
    expect(await reach(h, "fe")).toEqual([`build/fe`, `deploy/fe`, `eng/fe`, `${FAR}/fe`, `${MATE}/fe`, `${ME}/fe`]);
  });

  // R3.
  it("another user's human only through a shared unarchived team; a team's or service's human never; reachAll admits each", async h => {
    expect(await reach(h, "human")).toEqual([`${MATE}/human`, `${ME}/human`]);
    expect(await reach(h, "hu", meAll)).toEqual([`build/human`, `eng/human`, `${FAR}/human`, `${MATE}/human`, `${ME}/human`]);
  });

  // R4.
  it("an address prefix ranges over addresses with the same predicate", async h => {
    expect(await reach(h, "eng/")).toEqual([`eng/fe`]);
    expect(await reach(h, "ops/")).toEqual([]);
    expect(await reach(h, "old/")).toEqual([]);
    expect(await reach(h, "build/")).toEqual([`build/fe`]);
    expect(await reach(h, "secret/")).toEqual([]);
    expect(await reach(h, "archsvc/")).toEqual([]);
    // "me" is an address prefix of me's names and a name prefix of mate's me-tool.
    expect(await reach(h, "me")).toEqual([`${MATE}/me-tool`, `${ME}/fe`, `${ME}/human`]);
  });

  // R5.
  it("rows come once each, with their columns as numbers or null", async h => {
    const rows = await h.aliases.reachable(h.read, { prefix: "fe", viewer: me, limit: 100 });
    expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
    const mine = rows.find(r => r.address === `${ME}/fe`)!;
    expect(mine).toEqual({ id: expect.any(Number), address: `${ME}/fe`, scope_kind: "person", scope_ref: ME, name: "fe", last_seen: 50 });
    expect(rows.find(r => r.address === "deploy/fe")!.last_seen).toBeNull();
  });

  // R6.
  it("each probe stops at limit", async h => {
    for (let i = 0; i < 5; i++) await h.exec(`INSERT INTO aliases (address, scope_kind, scope_ref, name, created_at) VALUES ('${MATE}/lim-${i}', 'person', '${MATE}', 'lim-${i}', 0)`);
    expect(await reach(h, "lim", me, 2)).toEqual([`${MATE}/lim-0`, `${MATE}/lim-1`]);
    // The own probe and the name probe each return up to limit; merged, at most 3 x limit.
    expect((await h.aliases.reachable(h.read, { prefix: "fe", viewer: me, limit: 1 })).length).toBeLessThanOrEqual(3);
  });

  // R7.
  it("reachableById admits only what the predicate admits; an unknown id and a hidden one read alike", async h => {
    const all = await h.aliases.reachable(h.read, { prefix: "fe", viewer: meAll, limit: 100 });
    const id = async (address: string) => (await h.aliases.reachable(h.read, { prefix: address.slice(0, 4), viewer: meAll, limit: 100 }))
      .find(r => r.address === address)?.id;
    const engFe = all.find(r => r.address === "eng/fe")!;
    expect(await h.aliases.reachableById(h.read, engFe.id, me)).toEqual(engFe);
    const farHuman = (await id(`${FAR}/human`))!;
    expect(await h.aliases.reachableById(h.read, farHuman, me)).toBeUndefined();
    expect((await h.aliases.reachableById(h.read, farHuman, meAll))?.address).toBe(`${FAR}/human`);
    // ops/fe is hidden from me with or without reachAll; its id reads as an unknown one.
    expect(await reach(h, "ops/", meAll)).toEqual([]);
    expect(await h.aliases.reachableById(h.read, 9_999_999, me)).toBeUndefined();
  });

  // R8.
  it("a membership revoke, a grant revoke and a team's archival each hide what they granted", async h => {
    await h.exec(`DELETE FROM role_bindings WHERE principal_id = ${principal(ME)} AND scope_id = ${principal("build")}`);
    expect(await reach(h, "fe")).not.toContain("build/fe");
    expect(await postable(h, "svc-")).toEqual(["svc-deploy"]);
    await h.exec(`UPDATE teams SET archived_at = 2 WHERE name = 'eng'`);
    expect(await reach(h, "fe")).toEqual([`${FAR}/fe`, `${MATE}/fe`, `${ME}/fe`]);
    expect(await reach(h, "human")).toEqual([`${ME}/human`]);
    expect(await postable(h, "")).toEqual(["general"]);
    await h.exec(`UPDATE teams SET archived_at = NULL WHERE name = 'eng'`);
    await h.exec(`DELETE FROM team_members WHERE team_id = ${team("eng")} AND user_id = ${user(ME)}`);
    expect(await reach(h, "fe")).toEqual([`${FAR}/fe`, `${MATE}/fe`, `${ME}/fe`]);
    expect(await reach(h, "human")).toEqual([`${ME}/human`]);
  });

  // §11: a prefix's %, _ and \ are literal, not LIKE wildcards, on both backends.
  it("a prefix's %, _ and \\ match only themselves", async h => {
    for (const n of ["f_x", "fax", "f%y", "fey", "f\\z"]) {
      await h.exec(`INSERT INTO aliases (address, scope_kind, scope_ref, name, created_at) VALUES ('${MATE}/${n}', 'person', '${MATE}', '${n}', 0)`);
    }
    expect(await reach(h, "f_")).toEqual([`${MATE}/f_x`]);
    expect(await reach(h, "f%")).toEqual([`${MATE}/f%y`]);
    expect(await reach(h, "f\\")).toEqual([`${MATE}/f\\z`]);
    expect(await reach(h, "%")).toEqual([]);
    expect(await reach(h, "__")).toEqual([]);
    expect(await postable(h, "%")).toEqual([]);
    expect(await postable(h, "_")).toEqual([]);
  });

  // R9.
  it("postable: open boards, member teams' and invokable services', unarchived, in name order, at most limit", async h => {
    expect(await postable(h, "")).toEqual(["general", "svc-build", "svc-deploy", "team-eng"]);
    expect(await postable(h, "t")).toEqual(["team-eng"]);
    expect(await postable(h, "s", me, 1)).toEqual(["svc-build"]);
    expect(await postable(h, "go")).toEqual([]);
    expect(await postable(h, "", { email: FAR, reachAll: false })).toEqual(["general", "team-ops"]);
    expect((await h.boards.postable(h.read, { prefix: "gen", viewer: me, limit: 5 }))[0]).toEqual({ name: "general", purpose: "p", scope: null });
  });
}
