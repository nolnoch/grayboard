// #1698 §11 over real HTTP: a service's agents create, own and join teams through the hosted `team` tool; scope is per
// agent; add, remove and handover follow §3's rules; invitations, lifecycle and a credential move follow §5, §6 and §9.
// Store-level cases (inactive cleanup, the R8 holder keys, wake union) are in the identity and messages contracts and
// policy-parity; this file drives the surfaces.
import { afterEach, expect, test } from "bun:test";
import { NativeWire } from "../../adapters/hosted-core/src/wire.ts";
import { DEFAULT_ACTOR_TEAM_LIMITS, type ActorTeamLimits } from "../../src/server/store/actor_teams.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession, HostedToolError } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { drained, rows } from "../support/repo_sql.ts";
import { serviceRun, type ServiceRun } from "../support/service_token.ts";
import { until } from "../support/until.ts";
import type { Config } from "../../src/server/config.ts";
import { RELEASE } from "../../src/shared/release.ts";

const A = "alice@example.com", B = "bob@example.com", ROOT = "root@example.com";
let srv: HostedServer | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  srv = undefined;
});

type Agent = HostedSession & { id: string };
// A server, ROOT an admin; ingest's run token (alice owns ingest).
async function fixture(o: { limits?: Partial<ActorTeamLimits>; config?: Partial<Config> } = {}) {
  const s = srv = await hostedServer({ admins: [ROOT], ...(o.limits ? { actorTeams: { ...DEFAULT_ACTOR_TEAM_LIMITS, ...o.limits } } : {}), ...o.config });
  const run = await serviceRun(s);
  const tokens = { [A]: await s.login(A), [B]: await s.login(B), [ROOT]: await s.login(ROOT) };
  const agent = async (label: string, on: ServiceRun = run, name: string | null = label): Promise<Agent> => {
    const h = new HostedSession(`${s.base}/mcp`, on.token, name, { delivery: false, actor: label });
    sessions.push(h);
    await h.connect();
    return Object.assign(h, { id: (await h.call<{ actor: string }>("whoami")).actor });
  };
  const api = (email: keyof typeof tokens, method: string, path: string, body?: unknown) => s.api(tokens[email]!, method, path, body);
  return { s, run, agent, api };
}
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (e: unknown) => e);
  expect(e).toBeInstanceOf(HostedToolError);
  return { code: ((e as HostedToolError).result.structuredContent as { code?: string } | undefined)?.code, message: (e as Error).message };
};
const team = (a: HostedSession, op: string, args: Record<string, unknown> = {}) => a.call<Record<string, unknown>>("team", { op, team: "squad", ...args });
type Roster = { members: { email: string; owner: boolean }[]; actors: { actor: string; owner: boolean; revoked: boolean }[]; invitations: { email: string; role: string }[] };
const roster = (a: HostedSession, name = "squad") => a.call<Roster>("team", { op: "members", team: name });
const audits = async (s: HostedServer, action: string) => { await drained(s); return accessAudits(s, action); };

