// A keyed hosted root whose attached grant expired (#1683 B §7 item 7, #1690 §8 test 7): the next full sweep ends it
// `grant_expired` however recently it called, and audits the end `hosted.session_ended`; a call under a newer grant
// attaches the root to it first, so a re-consented harness keeps its session. Its names are released; what its address
// owns (a claim, a queued DM) stays with the address.
import { afterEach, expect, test } from "bun:test";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES, HostedSession, HostedToolError } from "../support/hosted_session.ts";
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

// #1690 §14 tests 24 and 25: an agent quiet past the idle window. 24: the same connection's next call finds its root
// idle (no sweep ran) and is refused session_ended {idle}; 25: the harness suspended (dropped, no release), a sweep
// ended the root meanwhile, and a new connection resumes from the saved handle. Either way the agent binds its name
// again with a fresh session and finds what its address owned: the claim and the DM queued while it was gone.
// Mutation: the gate's own-row idle rule removed (24's call succeeds on the idle root).
for (const mode of ["quiet", "suspended"] as const) test(`${mode === "quiet" ? "24" : "25"}: an agent ${mode} past the idle window gets session_ended {idle}, rebinds its name and finds its claim and queued mail`, async () => {
  const clock = { t: Date.now() };
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }, { now: () => clock.t });
  await srv.app.ready;
  const grant = await issueOAuth(srv.app.repo, srv.app.oauth.resource, A, HOSTED_SCOPES, clock.t, HOSTED_CLIENT);
  const be = new HostedSession(`${srv.base}/mcp`, grant.token, "be", { delivery: false });
  sessions.push(be);
  await be.connect();
  const saved = { handle: be.handle!, id: be.id! };
  await be.call("claim_take", { key: "ticket:ENG-142" });
  clock.t += IDLE_MS + 60_000;
  const bob = await srv.hosted(B, "fe", { delivery: false });
  await bob.call("dm_send", { to: `${A}/be`, body: "while you were out" });

  let agent = be;
  if (mode === "suspended") {
    await be.drop();
    await srv.app.mcp.sessions.sweep();
    expect((await srv.app.repo.hosted.all(srv.app.repo.read)).some(r => r.session_id === saved.id)).toBe(false);
    agent = new HostedSession(`${srv.base}/mcp`, grant.token, null, { delivery: false });
    sessions.push(agent);
    await agent.connect();
    agent.handle = saved.handle;
    agent.id = saved.id;
  }
  const refused = await agent.call("whoami").then(() => undefined, (e: unknown) => e);
  expect(refused).toBeInstanceOf(HostedToolError);
  expect((refused as HostedToolError).code).toBe("session_ended");
  expect(refusalFields(refused as HostedToolError)).toMatchObject({ session: { id: saved.id, reason: "idle" } });
  await drained(srv);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === saved.id).map(a => (a.detail as { reason: string }).reason)).toEqual(["idle"]);

  // The agent binds again with no handle: a new session takes the name, and the address's claim and mail are there.
  agent.handle = undefined;
  agent.id = undefined;
  await agent.bind("be", { create: false });
  expect(agent.id).not.toBe(saved.id);
  const claims = await agent.call<{ key: string; holder: string }[]>("claim_list", {});
  expect(claims.map(c => [c.key, c.holder])).toEqual([["ticket:ENG-142", `${A}/be`]]);
  const inbox = await agent.call<{ unanswered: { body: string }[] }>("dm_inbox", {});
  expect(inbox.unanswered.map(m => m.body)).toEqual(["while you were out"]);
});

// A refusal's fields: its structured content, else its text parsed.
function refusalFields(e: HostedToolError): unknown {
  if (e.result.structuredContent !== undefined) return e.result.structuredContent;
  const first = e.result.content?.find(c => c.type === "text");
  return first?.type === "text" ? JSON.parse(first.text) : undefined;
}

