import { DEFAULT_HELLO_LIMIT, DEFAULT_AUTH_FAIL_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StartFailed, startLimits, startServer } from "./app.ts";
import { openDatabase } from "./db.ts";
import { sessionEndPort } from "./session_end.ts";
import { hashToken, mintToken } from "./auth.ts";
import { Database } from "bun:sqlite";
import { until } from "../../tests/support/until.ts";

import { issueOAuth } from "../../tests/helpers/oauth.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import { child, mint } from "../../tests/support/hosted_mint.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";
import { RELEASE_HEADER } from "../shared/http.ts";
import { RELEASE } from "../shared/release.ts";

const hostname = "127.0.0.1";

for (const trusted of [true, false]) test(`OAuth address limits use the actual app's trusted proxy decision, trusted=${trusted}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-oauth-rate-"));
  let app: ReturnType<typeof startServer> | undefined;
  let clock = Date.now();
  try {
    app = startServer({
      store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0,
      googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: "https://rate.example.com",
      messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT,
      trustedProxies: trusted ? DEFAULT_TRUSTED_PROXIES : [], oauthLimit: { burst: 1, perSec: 1 }, oauthGlobalLimit: { burst: 10, perSec: 1 },
    }, { hostname, background: false, oauth: { now: () => clock } });
    const request = (ip: string) => fetch(`http://${hostname}:${app!.server.port}/oauth/unknown?secret=not-for-audit`, { headers: { "X-Forwarded-For": ip } });
    expect((await request("198.51.100.1")).status).toBe(405);
    const refused = await request("198.51.100.1");
    expect(refused.status).toBe(429); expect(refused.headers.get("retry-after")).toBe("1");
    expect((await request("198.51.100.2")).status).toBe(trusted ? 405 : 429);
    expect((await request("198.51.100.1")).status).toBe(429);
    const audit = () => app!.db.query<{ action: string; detail: string }, []>("SELECT action, detail FROM access_log WHERE action LIKE 'oauth.rate%'").all();
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.detail).toContain('"scope":"address"');
    expect(JSON.stringify(audit())).not.toContain("not-for-audit");
    clock += 1000;
    expect((await request("198.51.100.1")).status).toBe(405);
    expect(audit().filter(row => row.action === "oauth.rate_limit_ended")).toHaveLength(1);
  } finally {
    await app?.stop(); app?.db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

const restartConfig = (dir: string) => ({ store: { kind: "sqlite" as const, path: join(dir, "bus.db") }, blobDir: join(dir, "blobs"), httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: "https://restart.example.com", messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES });

// A bound root with a child and an open delivery lease on a real server.
async function leasedRoot(app: ReturnType<typeof startServer>) {
  const issued = await issueOAuth(app.repo, app.oauth.resource, "you@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), OPENCODE_CLIENT);
  const principal = await app.oauth.authenticate(new Request("http://localhost/mcp", { headers: { Authorization: `Bearer ${issued.token}` } }));
  if (principal instanceof Response) throw new Error("fixture unauthorized");
  const context = await mint(app.mcp.sessions, principal, "be");
  await child(app.mcp.sessions, principal, context, "child");
  const lease = await app.mcp.delivery.open(principal, context);
  return { principal, context, lease };
}

const restartCredits = (app: ReturnType<typeof startServer>) => app.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action='hosted.lease_restart_credit'").all().map(row => JSON.parse(row.detail));
const serverStarts = (app: ReturnType<typeof startServer>) => app.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action='server.started' ORDER BY id").all().map(row => JSON.parse(row.detail));

// Between the stop and the restart the test rewrites the stopped server's
// liveness and the lease, so a 5- or 20-minute outage costs no wall time (#423).
for (const scenario of ["credited", "capped", "idle", "expired", "no-heartbeat"] as const) test(`actual server restart credits downtime to a live lease: ${scenario}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-restart-"));
  const config = restartConfig(dir);
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    const { principal, context, lease } = await leasedRoot(app);
    await app.stop(); app = undefined;
    const alive = Date.now() - (scenario === "idle" ? 20 * 60_000 : 300_000);
    const outage = new Database(config.store.path);
    try {
      if (scenario === "no-heartbeat") outage.run("DELETE FROM server_state");
      else outage.run("UPDATE server_state SET value = ? WHERE key = 'alive_at'", [alive]);
      if (scenario === "idle") outage.run("UPDATE hosted_sessions SET lease_deadline = NULL, last_seen_at = ? WHERE root_session_id IS NULL", [alive - 60_000]);
      else {
        // credited: 20s left at the last heartbeat; capped: 200s left, more
        // than a TTL past now once credited; no-heartbeat: 20s left now;
        // expired: the lease lapsed while the server was still up.
        const deadline = { credited: alive + 20_000, capped: alive + 200_000, expired: alive - 1, "no-heartbeat": Date.now() + 20_000 }[scenario];
        outage.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE root_session_id IS NULL", [deadline]);
      }
    } finally { outage.close(); }
    const before = Date.now();
    app = startServer(config, { hostname, background: false }); await app.ready;
    const after = Date.now();
    const rows = await app.repo.hosted.all(app.repo.read);
    const credits = restartCredits(app);
    const released = () => app!.db.query<{ count: number }, []>("SELECT count(*) AS count FROM binding_events WHERE event='released' AND detail='expired'").get()?.count;
    expect(await app.repo.hosted.aliveAt(app.repo.read)).toBeGreaterThanOrEqual(before);
    // Every start is audited, credited or not; a fresh database has no heartbeat.
    const starts = serverStarts(app);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toEqual({ alive_at: null, now: expect.any(Number), downtime_ms: null, credited: 0 });
    if (scenario === "no-heartbeat") expect(starts[1]).toEqual({ alive_at: null, now: expect.any(Number), downtime_ms: null, credited: 0 });
    else {
      expect(starts[1]).toEqual({ alive_at: alive, now: expect.any(Number), downtime_ms: starts[1].now - alive, credited: scenario === "expired" ? 0 : 1 });
      expect(starts[1].now).toBeGreaterThanOrEqual(before);
    }
    if (scenario === "expired") {
      expect(rows).toEqual([]);
      expect(credits).toEqual([]);
      expect(released()).toBe(1);
      await app.mcp.sessions.sweep();
      expect(released()).toBe(1);
      return;
    }
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.ownership_id === lease.ownership)).toBe(true);
    const root = rows.find(row => !row.root_session_id)!;
    if (scenario === "idle") {
      expect(root.lease_deadline).toBeNull();
      expect(root.last_seen_at).toBeGreaterThanOrEqual(before - 60_000);
      expect(root.last_seen_at).toBeLessThanOrEqual(after - 60_000);
      expect(credits).toEqual([{ ownership: lease.ownership, client_id: OPENCODE_CLIENT, field: "last_seen_at", before: alive - 60_000, after: root.last_seen_at, downtime_ms: expect.any(Number) }]);
      expect(credits[0].downtime_ms).toBeGreaterThanOrEqual(before - alive);
    } else {
      const deadline = root.lease_deadline!;
      if (scenario === "credited") {
        expect(deadline).toBeGreaterThanOrEqual(before + 20_000);
        expect(deadline).toBeLessThanOrEqual(after + 20_000);
        expect(credits).toEqual([{ ownership: lease.ownership, client_id: OPENCODE_CLIENT, field: "lease_deadline", before: alive + 20_000, after: deadline, downtime_ms: deadline - alive - 20_000 }]);
      } else if (scenario === "capped") {
        expect(deadline).toBeGreaterThanOrEqual(before + 30_000);
        expect(deadline).toBeLessThanOrEqual(after + 30_000);
        expect(credits).toEqual([{ ownership: lease.ownership, client_id: OPENCODE_CLIENT, field: "lease_deadline", before: alive + 200_000, after: deadline, downtime_ms: expect.any(Number) }]);
        expect(credits[0].downtime_ms).toBeGreaterThan(deadline - alive - 200_000);
      } else {
        expect(deadline).toBeLessThanOrEqual(before + 20_000);
        expect(credits).toEqual([]);
      }
    }
    expect(released()).toBe(0);
    expect(await app.application.aliasHolderId(app.application.repo.read, "you@example.com/be")).not.toBeNull();
    expect(app.db.query<{ count: number }, []>("SELECT count(*) AS count FROM binding_events WHERE event='bound'").get()?.count).toBe(1);
    if (scenario !== "idle") expect((await app.mcp.delivery.open(principal, context)).ownership).toBe(lease.ownership);
  } finally { await app?.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("a clean stop records its time, so a quick restart credits nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-clean-stop-"));
  const config = restartConfig(dir);
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    await leasedRoot(app);
    const deadline = (await app.repo.hosted.all(app.repo.read)).find(row => !row.root_session_id)!.lease_deadline!;
    const stopping = Date.now();
    await app.stop(); app = undefined;
    const stopped = Date.now();
    const outage = new Database(config.store.path);
    try {
      const alive = outage.query<{ value: number }, []>("SELECT value FROM server_state WHERE key = 'alive_at'").get()!.value;
      expect(alive).toBeGreaterThanOrEqual(stopping);
      expect(alive).toBeLessThanOrEqual(stopped);
    } finally { outage.close(); }
    app = startServer(config, { hostname, background: false }); await app.ready;
    expect((await app.repo.hosted.all(app.repo.read)).find(row => !row.root_session_id)!.lease_deadline).toBe(deadline);
    expect(restartCredits(app)).toEqual([]);
  } finally { await app?.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("a second opener during a credited restart doesn't credit the outage again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-credit-once-"));
  const config = restartConfig(dir);
  let app: ReturnType<typeof startServer> | undefined, second: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    await leasedRoot(app);
    await app.stop(); app = undefined;
    const alive = Date.now() - 300_000;
    const outage = new Database(config.store.path);
    try {
      outage.run("UPDATE server_state SET value = ? WHERE key = 'alive_at'", [alive]);
      outage.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE root_session_id IS NULL", [alive + 20_000]);
    } finally { outage.close(); }
    app = startServer(config, { hostname, background: false }); await app.ready;
    const credited = (await app.repo.hosted.all(app.repo.read)).find(row => !row.root_session_id)!.lease_deadline!;
    // Two servers can't share a SQLite file (#1752), but a Postgres store has no instance lock yet (#1754): the second
    // opener is a server on an unlocked open of the same file, standing in for one on the same database.
    second = startServer(config, { hostname, background: false, repo: openDatabase(config.store.path, { blobDir: config.blobDir, sessionEnd: sessionEndPort("team") }).repo }); await second.ready;
    expect(restartCredits(app)).toEqual([expect.objectContaining({ before: alive + 20_000, after: credited })]);
    expect((await second.repo.hosted.all(second.repo.read)).find(row => !row.root_session_id)!.lease_deadline).toBe(credited);
  } finally { await second?.stop(); await app?.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("a start that fails after its own open releases the instance lock (#1752)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-start-fails-"));
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    let failure: unknown;
    try { await startServer({ ...restartConfig(dir), metricsAddr: { hostname: "127.0.0.1", port: taken.port! } }, { hostname, background: false }).stop(); } catch (e) { failure = e; }
    // The unwind runs behind the throw (#1612): its promise settles once the Repo, and with it the lock, is closed.
    expect(failure).toBeInstanceOf(StartFailed);
    await (failure as StartFailed).stopped;
    const app = startServer(restartConfig(dir), { hostname, background: false });
    await app.ready;
    await app.stop();
  } finally { void taken.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

// #1612: a stop step that throws is logged and the rest still run, so stop() reaches the Repo's close and releases the
// lock. Mutation: the step guard removed makes stop() throw synchronously and leaves the lock held.
test("a stop step that throws is logged, and stop still closes the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-stop-step-"));
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = startServer(restartConfig(dir), { hostname, background: false }); await app.ready;
    app.touches.cancelAll = () => { throw new Error("cancel broke"); };
    await app.stop();
    expect(said.mock.calls.some(([line]) => String(line).includes("stop: touch queue cancel failed") && String(line).includes("cancel broke"))).toBe(true);
    const again = startServer(restartConfig(dir), { hostname, background: false }); await again.ready;
    await again.stop();
  } finally { said.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});

test("a running server's liveness heartbeat advances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-heartbeat-"));
  const app = startServer(restartConfig(dir), { hostname, background: false }); await app.ready;
  try {
    const first = (await app.repo.hosted.aliveAt(app.repo.read))!;
    await until(async () => (await app.repo.hosted.aliveAt(app.repo.read))! > first, 5_000);
  } finally { await app.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("an exact-address listener refuses an occupied same-address port", async () => {
  const occupied = Bun.serve({ hostname, port: 0, fetch: () => new Response("other listener") });
  let duplicate: ReturnType<typeof Bun.serve> | undefined;
  let failure: unknown;
  try {
    try {
      duplicate = Bun.serve({ hostname, port: occupied.port, fetch: () => new Response("duplicate") });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "EADDRINUSE" });
  } finally {
    await duplicate?.stop(true);
    await occupied.stop(true);
  }
});

test("an explicit startup hostname binds the application's own fixture URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-listener-"));
  const publicUrl = `https://listener-${randomUUID()}.example.com`;
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer({
      store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0,
      googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl,
      messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES,
    }, { hostname, background: false });
    expect(app.server.hostname).toBe(hostname);
    const response = await fetch(`http://${hostname}:${app.server.port}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ issuer: publicUrl });
  } finally {
    try {
      await app?.stop();
    } finally {
      app?.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a start option overrides the config's limit, and an explicit undefined one doesn't wipe it (#385 item 14)", () => {
  const config = { helloLimit: { burst: 3, perSec: 1 }, hostedRequestLimit: { burst: 7, perSec: 2 }, hostedSubscriberLimit: { burst: 11, perSec: 5 } };
  expect(startLimits(config, { helloLimit: undefined, hostedRequestLimit: undefined, hostedSubscriberLimit: undefined })).toMatchObject(config);
  expect(startLimits(config, { hostedSubscriberLimit: { burst: 13, perSec: 6 } })).toMatchObject({ hostedSubscriberLimit: { burst: 13, perSec: 6 }, hostedRequestLimit: config.hostedRequestLimit });
  expect(startLimits(config, { helloLimit: { burst: 9, perSec: 9 } })).toMatchObject({ helloLimit: { burst: 9, perSec: 9 }, hostedRequestLimit: config.hostedRequestLimit });
  // delegate's limits come from the config too (#252).
  const delegate = { delegateLimit: { burst: 5, perSec: 0.5 }, delegateOpenCap: 4 };
  expect(startLimits({ ...config, ...delegate }, { delegateLimit: undefined })).toMatchObject(delegate);
  expect(startLimits({ ...config, ...delegate }, { delegateOpenCap: 9 })).toMatchObject({ ...delegate, delegateOpenCap: 9 });
});

test("startLimits hands the configured global watch cap to the application's board observers (#805 F-06)", () => {
  const hostedCaps = { sessions: { global: 4096, perContext: 256 }, leases: { global: 256, perContext: 32 }, watches: { global: 5000, perSession: 64 } };
  expect(startLimits({ helloLimit: { burst: 3, perSec: 1 }, hostedRequestLimit: { burst: 7, perSec: 2 }, hostedCaps }, {})).toMatchObject({ observerCap: 5000 });
});

test("a started server's hosted MCP surface takes its session caps from the config (#805 F-06)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-caps-"));
  let app: ReturnType<typeof startServer> | undefined;
  try {
    const hostedCaps = { sessions: { global: 5000, perContext: 300 }, leases: { global: 256, perContext: 32 }, watches: { global: 1024, perSession: 32 } };
    app = startServer({ ...restartConfig(dir), hostedCaps }, { hostname, background: false }); await app.ready;
    expect(app.mcp.sessions.limits).toMatchObject({ context: 300, global: 5000 });
  } finally {
    await app?.stop();
    app?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit observerCap start option overrides the configured watch cap (#805 F-06)", () => {
  const hostedCaps = { sessions: { global: 4096, perContext: 256 }, leases: { global: 256, perContext: 32 }, watches: { global: 5000, perSession: 64 } };
  expect(startLimits({ helloLimit: { burst: 3, perSec: 1 }, hostedRequestLimit: { burst: 7, perSec: 2 }, hostedCaps }, { observerCap: 5 })).toMatchObject({ observerCap: 5 });
});

// #807 P3 A4: the startup writes are queued, and the listener serves nothing until they've committed: a request that
// arrives first waits for `ready`. The pause holds `ready` open after the writes, so the request is in flight while it is.
test("a request that arrives before the startup writes commit waits for them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-ready-"));
  const release = join(dir, "release");
  const log = spyOn(console, "error").mockImplementation(() => {});
  process.env.BUS_TEST_PAUSE = "server:ready"; process.env.BUS_TEST_PAUSE_FILE = release;
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(restartConfig(dir), { hostname, background: false });
    let ready = false;
    void app.ready.then(() => { ready = true; });
    await until(() => log.mock.calls.some(([line]) => String(line).includes("test pause hit: server:ready")), 5_000, "the startup pause");
    let answered = false;
    const health = fetch(`http://${hostname}:${app.server.port}/healthz`).then(res => { answered = true; return res.status; });
    // A window, not a sync point: nothing in the server signals that a gated request is parked.
    await Bun.sleep(200);
    expect([ready, answered]).toEqual([false, false]);
    writeFileSync(release, "");
    expect(await health).toBe(200);
    expect(ready).toBe(true);
  } finally {
    writeFileSync(release, "");
    delete process.env.BUS_TEST_PAUSE; delete process.env.BUS_TEST_PAUSE_FILE;
    log.mockRestore();
    await app?.stop(); rmSync(dir, { recursive: true, force: true });
  }
});

// A startup write that fails rejects `ready`; `stop` still resolves (it waits for the writes to settle, not to
// succeed), and a request then gets the bare 500 rather than a served answer. The trigger fails hosted's downtime
// credit, which writes the heartbeat row on every start.
test("a startup write that fails rejects ready, and the server stops and serves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-ready-fail-"));
  const config = restartConfig(dir);
  const log = spyOn(console, "error").mockImplementation(() => {});
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    await app.stop(); app = undefined;
    const db = new Database(config.store.path);
    // Not the open's own child-roots watermark (#540, db.ts recordChildRoots): failing that fails the open itself.
    db.run("CREATE TRIGGER fail_state_insert BEFORE INSERT ON server_state WHEN NEW.key <> 'child_roots_audit_id' BEGIN SELECT RAISE(ABORT, 'startup write refused'); END");
    db.run("CREATE TRIGGER fail_state_update BEFORE UPDATE ON server_state WHEN NEW.key <> 'child_roots_audit_id' BEGIN SELECT RAISE(ABORT, 'startup write refused'); END");
    db.close();

    app = startServer(config, { hostname, background: false });
    expect(await app.ready.then(() => "resolved", (e: Error) => e.message)).toContain("startup write refused");
    expect((await fetch(`http://${hostname}:${app.server.port}/healthz`)).status).toBe(500);
    await app.stop(); app = undefined;
  } finally {
    log.mockRestore();
    await app?.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true });
  }
});