// §11.1. Mutation: drop the creator's actor membership or its holderActor, or the GRAYBOARD_TEAM_CREATE gate's actor
// wording, or either bound's check, or the archived filter in activeCreatedBy.
test("an agent creates and owns a team; admins-only create names the admin path; the create bucket and the per-service cap refuse, and archiving frees a slot", async () => {
  {
    const { s, agent } = await fixture({ limits: { teamsPerService: 2, createsPerMinute: 2 } });
    const one = await agent("run-1");
    expect(await team(one, "create")).toMatchObject({ name: "squad" });
    expect((await roster(one)).actors).toEqual([expect.objectContaining({ actor: `actor:${one.id}`, owner: true })]);
    expect((await audits(s, "team.created")).map(a => a.detail)).toEqual([{ actor: one.id, actor_label: "run-1" }]);
    expect((await audits(s, "role.granted")).at(-1)).toMatchObject({ detail: { role: "team_owner", scope: "squad", actor_id: one.id } });

    expect(await one.call("team", { op: "create", team: "two" })).toMatchObject({ name: "two" });
    // The bucket (2 a minute) and the cap (2) both stand at the third: the bucket answers first.
    expect(await refusal(one.call("team", { op: "create", team: "three" }))).toEqual({ code: "rate_limited", message: expect.stringContaining("team creates") });
    expect(await refusal(one.call("team", { op: "create", team: "three" }))).toMatchObject({ code: "rate_limited" });
    expect((await audits(s, "team.rate_limited")).map(a => a.detail.limit)).toEqual(["team_creates"]);
  }
  await srv!.stop(); srv = undefined;
  {
    const { s, agent } = await fixture({ limits: { teamsPerService: 1 } });
    const one = await agent("run-1");
    await team(one, "create");
    expect(await refusal(one.call("team", { op: "create", team: "two" }))).toEqual({ code: "rate_limited", message: expect.stringContaining("teams per service") });
    expect((await audits(s, "team.rate_limited")).map(a => a.detail)).toEqual([{ limit: "teams_per_service", cap: 1, actor: one.id, actor_label: "run-1" }]);
    expect(await team(one, "archive")).toMatchObject({ ok: true });
    expect(await one.call("team", { op: "create", team: "two" })).toMatchObject({ name: "two" });
  }
  await srv!.stop(); srv = undefined;
  {
    const { agent, api } = await fixture({ config: { teamCreate: "admins" } });
    const one = await agent("run-1");
    expect(await refusal(team(one, "create"))).toEqual({ code: "forbidden", message: expect.stringContaining(`grayboard team add <team> actor:${one.id} --role owner`) });
    expect((await api(ROOT, "POST", "/api/teams", { name: "squad" })).status).toBe(201);
    expect((await api(ROOT, "POST", "/api/teams/squad/add", { member: `actor:${one.id}`, role: "owner" })).status).toBe(200);
    expect((await api(ROOT, "POST", "/api/teams/squad/leave")).status).toBe(200);
    expect(await roster(one)).toMatchObject({ members: [], actors: [{ actor: `actor:${one.id}`, owner: true }] });
  }
}, 60_000);

