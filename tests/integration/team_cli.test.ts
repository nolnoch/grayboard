// #1698 §5 and §7 through a person's CLI: an invitation an agent sends reaches its invitee in `team invitations`,
// `team list` and /api/whoami, and is declined, withdrawn or accepted there; an admin adds a service's agent by
// actor:<id> and archives the team; the agent's hosted whoami names its teams, and a person's names none.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueOAuth } from "../helpers/oauth.ts";
import { runCli } from "../support/cli.ts";
import { cleanEnv } from "../support/env.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { serviceRun } from "../support/service_token.ts";

const A = "alice@example.com", B = "bob@example.com", ROOT = "root@example.com";
let srv: HostedServer | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  srv = undefined;
});

const open = async (s: HostedServer, token: string, name: string, actor?: string) => {
  const h = new HostedSession(`${s.base}/mcp`, token, name, { delivery: false, ...(actor ? { actor } : {}) });
  sessions.push(h);
  await h.connect();
  return h;
};

// Mutation: drop `invitations` from /api/whoami or from `team list`, route accept/decline/withdraw/archive to the wrong
// path, send add's member under another key, or leave `teams` off an agent's whoami (or put it on a person's).
test("a person sees, declines and accepts an agent's invitation from the CLI; an admin withdraws one, adds an agent by actor:<id> and archives the team", async () => {
  const s = srv = await hostedServer({ admins: [ROOT] });
  const cli = async (email: string, args: string[]) => {
    const path = join(mkdtempSync(join(s.dir, "gb-creds-")), "credentials");
    writeFileSync(path, JSON.stringify({ session_token: await s.login(email), server: s.base, user_email: email }), { mode: 0o600 });
    const r = await runCli(["--json", ...args], { env: cleanEnv({ GRAYBOARD_CREDENTIALS: path }) });
    expect({ args, code: r.code, err: r.err }).toEqual({ args, code: 0, err: "" });
    return JSON.parse(r.out) as unknown;
  };
  const alice = await s.login(A);
  await s.login(B);
  const run = await serviceRun(s);
  const one = await open(s, run.token, "one", "run-1");
  const two = await open(s, run.token, "two", "run-2");
  const a2 = await two.call<{ actor: string; teams?: string[] }>("whoami");
  expect(a2.teams).toEqual([]);

  expect(await one.call("team", { op: "create", team: "squad" })).toMatchObject({ name: "squad" });
  expect(await one.call("team", { op: "add", team: "squad", member: A })).toMatchObject({ invited: true });
  expect(await one.call("team", { op: "add", team: "squad", member: B })).toMatchObject({ invited: true });

  const invitation = { team: "squad", role: "member", invited_by: "ingest", invited_by_label: "run-1", expires_at: expect.any(Number) };
  expect(await cli(A, ["team", "invitations"])).toEqual([invitation]);
  expect(await cli(A, ["team", "list"])).toEqual({ teams: [], invitations: [invitation] });
  expect((await s.api(alice, "GET", "/api/whoami")).body).toMatchObject({ email: A, invitations: [invitation] });

  expect(await cli(A, ["team", "decline", "squad"])).toEqual({ ok: true });
  expect(await cli(A, ["team", "invitations"])).toEqual([]);
  expect(await cli(ROOT, ["team", "withdraw", "squad", B])).toEqual({ ok: true });
  expect(await cli(B, ["team", "invitations"])).toEqual([]);

  expect(await one.call("team", { op: "add", team: "squad", member: A })).toMatchObject({ invited: true });
  expect(await cli(A, ["team", "accept", "squad"])).toEqual({ ok: true, team: "squad", role: "member" });
  expect(await cli(A, ["team", "invitations"])).toEqual([]);

  expect(await cli(ROOT, ["team", "add", "squad", `actor:${a2.actor}`])).toMatchObject({ ok: true });
  expect((await two.call<{ teams?: string[] }>("whoami")).teams).toEqual(["squad"]);
  const roster = await cli(A, ["team", "members", "squad"]) as { members: { email: string }[]; actors: { actor: string }[] };
  expect(roster.members.map(m => m.email)).toEqual([A]);
  expect(roster.actors.map(a => a.actor).sort()).toEqual([`actor:${a2.actor}`, `actor:${(await one.call<{ actor: string }>("whoami")).actor}`].sort());

  // A person's hosted whoami names no teams: membership there is the person's, read from /api/whoami.
  const person = await issueOAuth(s.app.repo, s.app.oauth.resource, A, HOSTED_SCOPES, Date.now(), HOSTED_CLIENT);
  expect(await (await open(s, person.token, "be")).call("whoami")).not.toHaveProperty("teams");

  expect(await cli(ROOT, ["team", "archive", "squad"])).toMatchObject({ ok: true, team: "squad", actors_removed: 2 });
  expect((await two.call<{ teams?: string[] }>("whoami")).teams).toEqual([]);
}, 60_000);
