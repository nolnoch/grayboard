// #807 P1b-4c: the CLI's HTTP routes and the session touch write through the server's write queue (D4). A request
// that arrives while another body holds the queue waits behind it, instead of opening a transaction beside it.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createTouchQueue, hashToken, verifySessionToken } from "./auth.ts";
import { TestServer } from "../../tests/support/server.ts";
import { handleHttp } from "./http.ts";
import { createTeamOps } from "./team_ops.ts";
import { boardAccess } from "./access.ts";
import type { Config } from "./config.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { until } from "../../tests/support/until.ts";
import { seed } from "../../tests/support/seed.ts";
import { runRetention } from "./retention.ts";
import { execOn, txSpy } from "../../tests/support/repo_sql.ts";
import { holdWrites } from "../../tests/support/write_hold.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

test("#807: a session touch that fires while another body holds the write queue waits behind it", async () => {
  const srv = await TestServer.open();
  cleanups.push(() => srv.stop());
  const repo = srv.app.repo;
  const touches = createTouchQueue();
  cleanups.push(() => touches.cancelAll());
  const session = await seed(repo, async tx => {
    const user = await repo.users.upsertByEmail(tx, "you@example.com", null);
    const created = await repo.sessions.create(tx, user.id, hashToken("raw-token"), "test");
    await execOn(tx, "UPDATE sessions SET last_used_at = 0 WHERE id = ?", created.id);
    return created;
  });
  const lastUsed = async () => (await repo.sessions.findById(repo.read, session.id))!.last_used_at;
  const touched = spyOn(repo.sessions, "touch");
  const holder = holdWrites(srv);
  cleanups.push(() => holder.release());
  // The hold is a repo.write itself: taken before the spy, so the spy sees only the touch's post.
  const posted = spyOn(repo, "post");
  expect(await verifySessionToken("raw-token", repo, touches, 0, 0)).not.toBeNull();
  await until(() => posted.mock.calls.length > 0, 5000, "the scheduled touch was posted");
  // Long enough for the posted write to commit on either backend if nothing held the queue.
  await Bun.sleep(100);
  expect(touched).not.toHaveBeenCalled();
  posted.mockRestore();
  holder.release();
  await holder.done;
  await until(() => touched.mock.calls.length > 0, 5000, "the touch ran after the holder released");
  expect(await lastUsed()).toBeGreaterThan(0);
  touched.mockRestore();
});

test("#807: a team route that arrives while another body holds the write queue waits, then writes in its own transaction", async () => {
  const srv = await TestServer.open();
  cleanups.push(() => srv.stop());
  const token = await srv.login("you@example.com");
  // The hold is a repo.write itself: taken before the spy, so the spy counts only the route's.
  const holder = holdWrites(srv);
  cleanups.push(() => holder.release());
  const write = spyOn(srv.app.repo, "write");
  const created = srv.api(token, "POST", "/api/teams", { name: "core" });
  await until(() => write.mock.calls.length > 0, 5000, "the team route reached the write queue");
  // Long enough for the route's write to commit on either backend if nothing held the queue.
  await Bun.sleep(100);
  expect((await srv.app.repo.teams.findByName(srv.app.repo.read, "core"))).toBeFalsy();
  holder.release();
  await holder.done;
  expect(await created).toMatchObject({ status: 201, body: { name: "core" } });
  expect((await srv.app.repo.teams.findByName(srv.app.repo.read, "core"))).toBeTruthy();
  write.mockRestore();
});

