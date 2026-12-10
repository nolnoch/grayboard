// #1698 §11.12: actor team races on Postgres, through a hosted server (hostedServer on a makePgRepo whose pool is
// labelled gb-test-b) and a second transaction store on its database (side a), in T-P12's shape (tests/support/pg_race.ts
// raceRequest): A runs the server's own store calls over its Repo on A's Tx and holds its transaction open, B is a
// request, and the race waits until B is blocked on a lock or done. What orders each pair:
// - an actor's post and its removal: the post's gate reads the actor's membership row FOR KEY SHARE (actorTeams.lockMember),
//   which the removal's DELETE waits on;
// - an invitation's answers (accept, withdraw, the void an inviter's removal writes): one conditional UPDATE each
//   (decideInvitation, settleInvitations), so the second waits on the row and then finds it decided;
// - two creates under GRAYBOARD_TEAMS_PER_SERVICE: activeCreatedBy's per-service advisory lock.
// The end state is asserted before `waited`, so a race whose lock is gone fails on what it broke, not on a timeout.
// Without GRAYBOARD_TEST_PG_URL they skip.
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { postGateOn, serverPost } from "../../src/server/board_post.ts";
import { makePgRepo } from "../../src/server/pg_repo.ts";
import { DEFAULT_ACTOR_TEAM_LIMITS, type ActorTeamLimits } from "../../src/server/store/actor_teams.ts";
import { NO_MEMBER_AUTHORITY } from "../../src/server/store/identity.ts";
import { makePgTransactions } from "../../src/server/store/pg/tx.ts";
import type { Tx } from "../../src/server/store/tx_base.ts";
import { HostedSession } from "../support/hosted_session.ts";
import { hostedServer } from "../support/hosted_oauth.ts";
import { describePg, pgDatabase } from "../support/pg.ts";
import { blockedOrSettled, committed, gate, outcome, raceRequest, settle, type Settled } from "../support/pg_race.ts";
import { serviceRun } from "../support/service_token.ts";

// Above the pool's 5 s lock_timeout (pg/tx.ts), so a wait a broken lock leaves fails 55P03 or 40P01, not on Bun's timeout.
setDefaultTimeout(30_000);

const A = "alice@example.com", B = "bob@example.com";
type Row = Record<string, unknown>;
type Agent = HostedSession & { id: string; address: string };