// #1690 §14 test 8, the lapsed half: a held, presented name is alias_held to a second bind (test 9 covers that half);
// once its holder lapses, the bind ends the holder itself (no sweep runs) and takes the name, audited
// hosted.name_taken. "idle": a root with no lease, quiet past the idle window. "expired": a root whose lease lapsed.
// Mutation: either clause of bind's lapsed rule removed (that case's bind stays alias_held).
for (const lapse of ["idle", "expired"] as const) test(`8: a bind takes a name whose holder lapsed (${lapse}): the holder ends ${lapse} and the takeover is audited`, async () => {
  const clock = { t: Date.now() };
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }, { now: () => clock.t });
  await srv.app.ready;
  const holder = await srv.hosted(A, "be", { delivery: lapse === "expired" });
  sessions.push(holder);
  await holder.call("whoami");
  const row = async () => (await srv!.app.repo.hosted.all(srv!.app.repo.read)).find(r => r.session_id === holder.id);
  expect((await row())!.lease_deadline === null).toBe(lapse === "idle");
  // Presented and live: another session's bind is refused.
  const taker = await srv.hosted(A, null, { delivery: false });
  sessions.push(taker);
  await expect(taker.bind("be", { create: false })).rejects.toMatchObject({ code: "alias_held" });
  // Lapsed: past the idle window, or past the lease's deadline (well inside the idle window, so only the lease lapsed).
  clock.t = lapse === "idle" ? clock.t + IDLE_MS + 1 : (await row())!.lease_deadline! + 1;
  await taker.bind("be", { create: false });
  expect(await srv.app.repo.bindings.holderOf(srv.app.repo.read, `${A}/be`)).toBe(taker.id!);
  expect(await row()).toBeUndefined();
  await drained(srv);
  expect((await accessAudits(srv, "hosted.name_taken")).map(a => [a.target, a.detail.from, a.detail.reason])).toEqual([[taker.id, holder.id, lapse]]);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === holder.id).map(a => a.detail.reason)).toEqual([lapse]);
});

// #1690 §14 test 26: a session read with a handle renews the session: one making only whoami {session} calls, each
// inside the idle window of the last, outlives the window several times over. A principal read (no handle) writes no
// audit row and renews nothing: the same calls without the handle leave the root to end idle.
// Mutation: the call's touch skipped (touchRow writing nothing; the first sweep past one window ends the root).
test("26: whoami {session} renews its session past the idle window; a principal read writes no audit row and renews nothing", async () => {
  const clock = { t: Date.now() };
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } }, { now: () => clock.t });
  await srv.app.ready;
  const be = await srv.hosted(A, "be", { delivery: false });
  sessions.push(be);
  const live = async () => (await srv!.app.repo.hosted.all(srv!.app.repo.read)).some(r => r.session_id === be.id);
  for (let i = 0; i < 4; i++) {
    clock.t += IDLE_MS / 2;
    await be.call("whoami");
    await srv.app.mcp.sessions.sweep();
    expect(await live()).toBe(true);
  }
  const seen = (await srv.app.repo.hosted.all(srv.app.repo.read)).find(r => r.session_id === be.id)!.last_seen_at;
  await drained(srv);
  const audited = async () => { await drained(srv!); return (await rows<{ n: number }>(srv!, "SELECT count(*) AS n FROM access_log"))[0]!.n; };
  const before = await audited();
  for (let i = 0; i < 3; i++) {
    clock.t += IDLE_MS / 2;
    expect(await be.call("whoami", { session: undefined })).toMatchObject({ id: null });
    for (const tool of ["board_list", "peer_list"]) await be.call(tool, { session: undefined });
    expect(await audited()).toBe(before);
    expect((await srv.app.repo.hosted.all(srv.app.repo.read)).find(r => r.session_id === be.id)?.last_seen_at ?? seen).toBe(seen);
  }
  await srv.app.mcp.sessions.sweep();
  expect(await live()).toBe(false);
  await drained(srv);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === be.id).map(a => a.detail.reason)).toEqual(["idle"]);
});