for (const [route, action] of [["revoke-session", "auth.session_revoked"], ["disable-user", "auth.user_disabled"]] as const) {
  test(`#807: an admin ${route} whose transaction rolls back leaves the user's live sessions connected`, async () => {
    const srv = await TestServer.open();
    cleanups.push(() => srv.stop());
    const repo = srv.app.repo;
    const touches = createTouchQueue();
    cleanups.push(() => touches.cancelAll());
    const config: Config = {
      store: srv.config.store, blobDir: srv.config.blobDir, httpPort: 0,
      devAuth: true, publicUrl: "http://localhost", googleClientId: "dev", googleClientSecret: "",
      messageRetentionDays: 90, auditRetentionDays: 90, admins: ["root@example.com"], helloLimit: DEFAULT_HELLO_LIMIT,
      authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES, orgDomain: "example.com",
    };
    const disconnected: number[] = [];
    const accessChanged = async () => {};
    const hooks = { disconnectUser: (id: number) => { disconnected.push(id); }, accessChanged, teams: createTeamOps({ repo, config, accessChanged, now: () => repo.now() }) };
    const call = (path: string, body: unknown, token?: string) => handleHttp(
      new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {} }),
      repo, boardAccess(repo, "team"), config, touches, () => {}, undefined, hooks, "127.0.0.1");
    const login = async (email: string) => (await (await call("/api/auth/dev-login", { email })).json() as { session_token: string }).session_token;
    const root = await login("root@example.com");
    const bobToken = await login("bob@example.com");
    // The change lands, then the audit row after it fails: the transaction rolls back.
    const write = repo.audit.write.bind(repo.audit);
    const audit = spyOn(repo.audit, "write").mockImplementation((tx, row) => {
      if (row.action === action) throw new Error("disk full");
      write(tx, row);
    });
    await expect(call(`/api/admin/${route}`, { email: "bob@example.com" }, root)).rejects.toThrow("disk full");
    audit.mockRestore();
    expect(disconnected).toEqual([]);
    const bob = (await repo.users.findByEmail(repo.read, "bob@example.com"))!;
    // Rolled back: no audit row, bob still enabled and signed in.
    expect(await repo.audit.last(repo.read, action, "bob@example.com")).toBeUndefined();
    expect(bob.disabled_at).toBeNull();
    expect((await handleHttp(new Request("http://localhost/api/whoami", { headers: { Authorization: `Bearer ${bobToken}` } }),
      repo, boardAccess(repo, "team"), config, touches, () => {}, undefined, hooks, "127.0.0.1")).status).toBe(200);
    const ok = await call(`/api/admin/${route}`, { email: "bob@example.com" }, root);
    expect(ok.status).toBe(200);
    expect(disconnected).toEqual([bob.id]);
  });
}