// A hosted server on a fresh database, its pool on side b, and store A (side a) on it; ingest's run token (alice owns
// ingest). `agent(label)`: an ingest agent session bound as ingest/<label>.
async function world(limits: Partial<ActorTeamLimits> = {}) {
  const db = await pgDatabase({ max: 2 });
  const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
  const repo = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-b", max: 4 });
  const srv = await hostedServer({ admins: ["root@example.com"], actorTeams: { ...DEFAULT_ACTOR_TEAM_LIMITS, ...limits } }, A, undefined, { repo })
    .catch(async e => { await repo.close(); throw e; });
  const a = makePgTransactions(db.url, { max: 2, applicationName: "gb-test-a" });
  const sessions: HostedSession[] = [];
  const run = await serviceRun(srv);
  const tokens = { [A]: await srv.login(A), [B]: await srv.login(B) };
  const agent = async (label: string): Promise<Agent> => {
    const h = new HostedSession(`${srv.base}/mcp`, run.token, label, { delivery: false, actor: label });
    sessions.push(h);
    await h.connect();
    return Object.assign(h, { id: (await h.call<{ actor: string }>("whoami")).actor, address: `ingest/${label}` });
  };
  return {
    srv, repo: srv.app.repo, sql: db.sql, p: { db, a }, agent,
    api: (email: keyof typeof tokens, method: string, path: string, body?: unknown) => srv.api(tokens[email]!, method, path, body),
    team: (s: HostedSession, op: string, args: Record<string, unknown> = {}) => s.call<Row>("team", { op, team: "squad", ...args }),
    teamId: async () => (await srv.app.repo.teams.findByName(srv.app.repo.read, "squad"))!.id,
    userId: async (email: string) => (await srv.app.repo.users.findByEmail(srv.app.repo.read, email))!.id,
    async [Symbol.asyncDispose]() {
      await Promise.allSettled(sessions.map(s => s.close()));
      try { await a.close(); } finally {
        try { await srv.stop(); } finally { await db[Symbol.asyncDispose](); rmSync(blobDir, { recursive: true, force: true }); }
      }
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

// raceRequest with A's body in two halves straddling B: `first` holds, then `then` runs on the same Tx with its value.
async function raceThen<TA, TT, TB>(w: World, first: (tx: Tx) => Promise<TA>, then: (tx: Tx, held: TA) => Promise<TT>, request: () => Promise<TB>):
  Promise<{ a: Settled<TT>; b: Settled<TB>; waited: boolean; waitEvent: string | null }> {
  const held = gate(), release = gate();
  const a = settle(w.p.a.write(async tx => {
    const v = await first(tx);
    held.open();
    await release.wait;
    return then(tx, v);
  }));
  let b: Promise<Settled<TB>>, waitEvent: string | null;
  try {
    await Promise.race([held.wait, a]);
    let done = false;
    b = settle(request()).finally(() => { done = true; });
    waitEvent = await blockedOrSettled(w.p, () => done);
  } finally {
    release.open();
  }
  return { a: await a, b: await b, waited: waitEvent !== null, waitEvent };
}

const textOf = (r: CallToolResult) => r.content?.find(c => c.type === "text")?.text;
const postsOn = async (w: World, board: string) => (await w.sql`SELECT body, author FROM posts WHERE board = ${board} ORDER BY id`) as Row[];
const actorMembers = async (w: World) => ((await w.sql`SELECT actor_id FROM team_actor_members ORDER BY actor_id`) as Row[]).map(r => r.actor_id);
const invitations = async (w: World) => (await w.sql`SELECT u.email, i.decision FROM team_invitations i JOIN users u ON u.id = i.user_id ORDER BY i.id`) as Row[];
const personMembers = async (w: World) => ((await w.sql`SELECT u.email FROM team_members m JOIN users u ON u.id = m.user_id ORDER BY u.email`) as Row[]).map(r => r.email);
// The removal's store call on A's Tx, as `by` (no authority re-check: the race is about the rows, not the gate).
const removeActor = (w: World, teamId: number, actorId: string, by: string) => (tx: Tx) =>
  w.repo.actorTeams.remove(tx, teamId, actorId, { ...NO_MEMBER_AUTHORITY, actor: by });

// Owner agent `own` creates squad and adds agent `mem` of the same service.
async function squad(w: World) {
  const own = await w.agent("own"), mem = await w.agent("mem");
  await w.team(own, "create");
  await w.team(own, "add", { member: `actor:${mem.id}` });
  return { own, mem, teamId: await w.teamId() };
}

describePg("an actor's post against its removal from the team, on Postgres", () => {
  // Mutation: lockMember without FOR KEY SHARE (or postGateOn without the call): B's gate reads the membership past A's
  // uncommitted DELETE and the post lands while the removal is in flight.
  test("a post behind an in-flight removal waits on the membership row, then is refused as a non-member's", async () => {
    await using w = await world();
    const { own, mem, teamId } = await squad(w);
    const r = await raceRequest(w.p, removeActor(w, teamId, mem.id, own.address), () => mem.callRaw("board_post", { board: "squad", body: "late" }));
    committed(r.a);
    const b = outcome(r.b) as CallToolResult;
    expect(b.isError).toBe(true);
    expect(textOf(b)).toBe("error: no such board #squad; see board_list");
    expect(await postsOn(w, "squad")).toEqual([]);
    expect(await actorMembers(w)).toEqual([own.id]);
    expect(r.waited).toBe(true);
  });

  // Mutation: lockMember without FOR KEY SHARE: the removal commits between A's gate and its insert, and A's post
  // lands after the removal it never saw (`waited` false, member at the write false).
  test("a removal behind a post past its gate waits for the post to commit, then removes", async () => {
    await using w = await world();
    const { own, mem, teamId } = await squad(w);
    const access = w.srv.app.application.access;
    const r = await raceThen(w,
      tx => postGateOn(w.repo, access, tx, mem.address, "squad", null),
      async (tx, g) => {
        const { result } = await serverPost(w.repo, access, tx, mem.address, g.board, g.gate, { board: "squad", body: "first" }, { addresses: [mem.address] });
        // Whether the actor was a member when the post was written: a READ COMMITTED read sees a removal committed meanwhile.
        return { post: result.post_id, memberAtWrite: await w.repo.actorTeams.isMember(tx, teamId, mem.id) };
      },
      () => w.team(own, "remove", { member: `actor:${mem.id}` }));
    expect(committed(r.a)).toEqual({ post: expect.any(Number), memberAtWrite: true });
    expect(outcome(r.b)).toMatchObject({ ok: true });
    expect((await postsOn(w, "squad")).map(p => p.body)).toEqual(["first"]);
    expect(await actorMembers(w)).toEqual([own.id]);
    expect(r.waited).toBe(true);
  });

  // #1728 audit item 3. Mutation: archive deleting the memberships before it locks the team's boards: A holds the board
  // (lockForPost), B's archive deletes mem's membership and waits on the board, A's gate waits on that membership, 40P01.
  test("an archive behind a post holding its board waits for the post, then archives", async () => {
    await using w = await world();
    const { own, mem } = await squad(w);
    const access = w.srv.app.application.access;
    const r = await raceThen(w,
      tx => w.repo.boards.lockForPost(tx, "squad"),
      async tx => {
        const g = await postGateOn(w.repo, access, tx, mem.address, "squad", null);
        return (await serverPost(w.repo, access, tx, mem.address, g.board, g.gate, { board: "squad", body: "last" }, { addresses: [mem.address] })).result.post_id;
      },
      () => w.team(own, "archive"));
    expect(committed(r.a)).toEqual(expect.any(Number));
    expect(outcome(r.b)).toMatchObject({ ok: true, actors_removed: 2 });
    expect((await postsOn(w, "squad")).map(p => p.body)).toEqual(["last"]);
    expect(await actorMembers(w)).toEqual([]);
    expect(r.waited).toBe(true);
  });
});

describePg("an invitation's answers against each other and its inviter's removal, on Postgres", () => {
  // own invites bob into squad; alice holds an owner seat too (an accepted owner invitation), so own can be removed.
  async function invited(w: World) {
    const s = await squad(w);
    await w.team(s.own, "add", { member: A, role: "owner" });
    expect((await w.api(A, "POST", "/api/teams/squad/accept")).status).toBe(200);
    expect(await w.team(s.own, "add", { member: B })).toMatchObject({ invited: true });
    const pending = (await w.repo.actorTeams.pending(w.repo.read, s.teamId, await w.userId(B)))!;
    return { ...s, pending };
  }
  // The accept's write on A's Tx: decided, then the membership (team_ops answerInvitation's order).
  const accept = (w: World, teamId: number, id: number, userId: number) => async (tx: Tx) => {
    const d = await w.repo.actorTeams.decideInvitation(tx, id, "accepted", Date.now());
    if (d) await w.repo.teams.addMember(tx, teamId, userId, NO_MEMBER_AUTHORITY);
    return d?.decision ?? null;
  };

  // Mutation: decideInvitation without its `decided_at IS NULL` condition: B's accept overwrites the withdrawal and bob joins.
  test("an accept behind an in-flight withdraw waits on the invitation, then finds nothing pending", async () => {
    await using w = await world();
    const { pending } = await invited(w);
    const r = await raceRequest(w.p, tx => w.repo.actorTeams.decideInvitation(tx, pending.id, "withdrawn", Date.now()), () => w.api(B, "POST", "/api/teams/squad/accept"));
    expect(committed(r.a)).toMatchObject({ decision: "withdrawn" });
    expect(outcome(r.b)).toMatchObject({ status: 404 });
    expect(await invitations(w)).toEqual([{ email: A, decision: "accepted" }, { email: B, decision: "withdrawn" }]);
    expect(await personMembers(w)).toEqual([A]);
    expect(r.waited).toBe(true);
  });

  test("a withdraw behind an in-flight accept waits on the invitation, then finds nothing pending", async () => {
    await using w = await world();
    const { own, pending, teamId } = await invited(w);
    const r = await raceRequest(w.p, accept(w, teamId, pending.id, await w.userId(B)), () => own.callRaw("team", { op: "withdraw", team: "squad", member: B }));
    expect(committed(r.a)).toBe("accepted");
    const b = outcome(r.b) as CallToolResult;
    expect(b.isError).toBe(true);
    expect(await invitations(w)).toEqual([{ email: A, decision: "accepted" }, { email: B, decision: "accepted" }]);
    expect(await personMembers(w)).toEqual([A, B]);
    expect(r.waited).toBe(true);
  });

  // Mutation: remove without voiding the removed actor's invitations: B's accept finds the invitation pending and its
  // inviter's binding gone, and voids it itself (a 409, not the 404 of an invitation the removal already voided).
  test("an accept behind its inviter's in-flight removal waits, then finds the invitation voided", async () => {
    await using w = await world();
    const { own, teamId } = await invited(w);
    const r = await raceRequest(w.p, removeActor(w, teamId, own.id, A), () => w.api(B, "POST", "/api/teams/squad/accept"));
    committed(r.a);
    expect(outcome(r.b)).toMatchObject({ status: 404 });
    expect(await invitations(w)).toEqual([{ email: A, decision: "accepted" }, { email: B, decision: "voided" }]);
    expect(await personMembers(w)).toEqual([A]);
    expect(await actorMembers(w)).toEqual([(await w.repo.actorTeams.members(w.repo.read, teamId))[0]!.actor_id]);
    expect(r.waited).toBe(true);
  });

  // Mutation: decideInvitation without the role lock: the accept (decided, then addMember's role lock) and the removal
  // (role lock, then the invitation FOR UPDATE) deadlock, 40P01.
  test("an inviter's removal between an accept's decision and its membership waits on the role lock, then voids nothing", async () => {
    await using w = await world();
    const { own, mem, pending, teamId } = await invited(w);
    const bob = await w.userId(B);
    // Held between the accept's two steps, as team_ops answerInvitation runs them: decided, then the membership.
    const r = await raceThen(w, tx => w.repo.actorTeams.decideInvitation(tx, pending.id, "accepted", Date.now()),
      async (tx, d) => { await w.repo.teams.addMember(tx, teamId, bob, NO_MEMBER_AUTHORITY); return d?.decision ?? null; },
      () => w.api(A, "POST", "/api/teams/squad/remove", { member: `actor:${own.id}` }));
    expect(committed(r.a)).toBe("accepted");
    expect(outcome(r.b)).toMatchObject({ status: 200 });
    expect(await invitations(w)).toEqual([{ email: A, decision: "accepted" }, { email: B, decision: "accepted" }]);
    expect(await personMembers(w)).toEqual([A, B]);
    expect(await actorMembers(w)).toEqual([mem.id]);
    expect(r.waited).toBe(true);
  });

  // #1728 audit item 4. Mutation: answerInvitation reading inviterHolds before the role lock: B reads alice still an
  // owner past A's uncommitted removal, then waits on the lock and grants bob owner from an inviter already gone.
  test("an accept behind its person inviter's in-flight removal waits on the role lock, then voids the invitation", async () => {
    await using w = await world();
    const { own, teamId } = await invited(w);
    expect((await w.api(A, "POST", "/api/teams/squad/withdraw", { member: B })).status).toBe(200);
    expect(await w.api(A, "POST", "/api/teams/squad/add", { member: B, role: "owner" })).toMatchObject({ status: 200, body: { invited: true } });
    const alice = await w.userId(A);
    const r = await raceRequest(w.p, tx => w.repo.teams.removeMember(tx, teamId, alice, { ...NO_MEMBER_AUTHORITY, actor: own.address }),
      () => w.api(B, "POST", "/api/teams/squad/accept"));
    committed(r.a);
    expect(outcome(r.b)).toMatchObject({ status: 409, body: { message: "the invitation's sender no longer owns this team" } });
    expect((await invitations(w)).at(-1)).toEqual({ email: B, decision: "voided" });
    expect(await personMembers(w)).toEqual([]);
    expect(r.waited).toBe(true);
  });
});

describePg("two creates past GRAYBOARD_TEAMS_PER_SERVICE, on Postgres", () => {
  // Mutation: activeCreatedBy without its advisory lock: B counts no team, creates, and the service holds two.
  test("a create behind an in-flight create of the last slot waits on the service's lock, then is refused", async () => {
    await using w = await world({ teamsPerService: 1 });
    const own = await w.agent("own");
    const svc = (await w.repo.principals.findByName(w.repo.read, "ingest"))!.user_id!;
    const r = await raceRequest(w.p,
      async tx => ({ before: await w.repo.actorTeams.activeCreatedBy(tx, svc), team: (await w.repo.teams.create(tx, "one", svc)).name }),
      () => own.callRaw("team", { op: "create", team: "two" }));
    expect(committed(r.a)).toEqual({ before: 0, team: "one" });
    const b = outcome(r.b) as CallToolResult;
    expect(b.isError).toBe(true);
    expect(textOf(b)).toContain("teams per service");
    expect(((await w.sql`SELECT name FROM teams ORDER BY name`) as Row[]).map(t => t.name)).toEqual(["one"]);
    expect(r.waited).toBe(true);
    expect(r.waitEvent).toBe("advisory");
  });
});
