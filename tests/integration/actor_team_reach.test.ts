// #1698 §3 over real HTTP: what an agent's team membership reaches, and what it doesn't. Every cached decision keys
// on the holder's actor (§11.3), the revalidate tick judges a held T/w by its holder (§11.4), a dormant service name
// is judged as the bare service (§11.5), wakes follow the team policy for an agent side (§11.6), and a team's
// service_invoke never extends to an agent (§11.8, R8).
import { afterEach, expect, test } from "bun:test";
import type { DeliveryEvent } from "../../src/server/application.ts";
import { NO_MEMBER_AUTHORITY } from "../../src/server/store/identity.ts";
import { HostedSession, HostedToolError } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { drained, rows } from "../support/repo_sql.ts";
import { seed } from "../support/seed.ts";
import { serviceRun, type ServiceRun } from "../support/service_token.ts";

const A = "alice@example.com", B = "bob@example.com", ROOT = "root@example.com";
let srv: HostedServer | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  srv = undefined;
});

type Agent = HostedSession & { id: string };
// A server, ROOT an admin; ingest (alice owns it) and its run token; alice owns team squad with bob a member, added
// before any agent joined, so the adds are direct.
async function fixture() {
  const s = srv = await hostedServer({ admins: [ROOT], hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  const run = await serviceRun(s);
  const tokens = { [A]: await s.login(A), [B]: await s.login(B), [ROOT]: await s.login(ROOT) };
  const api = async (email: keyof typeof tokens, method: string, path: string, body?: unknown) => {
    const r = await s.api(tokens[email]!, method, path, body);
    return r;
  };
  expect((await api(A, "POST", "/api/teams", { name: "squad" })).status).toBe(201);
  expect((await api(A, "POST", "/api/teams/squad/add", { member: B })).status).toBe(200);
  const agent = async (label: string, o: { name?: string; on?: ServiceRun; delivery?: boolean } = {}): Promise<Agent> => {
    const h = new HostedSession(`${s.base}/mcp`, (o.on ?? run).token, o.name ?? label, { delivery: o.delivery ?? true, actor: label, receipt: "manual" });
    sessions.push(h);
    await h.connect();
    return Object.assign(h, { id: (await h.call<{ actor: string }>("whoami")).actor });
  };
  const person = async (email: string, name: string) => {
    const h = await s.hosted(email, name, { receipt: "manual" });
    sessions.push(h);
    return h;
  };
  const join = async (a: Agent) => expect((await api(A, "POST", "/api/teams/squad/add", { member: `actor:${a.id}` })).body).toEqual({ ok: true });
  return { s, run, api, agent, person, join };
}
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (e: unknown) => e);
  expect(e).toBeInstanceOf(HostedToolError);
  return e as HostedToolError;
};
type Marked = { body: string; other_user?: true; ungranted?: true };
const marked = (items: Marked[], body: string) => {
  const m = items.find(i => i.body === body);
  if (!m) throw new Error(`no item "${body}" in ${JSON.stringify(items)}`);
  return m.ungranted ? "ungranted" : "granted";
};
const inbox = async (h: HostedSession) => (await h.call<{ unanswered: Marked[] }>("dm_inbox", {})).unanswered;
const read = async (h: HostedSession, board: string) => (await h.call<{ posts: Marked[] }>("board_read", { board })).posts;
const dm = (body: string) => (e: DeliveryEvent) => e.kind === "direct" && e.message.body === body;
const holds = async (s: HostedServer, address: string) => (await rows<{ id: string }>(s, "SELECT id FROM alias_holds WHERE address = ?", address)).map(r => r.id);