// #1085: the startup leftover-session ends (#807 P3 A1) reject `ready` when their whole write fails, not only a
// per-ID end, which rolls back alone in its savepoint and is audited id.end_failed. The triggers fail the leftover's
// end and then that audit, which is written on the write's own Tx, so the write rolls back whole. Two untriggered
// leftovers, one before the failing one in both rowid and id order, stay unended only if the whole write rolls back.
test("a startup leftover-session ends write that fails rejects ready, and the server stops and serves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-ready-ends-"));
  const config = restartConfig(dir);
  const leftover = "77777777-7777-4777-8777-777777777777";
  const clean = ["00000000-0000-4000-8000-000000000000", "ffffffff-ffff-4fff-8fff-ffffffffffff"];
  const log = spyOn(console, "error").mockImplementation(() => {});
  let app: ReturnType<typeof startServer> | undefined;
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    await app.stop(); app = undefined;
    const db = new Database(config.store.path);
    for (const id of [clean[0], leftover, clean[1]]) db.run("INSERT INTO ids (id, started_at, last_seen) VALUES (?, ?, ?)", [id, Date.now(), Date.now()]);
    db.run(`CREATE TRIGGER fail_leftover_end BEFORE UPDATE ON ids WHEN OLD.id = '${leftover}' BEGIN SELECT RAISE(ABORT, 'leftover end refused'); END`);
    db.run("CREATE TRIGGER fail_end_audit BEFORE INSERT ON access_log WHEN NEW.action = 'id.end_failed' BEGIN SELECT RAISE(ABORT, 'ends write refused'); END");
    db.close();

    app = startServer(config, { hostname, background: false });
    expect(await app.ready.then(() => "resolved", (e: Error) => e.message)).toContain("ends write refused");
    expect((await fetch(`http://${hostname}:${app.server.port}/healthz`)).status).toBe(500);
    await app.stop(); app = undefined;
    const after = new Database(config.store.path, { readonly: true });
    for (const id of [leftover, ...clean]) expect(after.query<{ ended_at: number | null }, [string]>("SELECT ended_at FROM ids WHERE id = ?").get(id)).toEqual({ ended_at: null });
    after.close();
  } finally {
    log.mockRestore();
    await app?.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true });
  }
});

