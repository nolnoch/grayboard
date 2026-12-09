// A keyed hosted root whose attached grant expired (#1683 B §7 item 7, #1690 §8 test 7): the next full sweep ends it
// `grant_expired` however recently it called, and audits the end `hosted.session_ended`; a call under a newer grant
// attaches the root to it first, so a re-consented harness keeps its session. Its names are released; what its address
// owns (a claim, a queued DM) stays with the address.
import { afterEach, expect, test } from "bun:test";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession } from "../support/hosted_session.ts";
import { drained, exec, rows } from "../support/repo_sql.ts";
import { TestServer } from "../support/server.ts";

const A = "alice@example.com", B = "bob@example.com";
const IDLE_MS = 900_000;
let srv: TestServer | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  srv = undefined;
});

test("a never-leased keyed root whose grant expired ends grant_expired at the next full sweep, even while recently active", async () => {
  const clock = { t: Date.now() };
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }, { now: () => clock.t });
  await srv.app.ready;
  // A grant that expires ten minutes from now: a fixture write, since grants never change expires_at.
  const grant = await issueOAuth(srv.app.repo, srv.app.oauth.resource, A, HOSTED_SCOPES, clock.t, HOSTED_CLIENT);
  const expiresAt = clock.t + 10 * 60_000;
  await exec(srv, "UPDATE oauth_grants SET expires_at = ? WHERE id = ?", expiresAt, grant.grantId);
  const be = new HostedSession(`${srv.base}/mcp`, grant.token, "be", { delivery: false });
  sessions.push(be);
  await be.connect();
  const [root] = await srv.app.repo.hosted.all(srv.app.repo.read);
  expect(root).toMatchObject({ grant_id: grant.grantId, grant_expires_at: expiresAt, lease_deadline: null, root_session_id: null });
  await be.call("claim_take", { key: "ticket:ENG-142" });
  // A DM to the address, left unread.
  const bob = await srv.hosted(B, "fe", { delivery: false });
  await bob.call("dm_send", { to: `${A}/be`, body: "while you were out" });

  const live = async () => (await srv!.app.repo.hosted.all(srv!.app.repo.read)).some(r => r.session_id === root!.session_id);
  // A call just before the expiry; the sweep before it keeps the root, the first full sweep after it ends it, though
  // the root was seen well inside the idle window.
  clock.t = expiresAt - 1_000;
  await be.call("whoami");
  await srv.app.mcp.sessions.sweep();
  expect(await live()).toBe(true);
  clock.t = expiresAt + 1_000;
  await srv.app.mcp.sessions.sweep();
  expect(await live()).toBe(false);
  await drained(srv);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === root!.session_id).map(a => a.detail))
    .toEqual([{ reason: "grant_expired", ownership: root!.ownership_id, grant: grant.grantId, client_id: HOSTED_CLIENT }]);
  expect((await rows<{ event: string }>(srv, "SELECT event FROM binding_events WHERE name = ? ORDER BY id DESC LIMIT 1", `${A}/be`)).map(r => r.event)).toEqual(["released"]);

  // A new session under a live grant takes the name back: the claim is still the address's and the DM still queued.
  const back = await srv.hosted(A, "be", { delivery: false, create: false });
  const claims = await back.call<{ key: string; holder: string }[]>("claim_list", {});
  expect(claims.map(c => [c.key, c.holder])).toEqual([["ticket:ENG-142", `${A}/be`]]);
  const inbox = await back.call<{ unanswered: { body: string }[] }>("dm_inbox", {});
  expect(inbox.unanswered.map(m => m.body)).toEqual(["while you were out"]);
});

test("a keyed root that keeps calling under a re-consented grant attaches to it and outlives its first grant's expiry", async () => {
  const clock = { t: Date.now() };
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }, { now: () => clock.t });
  await srv.app.ready;
  const first = await issueOAuth(srv.app.repo, srv.app.oauth.resource, A, HOSTED_SCOPES, clock.t, HOSTED_CLIENT);
  const expiresAt = clock.t + 10 * 60_000;
  await exec(srv, "UPDATE oauth_grants SET expires_at = ? WHERE id = ?", expiresAt, first.grantId);
  let token = first.token;
  const be = new HostedSession(`${srv.base}/mcp`, first.token, "be", { delivery: false, token: async () => token });
  sessions.push(be);
  await be.connect();
  const [root] = await srv.app.repo.hosted.all(srv.app.repo.read);
  const live = async () => (await srv!.app.repo.hosted.all(srv!.app.repo.read)).some(r => r.session_id === root!.session_id);

  // A call under the first grant shortly before it expires renews the root (#1690 §2: one clock, its name or not).
  clock.t = expiresAt - 1_000;
  await be.call("whoami");
  // The first grant expires; the user consents again, and the harness's next calls carry the new grant's token.
  clock.t = expiresAt + 1_000;
  const second = await issueOAuth(srv.app.repo, srv.app.oauth.resource, A, HOSTED_SCOPES, clock.t, HOSTED_CLIENT);
  token = second.token;
  // It keeps calling, each call inside the idle window of the last, for more than a window past the first expiry.
  for (let i = 1; i <= 3; i++) {
    clock.t = expiresAt + 1_000 + i * (IDLE_MS / 2);
    await be.call("whoami");
    await srv.app.mcp.sessions.sweep();
    expect(await live()).toBe(true);
  }
  // Its first call under the new grant attached the root to it (#1690 §2), audited once; the first grant's expiry no
  // longer concerns it, so once it goes idle the sweep ends it idle, under the second grant.
  expect((await srv.app.repo.hosted.all(srv.app.repo.read)).find(r => r.session_id === root!.session_id)).toMatchObject({ grant_id: second.grantId });
  await drained(srv);
  expect((await accessAudits(srv, "hosted.grant_attached")).map(a => [a.target, a.detail.from, a.detail.to])).toEqual([[root!.session_id, first.grantId, second.grantId]]);
  clock.t += IDLE_MS + 1;
  await srv.app.mcp.sessions.sweep();
  expect(await live()).toBe(false);
  await drained(srv);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === root!.session_id).map(a => [a.detail.reason, a.detail.grant]))
    .toEqual([["idle", second.grantId]]);
});