// §11.6 and §11.3's third case. Mutation: drop the actor table from the wake union (an agent side never shares a
// team), or key writerMarks' pkey without the writer's actor (one and three, one service, marked alike), or send's
// wake note without the actors (a member's send told `wakes: false`).
test("an agent member wakes and is woken under a collaborative team, not under open, not once removed or archived; a sibling's mail never wakes", async () => {
  const { api, agent, person, join } = await fixture();
  // A service's own names are its invokers' to see (#270 D4), so a teammate reaches a member agent at its T/<name>.
  await join(await agent("run-1", { delivery: false }));
  const one = await agent("run-1", { name: "squad/one" }), three = await agent("run-3");
  const bob = await person(B, "fe");
  expect((await api(A, "POST", "/api/teams/squad/policy", { policy: "collaborative" })).status).toBe(200);

  type Sent = { wakes?: false; wake_note?: string };
  expect(await one.call<Sent>("dm_send", { to: `${B}/fe`, body: "from one" })).not.toHaveProperty("wakes");
  expect(await three.call<Sent>("dm_send", { to: `${B}/fe`, body: "from three" })).toMatchObject({ wakes: false, wake_note: expect.stringContaining("collaborative or delegating team they share") });
  expect((await bob.next(dm("from one"))).actionable).toBe(true);
  expect((await bob.next(dm("from three"))).actionable).toBe(false);
  // One pull, one service, two writers: marked by each writer's actor.
  const got = await inbox(bob);
  expect([marked(got, "from one"), marked(got, "from three")]).toEqual(["granted", "ungranted"]);
  // The same on a board both can see.
  await bob.call("board_create", { name: "general", purpose: "org-wide" });
  await one.call("board_post", { board: "general", body: "one's post" });
  await three.call("board_post", { board: "general", body: "three's post" });
  const posts = await read(bob, "general");
  expect([marked(posts, "one's post"), marked(posts, "three's post")]).toEqual(["granted", "ungranted"]);
  // bob's reply wakes one.
  expect(await bob.call<Sent>("dm_send", { to: "squad/one", body: "reply" })).not.toHaveProperty("wakes");
  expect((await one.next(dm("reply"))).actionable).toBe(true);
  expect(marked(await inbox(one), "reply")).toBe("granted");

  // open: mail that doesn't wake, both ways.
  expect((await api(A, "POST", "/api/teams/squad/policy", { policy: "open" })).status).toBe(200);
  expect(await one.call<Sent>("dm_send", { to: `${B}/fe`, body: "while open" })).toMatchObject({ wakes: false });
  expect((await bob.next(dm("while open"))).actionable).toBe(false);
  expect(marked(await inbox(one), "reply")).toBe("ungranted");

  // Removed: what was granted turns ungranted at the next read.
  expect((await api(A, "POST", "/api/teams/squad/policy", { policy: "collaborative" })).status).toBe(200);
  expect(marked(await inbox(bob), "from one")).toBe("granted");
  expect((await api(A, "POST", "/api/teams/squad/remove", { member: `actor:${one.id}` })).status).toBe(200);
  expect(marked(await inbox(bob), "from one")).toBe("ungranted");

  // Archived: a member agent's mail no longer wakes.
  const two = await agent("run-2");
  await join(two);
  await two.call("dm_send", { to: `${B}/fe`, body: "before archive" });
  expect(marked(await inbox(bob), "before archive")).toBe("granted");
  expect((await api(A, "POST", "/api/teams/squad/archive")).status).toBe(200);
  expect(marked(await inbox(bob), "before archive")).toBe("ungranted");
  await two.call("dm_send", { to: `${B}/fe`, body: "after archive" });
  expect((await bob.next(dm("after archive"))).actionable).toBe(false);
}, 60_000);