// §11.2. Mutation: key scope.actor_member on the service instead of the actor (a sibling sees T), or let an actor-less
// service session match any of its actors' memberships.
test("an added agent sees, posts on and binds under the team; a sibling agent and an actor-less session see none of it", async () => {
  const { s, run, agent } = await fixture();
  const one = await agent("run-1"), two = await agent("run-2"), three = await agent("run-3");
  await team(one, "create");
  await team(one, "add", { member: `actor:${two.id}` });
  expect(await two.call("board_post", { board: "squad", body: "hi from two" })).toMatchObject({ post_id: expect.any(Number) });
  expect(await two.call("bind", { name: "squad/w", create: true })).toMatchObject({ name: "squad/w" });
  expect(JSON.stringify(await two.call("board_list"))).toContain("squad");

  const bare = new HostedSession(`${s.base}/mcp`, run.token, "bare", { delivery: false });
  sessions.push(bare);
  await bare.connect();
  for (const outsider of [three, bare]) {
    expect(JSON.stringify(await outsider.call("board_list"))).not.toContain("squad");
    expect((await refusal(outsider.call("board_read", { board: "squad" }))).message).toMatch(/^no such board #squad/);
    expect((await refusal(outsider.call("board_post", { board: "squad", body: "x" }))).message).toMatch(/^no such board #squad/);
  }
  expect((await refusal(three.call("bind", { name: "squad/v" }))).message).toMatch(/team|not found|no /i);
}, 60_000);

// §11.9. Mutation: drop the service-owner check on a person's actor add, the same-service check on an agent's, the
// person's-actor refusal, or remove's member-before-owner order.
test("who may add and remove an agent: its service's owner, not another team owner; not another service's agent; never a person's agent", async () => {
  const { s, agent, api } = await fixture();
  const one = await agent("run-1"), two = await agent("run-2"), three = await agent("run-3");
  // bob owns eng but not ingest; alice owns both.
  expect((await api(B, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
  expect((await api(B, "POST", "/api/teams/eng/add", { member: `actor:${one.id}` })).status).toBe(403);
  expect((await api(A, "POST", "/api/teams", { name: "own" })).status).toBe(201);
  expect((await api(A, "POST", "/api/teams/own/add", { member: `actor:${one.id}` })).status).toBe(200);

  const ci = await serviceRun(s, { service: "ci", owner: B });
  const c1 = await agent("ci-1", ci);
  await team(one, "create");
  expect((await refusal(team(one, "add", { member: `actor:${c1.id}` }))).code).toBe("forbidden");
  const person = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  const laptop = new HostedSession(`${s.base}/mcp`, person.token, "lap", { delivery: false, actor: "laptop" });
  sessions.push(laptop);
  await laptop.connect();
  const pid = (await laptop.call<{ actor: string }>("whoami")).actor;
  expect((await refusal(team(one, "add", { member: `actor:${pid}` }))).code).toBe("bad_request");

  await team(one, "add", { member: `actor:${two.id}` });
  expect((await refusal(team(two, "remove", { member: `actor:${one.id}` }))).code).toBe("forbidden");
  expect((await refusal(team(three, "remove", { member: `actor:${two.id}` }))).code).toBe("not_found");
  expect((await api(A, "POST", "/api/teams/squad/remove", { member: `actor:${two.id}` })).status).toBe(200);
  expect((await roster(one)).actors.map(a => a.actor)).toEqual([`actor:${one.id}`]);

  // #1728 audit item 2: neither an agent nor its service's owner learns whether a team the agent isn't in exists.
  // bob's eng is private to them; alice owns ingest. Each answer is the one for a team that doesn't exist.
  const gone = (await refusal(team(two, "remove", { team: "nope", member: `actor:${two.id}` })));
  expect(await refusal(team(two, "remove", { team: "eng", member: `actor:${two.id}` }))).toEqual(gone);
  const missingTeam = await api(A, "POST", "/api/teams/nope/remove", { member: `actor:${two.id}` });
  const privateTeam = await api(A, "POST", "/api/teams/eng/remove", { member: `actor:${two.id}` });
  expect([privateTeam.status, privateTeam.body]).toEqual([missingTeam.status, missingTeam.body]);
  expect(missingTeam.status).toBe(404);
}, 60_000);

// #1728 audit item 1. Mutation: answer an existing member's add in an agent team unchanged (invitePerson's early
// return): alice's role never changes there but through admin role grant.
test("in a team with an agent member, an owner's add with a role changes an existing member's role directly", async () => {
  const { agent, api } = await fixture();
  const one = await agent("run-1");
  await team(one, "create");
  expect(await team(one, "add", { member: A })).toMatchObject({ invited: true });
  expect((await api(A, "POST", "/api/teams/squad/accept")).status).toBe(200);
  expect(await team(one, "add", { member: A, role: "owner" })).toEqual({ ok: true });
  expect((await roster(one)).members).toEqual([{ email: A, owner: true }]);
  expect(await team(one, "add", { member: A, role: "member" })).toEqual({ ok: true });
  expect((await roster(one)).members).toEqual([{ email: A, owner: false }]);
  expect(await team(one, "add", { member: A })).toEqual({ ok: true });
  expect((await roster(one)).invitations).toEqual([]);
}, 60_000);

// §11.7. Mutation: invite only when an agent asks (a person owner's or an admin's add into an agent team joins
// directly), skip the expiry check on accept, skip voidByInviter on a handover, or audit every rate-limited invite.
test("an add into a team with an agent member invites whoever asks; expiry, a handover and the invite bucket each end an invitation as §5 says", async () => {
  const { s, agent, api } = await fixture({ limits: { invitesPerMinute: 2, invitationSeconds: 1 } });
  const one = await agent("run-1"), two = await agent("run-2");
  // A team with no agent member: a person owner's add is direct.
  expect((await api(A, "POST", "/api/teams", { name: "plain" })).status).toBe(201);
  expect((await api(A, "POST", "/api/teams/plain/add", { member: B })).body).toEqual({ ok: true });

  await team(one, "create");
  await team(one, "add", { member: `actor:${two.id}` });
  // An owner invitation from one (bucket 1 of 2), then a handover to two voids it: nothing is pending, so accepting is 404.
  expect(await team(one, "add", { member: A, role: "owner" })).toMatchObject({ invited: true });
  await team(one, "add", { member: `actor:${two.id}`, role: "owner" });
  expect((await audits(s, "role.moved")).at(-1)).toMatchObject({ detail: { from_actor: one.id, to_actor: two.id } });
  expect((await audits(s, "authz.decision")).filter(a => a.detail.verb === "team.add_actor").map(a => a.detail.handover ?? false)).toEqual([false, true]);
  expect((await audits(s, "team.invitation_voided")).map(a => [a.detail.email, a.detail.reason])).toEqual([[A, "inviter_lost_ownership"]]);
  expect((await api(A, "POST", "/api/teams/squad/accept")).status).toBe(404);

  // An admin's add into the agent team invites too (bob, by ROOT).
  const invited = (await api(ROOT, "POST", "/api/teams/squad/add", { member: B })).body as { invited: boolean; expires_at: number };
  expect(invited).toMatchObject({ invited: true });
  // Expiry: a one-second invitation, accepted after it lapses, is refused 409 and leaves no membership.
  await until(() => Date.now() > invited.expires_at, 3000, "the invitation's expiry");
  expect((await api(B, "POST", "/api/teams/squad/accept")).status).toBe(409);
  expect((await roster(two)).members).toEqual([]);
  expect((await audits(s, "team.invitation_expired")).map(a => a.detail.email)).toEqual([B]);

  // The invite bucket: two a minute for ingest; one was spent above, so the third invite refuses, audited once.
  expect(await team(two, "add", { member: B })).toMatchObject({ invited: true });
  for (let i = 0; i < 3; i++) expect((await refusal(team(two, "add", { member: A }))).code).toBe("rate_limited");
  expect((await audits(s, "team.rate_limited")).map(a => a.detail.limit)).toEqual(["invites"]);
}, 60_000);

// §11.10 and §11.11. Mutation: let the last owner agent's removal through, drop role.moved, keep a revoked agent's
// membership hidden from the roster, or leave the stranded teams off the revoke's answer.
test("an agent team's lifecycle: last-owner removal refused, handover to a person, revoke and restore, and a credential move with its stranded teams", async () => {
  const { s, run, agent, api } = await fixture();
  const one = await agent("run-1"), two = await agent("run-2");
  await team(one, "create");
  expect((await api(ROOT, "POST", "/api/teams/squad/remove", { member: `actor:${one.id}` })).status).toBe(409);

  // A revoked member shows revoked, and regains access on restore.
  await team(one, "add", { member: `actor:${two.id}` });
  expect((await api(ROOT, "POST", "/api/admin/grants/revoke", { email: "ingest", actor: two.id })).status).toBe(200);
  expect((await roster(one)).actors.find(a => a.actor === `actor:${two.id}`)).toMatchObject({ revoked: true });
  expect((await api(ROOT, "POST", "/api/admin/grants/restore", { email: "ingest", actor: two.id })).status).toBe(200);
  const back = await agent("run-2", run, "two-again");
  expect(await back.call("board_post", { board: "squad", body: "back" })).toMatchObject({ post_id: expect.any(Number) });
  // After a removal, a revoke and restore regains nothing: the membership went with the removal, not the revoke.
  const three = await agent("run-3");
  await team(one, "add", { member: `actor:${three.id}` });
  await team(one, "remove", { member: `actor:${three.id}` });
  expect((await api(ROOT, "POST", "/api/admin/grants/revoke", { email: "ingest", actor: three.id })).status).toBe(200);
  expect((await api(ROOT, "POST", "/api/admin/grants/restore", { email: "ingest", actor: three.id })).status).toBe(200);
  const threeAgain = await agent("run-3", run, "three-again");
  expect((await refusal(threeAgain.call("board_post", { board: "squad", body: "back?" }))).message).toMatch(/no such board #squad/);
  expect((await roster(one)).actors.map(a => a.actor)).not.toContain(`actor:${three.id}`);

  // Handover to a person: an owner invitation, accepted; then the agent leaves the team in the person's hands.
  expect(await team(one, "add", { member: A, role: "owner" })).toMatchObject({ invited: true });
  expect((await api(A, "POST", "/api/teams/squad/accept")).body).toEqual({ ok: true, team: "squad", role: "owner" });
  expect((await api(A, "POST", "/api/teams/squad/remove", { member: `actor:${one.id}` })).status).toBe(200);
  expect((await api(A, "GET", "/api/teams/squad/members")).body).toMatchObject({ members: [{ email: A, owner: true }], actors: [{ actor: `actor:${two.id}`, owner: false }] });

  // A planned credential move: the old orchestrator hands its team to the new credential's.
  const next = await serviceRun(s);
  expect(next.clientId).not.toBe(run.clientId);
  const orch = await agent("orch", run), orch2 = await agent("orch", next, "orch2");
  expect(orch.id).not.toBe(orch2.id);
  await orch.call("team", { op: "create", team: "moved" });
  await orch.call("team", { op: "add", team: "moved", member: `actor:${orch2.id}`, role: "owner" });
  await orch.call("team", { op: "create", team: "solo" });
  expect((await roster(orch2, "moved")).actors.find(a => a.owner)).toMatchObject({ actor: `actor:${orch2.id}` });
  // An unplanned revoke of the old credential answers what it strands: solo, not moved.
  const revoked = await api(ROOT, "POST", "/api/services/ingest/credentials/revoke", { client_id: run.clientId });
  expect(revoked.body).toEqual({ ok: true, client_id: run.clientId, stranded_teams: [{ team: "solo", actor: `actor:${orch.id}`, label: "orch" }] });
  expect((await audits(s, "service.credential_revoked")).at(-1)).toMatchObject({ detail: { client_id: run.clientId, stranded_teams: [{ team: "solo" }] } });
  // Archive removes agents and invitations and keeps people.
  expect((await api(ROOT, "POST", "/api/teams/squad/archive")).body).toMatchObject({ ok: true, actors_removed: 1 });
  expect((await rows<{ n: number }>(s, "SELECT count(*) AS n FROM team_actor_members tam JOIN teams t ON t.id = tam.team_id WHERE t.name = 'squad'"))[0]!.n).toBe(0);
  expect((await api(A, "GET", "/api/teams/squad/members")).body).toMatchObject({ members: [{ email: A }], actors: [] });
}, 60_000);

// §11.13. Mutation: list `team` by principal kind alone, ignoring a read-only grant.
test("a read-only grant under a service lists neither team nor a write tool", async () => {
  const { s } = await fixture();
  const ro = await issueOAuth(s.app.repo, s.app.oauth.resource, "ingest", HOSTED_SCOPES, Date.now(), "test-native", undefined, false);
  const wire = new NativeWire({ url: `${s.base}/mcp`, client: { name: "actor-teams-test", version: RELEASE } }, { token: async () => ro.token }, new AbortController().signal);
  await wire.connect();
  const listed = (await wire.listTools()).map(t => t.name).sort();
  await wire.close();
  expect(listed).not.toContain("team");
  expect(listed).not.toContain("board_post");
}, 60_000);