// #807 P1c-15c-1: the claim, identity and team routes reach core's helpers through `repo.coreOn(handle)`: their write
// body's `Tx` inside it, the pool outside (the claim list). P3 B1a: and their binding reads through `repo.bindings`, the same way.
// P3 B5b1: the identity, team and Slack-free alias routes write boards through `repo.boards` and never reach core.
// B5b3c: nor does the claim call, which runs the server's claim port (callClaimTool) on its body's Tx.
test("#807 P1c-15c-1: claim, identity and team routes reach the store on their body's Tx", async () => {
  const srv = await TestServer.open({ admins: ["you@example.com"] });
  cleanups.push(() => srv.stop());
  const { repo } = srv.app;
  const txs = txSpy(srv);
  cleanups.push(() => txs.restore());
  const you = await srv.login("you@example.com"), bob = await srv.login("bob@example.com");
  const checks: { route: string; op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  let route = "";
  const bindingSpies = [repo.bindings, repo.claims, repo.boards].flatMap(group => (Object.keys(group) as (keyof typeof group)[]).map(name => {
    const own = (group[name] as (...a: unknown[]) => unknown).bind(group);
    return spyOn(group, name as never).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      checks.push({ route, op: String(name), inTxn: txs.open, handle: r === repo.read ? "pool" : "tx" });
      return own(r, ...rest);
    }) as never);
  }));
  // The gate's binding read, and the admin re-check's hold (#1695, #1699 S2): the hold must run on the create's Tx.
  const bindingOf = repo.roles.bindingOf.bind(repo.roles), hold = repo.roles.hold.bind(repo.roles);
  const roleSpy = spyOn(repo.roles, "bindingOf").mockImplementation((r, ...rest) => {
    checks.push({ route, op: "bindingOf", inTxn: txs.open, handle: r === repo.read ? "pool" : "tx" });
    return bindingOf(r, ...rest);
  });
  const holdSpy = spyOn(repo.roles, "hold").mockImplementation((tx, id) => {
    checks.push({ route, op: "hold", inTxn: txs.open, handle: tx === repo.read ? "pool" : "tx" });
    return hold(tx, id);
  });
  const original = repo.coreOn.bind(repo);
  const spy = spyOn(repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => {
    checks.push({ route, op: "coreOn", inTxn: txs.open, handle: h === repo.read ? "pool" : "tx" });
    return original(h);
  }) as never);
  const call = async (name: string, token: string, method: string, path: string, body?: unknown, status = 200) => {
    route = name;
    expect((await srv.api(token, method, path, body)).status).toBe(status);
  };
  try {
    await call("team create", you, "POST", "/api/teams", { name: "core" }, 201);
    // bob's alias makes the join and leave loops (follow, unsubscribe) run.
    await call("bob identity", bob, "POST", "/api/identities", { name: "helper" }, 201);
    await call("team add", you, "POST", "/api/teams/core/add", { member: "bob@example.com" });
    await call("identity create", you, "POST", "/api/identities", { name: "agent" }, 201);
    await call("claim call", you, "POST", "/api/claims/call", { as: "agent", tool: "claim_take", args: { key: "k" } });
    // A session-ID `as` reaches ownAddress's ID branch, which reads the `ids` row on the claim call's Tx.
    route = "seed";
    await seed(repo, async tx => { await repo.bindings.registerId(tx, { id: "id:0000000000001", principal: "you@example.com", launcher: false }); });
    await call("claim call as id", you, "POST", "/api/claims/call", { as: "id:0000000000001", tool: "claim_take", args: { key: "j" } });
    await call("claim list", you, "GET", "/api/claims");
    await call("identity delete", you, "DELETE", "/api/identities/agent");
    await call("team create-alias", you, "POST", "/api/teams/core/create-alias", { name: "bot" }, 201);
    await call("team delete-alias", you, "POST", "/api/teams/core/delete-alias", { name: "bot" });
    await call("team remove", you, "POST", "/api/teams/core/remove", { member: "bob@example.com" });
    await call("team add again", you, "POST", "/api/teams/core/add", { member: "bob@example.com" });
    await call("team leave", bob, "POST", "/api/teams/core/leave");
    await call("service create", you, "POST", "/api/admin/services", { name: "ingest", owners: ["you@example.com"] }, 201);
    // bob, a role-granted admin, so the route re-checks his org_admin on its Tx (a bootstrap admin skips it).
    await call("org admin grant", you, "POST", "/api/admin/roles/grant", { role: "org_admin", principal: "bob@example.com" }, 201);
    await call("service create-alias", bob, "POST", "/api/admin/services/create-alias", { service: "ingest", name: "w-1" }, 201);
    const inBody = ["team create", "team add", "identity create", "claim call", "claim call as id", "identity delete", "team create-alias", "team delete-alias", "team remove", "team leave", "service create-alias"];
    // Each in-body route reached the store at least once, so the last check isn't vacuous for it.
    expect(inBody.filter(r => !checks.some(c => c.route === r && c.handle === "tx"))).toEqual([]);
    // B5b1/B5b3c: no route reaches core.
    expect(checks.filter(c => c.op === "coreOn" && c.route !== "seed").map(c => c.route)).toEqual([]);
    const boardOps = (r: string) => checks.filter(c => c.route === r && c.op in repo.boards).map(c => `${c.op}:${c.handle}`);
    // The name's board check, then the board ensured twice (teamCreate's own and the join's).
    expect(boardOps("team create")).toEqual(["get:tx", "ensure:tx", "ensure:tx"]);
    // bob's alias follows the team board: its visibility read on the join's Tx, then the subscription.
    expect(boardOps("team add")).toEqual(["ensure:tx", "isSubscribed:tx", "get:tx", "setSubscription:tx"]);
    expect(boardOps("team remove")).toEqual(["unsubscribeScope:tx"]);
    expect(boardOps("team leave")).toEqual(["unsubscribeScope:tx"]);
    // B2: the claim list reads through repo.claims, on the pool.
    expect(checks.some(c => c.route === "claim list" && c.op === "list" && c.handle === "pool")).toBe(true);
    // B1a: the ID branch's row, the alias-in-use checks and the claim's address set read on the body's Tx.
    // The expiry timer's re-arm (`nextExpiry`) runs detached after a claim call's commit, so its route label is whichever
    // call is current when it lands: it is left out of the per-route reads and must read on the pool, outside any body.
    expect(checks.filter(c => c.op === "nextExpiry" && (c.handle !== "pool" || c.inTxn))).toEqual([]);
    const reads = (r: string) => checks.filter(c => c.route === r && c.op !== "nextExpiry").map(c => `${c.op}:${c.handle}`);
    // Then the take itself: the sweep, the key's row, the upsert and its event, all on the body's Tx; an ID's take
    // first locks its ids row (E4, #807 P3 C10d2-b).
    const take = ["expire:tx", "get:tx", "take:tx", "logEvent:tx"];
    expect(reads("claim call as id")).toEqual(["idRow:tx", "addressSet:tx", "lockLive:tx", ...take]);
    expect(reads("claim call")).toEqual(["userOf:tx", "addressSet:tx", ...take]);
    expect(reads("identity delete")).toEqual(["userOf:tx", "forget:tx"]);
    expect(reads("team delete-alias")).toEqual(["bindingOf:tx", "userOf:tx", "forget:tx"]);
    // #1695: the owner check, then the new name follows the team board on the create's Tx, as a lazy bind's does.
    expect(reads("team create-alias")).toEqual(["bindingOf:tx", "ensure:tx", "isSubscribed:tx", "get:tx", "setSubscription:tx"]);
    // The gate reads org_admin on the pool; the write holds that binding on its Tx (#1699 S2).
    expect(reads("service create-alias")).toEqual(["bindingOf:pool", "hold:tx"]);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { spy.mockRestore(); roleSpy.mockRestore(); holdSpy.mockRestore(); for (const s of bindingSpies) s.mockRestore(); }
});