// §11.3 and §11.8. squad holds service_invoke on ci, granted before any agent joined. Mutation: drop the holder from
// canSeeMany's byPrincipal key (whichever of squad/x and squad/w is judged first decides both), or let invokeGrant
// count the team's binding for a team principal with a holder.
test("a team's service_invoke reaches its people's T/x and never its agents' T/w, in either order; and R8 holds both ways", async () => {
  const { s, api, agent, person, join } = await fixture();
  const ci = await serviceRun(s, { service: "ci", owner: B });
  const w1 = await agent("w-1", { on: ci });
  await w1.call("board_create", { name: "jobs", purpose: "work for ci", kind: "queue" });
  const granted = await api(ROOT, "POST", "/api/admin/roles/grant", { role: "service_invoke", principal: "squad", scope: "ci" });
  expect(granted.status, JSON.stringify(granted.body)).toBe(201);
  await w1.call("board_create", { name: "jobs2", purpose: "more work for ci", kind: "queue" });
  // Subscriptions in both orders, w's made while alice's session held squad/w: one fan-out then judges a person's
  // squad/x and an agent's squad/w together.
  const earlier = await person(A, "squad/w");
  await earlier.call("board_subscribe", { board: "jobs", mode: "push" });
  const x = await person(A, "squad/x");
  await x.call("board_subscribe", { board: "jobs", mode: "push" });
  await x.call("board_subscribe", { board: "jobs2", mode: "push" });
  await earlier.call("board_subscribe", { board: "jobs2", mode: "push" });
  await earlier.end();
  const two = await agent("run-2");
  await join(two);
  // Bound after joining: an agent member binds in its team's scope.
  await two.bind("squad/w");
  for (const board of ["jobs", "jobs2"]) {
    // A reply on a queue thread fans out to the board's subscribers, judged together.
    const job = await x.call<{ post_id: number }>("board_post", { board, body: `job on ${board}` });
    await w1.call("board_post", { board, body: `done on ${board}`, parent_id: job.post_id });
    await x.next(e => e.kind === "board" && e.item.kind === "push" && e.item.post.body === `done on ${board}`);
    // The same fan-out reached squad/x, so anything for squad/w has landed too.
    expect(JSON.stringify(await two.inbox())).not.toContain(`done on ${board}`);
  }

  // bob, a person member, invokes ci through squad's binding; ci's own agent can't see squad's names to mention them.
  const bob = await person(B, "fe");
  for (const body of ["@squad/x @squad/w first", "@squad/w @squad/x second"]) {
    const p = await bob.call<{ notified: string[]; unresolved?: string[] }>("board_post", { board: "jobs", body });
    expect(p.notified).toContain("squad/x");
    expect(p.notified).not.toContain("squad/w");
    // Delivered to squad/x; it doesn't wake, as bob and alice share only an open team (wake.service_invoke is the service's side).
    await x.next(e => e.kind === "board" && e.item.kind === "push" && e.item.post.body === body);
  }
  // alias.see of ci's names: squad/x sees w-1; squad/w doesn't.
  expect(JSON.stringify(await x.call("peer_list"))).toContain("ci/w-1");
  expect(JSON.stringify(await two.call("peer_list"))).not.toContain("ci/w-1");

  // R8: a member agent can't post on ci's board, as T/w or as an agent bound under its service's own name.
  const missing = (await refusal(two.call("board_post", { board: "no-such", body: "x" }))).message.replace("#no-such", "#B");
  expect((await refusal(two.call("board_post", { board: "jobs", body: "as squad/w" }))).message.replace("#jobs", "#B")).toBe(missing);
  const four = await agent("run-4");
  await join(four);
  expect((await refusal(four.call("board_post", { board: "jobs", body: "as run-4" }))).message.replace("#jobs", "#B")).toBe(missing);
  // R8: handing squad to an agent is refused while it holds service_invoke...
  const handover = await api(A, "POST", "/api/teams/squad/add", { member: `actor:${two.id}`, role: "owner" });
  expect([handover.status, JSON.stringify(handover.body)]).toEqual([409, expect.stringContaining("role.actor_owned_team")]);
  // ...and granting it to a team an agent owns is refused.
  const one = await agent("run-1");
  await one.call("team", { op: "create", team: "crew" });
  const crew = await api(ROOT, "POST", "/api/admin/roles/grant", { role: "service_invoke", principal: "crew", scope: "ci" });
  expect([crew.status, JSON.stringify(crew.body)]).toEqual([409, expect.stringContaining("role.actor_owned_team")]);
  // Each R8 refusal is an authz.decision row (#1698 §8), outside the savepoint the refusal rolled back.
  await drained(s);
  expect((await accessAudits(s, "authz.decision")).filter(a => a.detail.rule === "role.actor_owned_team").map(a => [a.actor, a.target, a.detail])).toEqual([
    [A, "team:squad", expect.objectContaining({ verb: "role.grant", allow: false, code: "conflict", role: "team_owner", scope: "squad", holder: "ingest", holder_actor: two.id })],
    [ROOT, "service:ci", expect.objectContaining({ verb: "role.grant", allow: false, code: "conflict", role: "service_invoke", scope: "ci", holder: "crew" })],
  ]);
}, 60_000);