// F-04: a dev sign-in token must not outlive dev auth. A restart without it
// revokes every dev token, and turning dev auth back on doesn't revive them;
// a token from the real sign-in survives.
test("a server started without dev auth revokes dev sign-in tokens for good", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gb-dev-revoke-"));
  const config = restartConfig(dir);
  let app: ReturnType<typeof startServer> | undefined;
  const whoami = (token: string) => fetch(`http://${hostname}:${app!.server.port}/api/whoami`, { headers: { Authorization: `Bearer ${token}`, [RELEASE_HEADER]: RELEASE } }).then(res => res.status);
  try {
    app = startServer(config, { hostname, background: false }); await app.ready;
    const login = await fetch(`http://${hostname}:${app.server.port}/api/auth/dev-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "you@example.com" }) });
    expect(login.status).toBe(200);
    const dev = (await login.json() as { session_token: string }).session_token;
    const real = mintToken();
    const repo = app.repo;
    await seed(repo, async tx => repo.sessions.create(tx, (await repo.users.upsertByEmail(tx, "them@example.com", null)).id, hashToken(real), "grayboard/1.0"));
    expect(await whoami(dev)).toBe(200);
    await app.stop(); app = undefined;

    app = startServer({ ...config, devAuth: false }, { hostname, background: false }); await app.ready;
    expect(await whoami(dev)).toBe(401);
    expect(await whoami(real)).toBe(200);
    const revoked = app.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action = 'auth.dev_sessions_revoked'").all();
    expect(revoked.map(row => JSON.parse(row.detail))).toEqual([{ count: 1 }]);
    await app.stop(); app = undefined;

    app = startServer(config, { hostname, background: false }); await app.ready;
    expect(await whoami(dev)).toBe(401);
    expect(await whoami(real)).toBe(200);
  } finally { await app?.stop(); rmSync(dir, { recursive: true, force: true }); }
});
