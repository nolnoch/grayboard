// #1698 §5 over real HTTP: the hosted `team` tool's gate (listed to a service's connections, called only under one of
// its agents, refused to a person with its own audited code), the ops behind it, and an agent's names following its
// teams' boards on a join and on a bind after one.
import { afterEach, expect, test } from "bun:test";
import { NativeWire } from "../../adapters/hosted-core/src/wire.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession, HostedToolError } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { drained, rows } from "../support/repo_sql.ts";
import { serviceRun } from "../support/service_token.ts";
import { RELEASE } from "../../src/shared/release.ts";

const A = "alice@example.com", ROOT = "root@example.com";
let srv: HostedServer | undefined;
const sessions: HostedSession[] = [];
const wires: NativeWire[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await Promise.allSettled(wires.splice(0).map(w => w.close()));
  await srv?.stop();
  srv = undefined;
});

const open = async (url: string, token: string, name: string | null, actor?: string) => {
  const s = new HostedSession(url, token, name, { delivery: false, ...(actor ? { actor } : {}) });
  sessions.push(s);
  await s.connect();
  return s;
};
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (e: unknown) => e);
  expect(e).toBeInstanceOf(HostedToolError);
  return { code: ((e as HostedToolError).result.structuredContent as { code?: string } | undefined)?.code, message: (e as Error).message };
};
const listed = async (on: HostedServer, token: string) => {
  const wire = new NativeWire({ url: `${on.base}/mcp`, client: { name: "team-tool-test", version: RELEASE } }, { token: async () => token }, new AbortController().signal);
  wires.push(wire);
  await wire.connect();
  return (await wire.listTools()).map(t => t.name);
};
const follows = async (on: HostedServer, board: string) => {
  await drained(on);
  return (await rows<{ handle: string; mode: string }>(on, "SELECT handle, mode FROM subscriptions WHERE board = ? ORDER BY handle", board)).map(r => [r.handle, r.mode]);
};

// Mutation: list the tool to every session (a person's tools/list carries it), or drop the call gate (a person's call
// reaches the ops; a service's actor-less call acts as the service).
test("team is listed to a service's connection, not a person's; a person's call and a service's actor-less call are refused not_service_actor and audited", async () => {
  const s = srv = await hostedServer({ admins: [ROOT] });
  const run = await serviceRun(s);
  const person = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  expect(await listed(s, run.token)).toContain("team");
  expect(await listed(s, person.token)).not.toContain("team");

  const be = await open(`${s.base}/mcp`, person.token, "be");
  const byPerson = await refusal(be.call("team", { op: "create", team: "squad" }));
  expect(byPerson).toEqual({ code: "not_service_actor", message: expect.stringContaining("people use `grayboard team`") });
  const bare = await open(`${s.base}/mcp`, run.token, null);
  const byService = await refusal(bare.call("team", { op: "create", team: "squad" }));
  expect(byService).toEqual({ code: "not_service_actor", message: expect.stringContaining("names none") });

  expect((await accessAudits(s, "hosted.tool_refused")).map(a => [a.actor, a.detail.tool, a.detail.reason])).toEqual([[A, "team", "not_service_actor"], ["ingest", "team", "not_service_actor"]].map(([who, ...rest]) => [expect.stringContaining(who!), ...rest]));
  expect(await rows(s, "SELECT name FROM teams")).toEqual([]);
});

// Mutation: drop onActorTeamJoined from create or add (no follow on a join), or onActorBound from the bind (a name
// bound after the join follows nothing).
test("an agent creates a team, adds a second agent and lists both; each agent's names follow the team's board, on the join and on a bind after it", async () => {
  const s = srv = await hostedServer({ admins: [ROOT] });
  const run = await serviceRun(s);
  const one = await open(`${s.base}/mcp`, run.token, "one", "run-1");
  const two = await open(`${s.base}/mcp`, run.token, "two", "run-2");
  const a1 = (await one.call<{ actor: string; primary: string }>("whoami"));
  const a2 = (await two.call<{ actor: string; primary: string }>("whoami"));

  expect(await one.call("team", { op: "create", team: "squad" })).toMatchObject({ name: "squad" });
  expect(await follows(s, "squad")).toEqual([[a1.primary, "digest"]]);
  expect(await one.call("team", { op: "add", team: "squad", member: `actor:${a2.actor}` })).toMatchObject({ ok: true });
  expect(await follows(s, "squad")).toEqual([[a1.primary, "digest"], [a2.primary, "digest"]].sort());

  // A name the second agent binds after its join follows too.
  await two.bind("three");
  const three = (await rows<{ address: string }>(s, "SELECT address FROM alias_holds WHERE address LIKE '%/three'"))[0]!.address;
  expect((await follows(s, "squad")).map(([h]) => h)).toContain(three);

  const roster = await one.call<{ members: unknown[]; actors: { actor: string; owner: boolean; revoked: boolean }[]; invitations: unknown[] }>("team", { op: "members", team: "squad" });
  expect(roster.members).toEqual([]);
  expect(roster.actors.map(a => [a.actor, a.owner, a.revoked]).sort()).toEqual([[`actor:${a1.actor}`, true, false], [`actor:${a2.actor}`, false, false]].sort());
  expect(roster.invitations).toEqual([]);

  // An op's refusal comes back as a tool error naming its code: a non-owner agent can't set the policy.
  expect((await refusal(two.call("team", { op: "policy", team: "squad", policy: "collaborative" }))).code).toBe("forbidden");
});