// #807 P1c-15c-2: the attachment routes and retention reach the store on the handle of their context: a write body's
// `Tx` inside it (the upload's and release's writes, the guarded download's recheck, retention's prunes), the pool
// outside (the download's first access check, the blob sweep's reads). P3 B3: the attachment rows through repo.attachments.
test("#807 P1c-15c-2: attachment routes and retention reach the store on their body's Tx, the pool outside one", async () => {
  const srv = await TestServer.open();
  cleanups.push(() => srv.stop());
  const { repo } = srv.app;
  const txs = txSpy(srv);
  cleanups.push(() => txs.restore());
  const you = await srv.login("you@example.com");
  expect((await srv.api(you, "POST", "/api/identities", { name: "agent" })).status).toBe(201);
  const checks: { route: string; op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  let route = "";
  const groupSpies = [repo.attachments, repo.sessionEnd, repo.boards].flatMap(group => (Object.keys(group) as (keyof typeof group)[]).map(name => {
    const own = (group[name] as (...a: unknown[]) => unknown).bind(group);
    return spyOn(group, name as never).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      checks.push({ route, op: String(name), inTxn: txs.open, handle: r === repo.read ? "pool" : "tx" });
      return own(r, ...rest);
    }) as never);
  }));
  const original = repo.coreOn.bind(repo);
  const spy = spyOn(repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => {
    checks.push({ route, op: "coreOn", inTxn: txs.open, handle: h === repo.read ? "pool" : "tx" });
    return original(h);
  }) as never);
  try {
    route = "upload";
    const up = await srv.uploadAs(you, "agent", "a.txt", "hello");
    expect(up.status).toBe(201);
    route = "download";
    // A guard makes the download recheck access inside its write body, on that body's Tx.
    expect((await srv.downloadAs(you, "agent", up.body.id as number, () => {})).status).toBe(200);
    route = "release";
    expect((await srv.releaseAs(you, "agent", up.body.id as number)).status).toBe(200);
    route = "retention";
    await runRetention(repo, { ...srv.config, messageRetentionDays: 1, auditRetentionDays: 1 }, Date.now() + 30 * 86_400_000);
    // The download's reach reads through repo (P3 B5a1: an unsent upload names no post, so no repo.boards read);
    // retention's post prune goes through repo.boards (P3 B5b1), its ended-ID prune through repo.sessionEnd (P3 B4a).
    const ops = (r: string) => checks.filter(c => c.route === r).map(c => `${c.op}:${c.handle}`);
    expect(ops("upload")).toEqual(["insertUpload:tx"]);
    expect(ops("download")).toEqual(["get:pool", "get:tx"]);
    expect(ops("release")).toEqual(["dropUnsent:tx", "unnamedBlobs:pool", "named:pool", "dropBlobEntry:tx"]);
    expect(ops("retention")).toEqual(["prunePosts:tx", "pruneEnded:tx", "pruneUnbound:tx", "unnamedBlobs:pool"]);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { spy.mockRestore(); for (const s of groupSpies) s.mockRestore(); }
});