// §11.4. Mutation: drop the holder from recheckAliases' scope.act request (every member agent's T/w is revoked at the
// tick), or from its reasons key.
test("an agent's T/w survives the revalidate tick; a membership lost behind the server ends it at the next tick, and a sibling's holds stay", async () => {
  const { s, agent, join } = await fixture();
  const two = await agent("run-2", { delivery: false }), three = await agent("run-3", { delivery: false });
  await join(two);
  await join(three);
  await two.bind("squad/w");
  await three.bind("squad/v");
  const held = { w: await holds(s, "squad/w"), v: await holds(s, "squad/v") };
  expect([held.w.length, held.v.length]).toEqual([1, 1]);
  await s.app.revalidate();
  expect({ w: await holds(s, "squad/w"), v: await holds(s, "squad/v") }).toEqual(held);

  const team = (await s.app.repo.teams.findByName(s.app.repo.read, "squad"))!;
  await seed(s.app.repo, tx => s.app.repo.actorTeams.remove(tx, team.id, two.id, NO_MEMBER_AUTHORITY));
  expect(await holds(s, "squad/w")).toEqual(held.w);
  await s.app.revalidate();
  expect({ w: await holds(s, "squad/w"), v: await holds(s, "squad/v") }).toEqual({ w: [], v: held.v });
}, 60_000);

// §11.5. Mutation: let a dormant service name keep its last holder's actor (C, binding it next, reads T's mail), or
// judge a holder-less service name's DM by any of its actors' memberships.
test("a dormant service name is the bare service: its next holder, a non-member, gets nothing of the team, and a person's DM to it is ungranted", async () => {
  const { api, agent, person, join } = await fixture();
  expect((await api(A, "POST", "/api/teams/squad/policy", { policy: "collaborative" })).status).toBe(200);
  // bob invokes ingest, so its names are his to address; the DM's wake is still the team's (msg.wake has no invoke step).
  expect((await api(ROOT, "POST", "/api/admin/roles/grant", { role: "service_invoke", principal: B, scope: "ingest" })).status).toBe(201);
  await join(await agent("run-2", { delivery: false }));
  const two = await agent("run-2", { name: "w" });
  const bob = await person(B, "fe");
  await bob.call("board_post", { board: "squad", body: "@ingest/w team mail" });
  await bob.call("dm_send", { to: "ingest/w", body: "while two holds it" });
  expect((await two.next(dm("while two holds it"))).actionable).toBe(true);
  await two.end();

  const three = await agent("run-3", { name: "w" });
  expect(JSON.stringify(await three.inbox())).not.toContain("team mail");
  expect((await refusal(three.call("board_read", { board: "squad" }))).message).toMatch(/^no such board #squad/);
  await bob.call("dm_send", { to: "ingest/w", body: "to the dormant name" });
  expect((await three.next(dm("to the dormant name"))).actionable).toBe(false);
  expect(marked(await inbox(three), "to the dormant name")).toBe("ungranted");
}, 60_000);
