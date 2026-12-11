// #1479: hosted delivery's bind-generation fence across two server instances on one Postgres database. Each instance is
// its own pod as far as the fence goes: its own Repo (pool, write queue, auth LISTEN), Application, hosted sessions and
// delivery, so one instance's commit reaches the other's in-memory holders and leases only through that instance's own
// reads (its backstop reconcile, every RECONCILE_EVERY ticks), never through the committing instance's notices.
// hosted.test.ts's #1473 test pins the same refusal when the unbind runs on the lease's own instance. Without
// GRAYBOARD_TEST_PG_URL it skips.
import { beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppSession } from "../../tests/support/app_session.ts";
import { child, mint, resolved, type Minted } from "../../tests/support/hosted_mint.ts";
import { describePg, pgDatabase, type PgDatabase } from "../../tests/support/pg.ts";
import { blockedOrSettled } from "../../tests/support/pg_race.ts";
import { seed } from "../../tests/support/seed.ts";
import { until } from "../../tests/support/until.ts";
import { ApplicationError, createApplication, KeyedSendMiss } from "./application.ts";
import { writeAudit } from "./audit.ts";
import { createDelivery } from "./delivery.ts";
import { createHostedSessions } from "./hosted.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import type { OAuthPrincipal } from "./oauth.ts";
import { makePgRepo, type PgRepo } from "./pg_repo.ts";
import { atSite, currentSite, RequestAbortedError } from "./store/queue.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { createOAuthServer } from "./oauth.ts";
import { createResources } from "./resources.ts";
import { hashToken } from "./auth.ts";
import { gateCount, type GateMethod, statementTotals } from "./metrics.ts";
import { issueOAuth } from "../../tests/helpers/oauth.ts";
import { hostedPause } from "../../tests/support/hosted-pause.ts";
import { isTx, type Tx } from "./store/tx_base.ts";
import { pgOf } from "./store/pg/tx.ts";
import { insertClaimEvent } from "./store/pg/claims.ts";
import { accessAudits } from "../../tests/support/audit.ts";

// Above the pool's 5 s lock_timeout (pg/tx.ts), so a broken lock fails on its own error, not on Bun's timeout.
setDefaultTimeout(30_000);

const ME = "you@example.com";
// The timer's exclusive bodies (hosted.ts: the sweep and the reconcile), which a test's `defer` holds back.
const timerSite = (site: string | undefined) => site === "sweep" || site === "reconcile";

// One instance on `url`: the hosted MCP layer's composition (mcp.ts createHostedMcp) without its HTTP surface.
async function instance(url: string, side: string) {
  const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
  const repo = await makePgRepo(url, { blobDir, applicationName: `gb-test-${side}`, max: 4 });
  const application = createApplication(repo);
  const hosted = createHostedSessions(application, { isAuthorized: () => true });
  await hosted.ready;
  const delivery = createDelivery(hosted, { isAuthorized: () => true });
  return {
    repo, application, hosted, delivery,
    async [Symbol.asyncDispose]() {
      try { delivery.close(); await hosted.close(); await application.stopExpiry(); await repo.close(); }
      finally { rmSync(blobDir, { recursive: true, force: true }); }
    },
  };
}

describePg("hosted delivery across two instances (Postgres)", () => {
  // Instance A holds the lease and pulled the item; B commits the unbind (alias_holds and the bind_gen bump). A's next
  // pull and its receipt read the row B committed, so both are refused before A has heard of the unbind: its holder
  // still carries the old generation and the lease is still open, so the refusal is the fence's, not a finished lease's.
  // Mutations: delivery.ts `matches` without its bind_gen comparison (A's pull answers the item again); that and
  // receipt's `r.bind_gen !== row.bind_gen` both dropped (the receipt credits fe's cursor); no unbind (the bind_gen precondition fails).
  test("an unbind another instance committed refuses this instance's lease's pull and its receipt of the pulled item; the cursor stays (#1479)", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using a = await instance(db.url, "a");
    await using b = await instance(db.url, "b");
    const user = await seed(a.repo, tx => a.repo.users.upsertByEmail(tx, ME, null));
    await db.sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES ('G1', ${user.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb)`;
    const principal: OAuthPrincipal = { authed: { user_id: user.id, user_email: user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: "G1", accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
    // fe and be, so the root keeps a hold (and its holder session) after fe goes.
    const root = await mint(a.hosted, principal, "fe");
    const rootId = root.id;
    await a.hosted.bind(principal, root, { name: "be", create: true });
    const lease = await a.delivery.open(principal, root);
    const sender = new AppSession(a.application, a.repo, principal.authed, "sender", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "to fe");
      const issued = await a.delivery.pending(principal, root, lease.capability);
      expect(issued).toHaveLength(1);
      const before = a.hosted.holder(rootId)!;
      expect(before.generation).toBe(lease.bind_gen);

      await b.hosted.unbind(principal, root, { name: "fe" });
      const after = (await b.repo.hosted.get(b.repo.read, rootId))!;
      expect(after.bind_gen).toBeGreaterThan(lease.bind_gen);
      expect((await db.sql`SELECT address FROM alias_holds ORDER BY address`).map((r: { address: string }) => r.address)).toEqual([`${ME}/be`, `${ME}/sender`]);

      await expect(a.delivery.pending(principal, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
      await expect(a.delivery.receipt(principal, root, lease.capability, issued.map(item => item.id))).rejects.toHaveProperty("code", "not_found");
      expect(await a.repo.cursors.directFor(a.repo.read, `${ME}/fe`)).toBe(0);
      // A hasn't heard of the unbind: its holder is the old generation's and the lease is still open.
      expect(a.hosted.holder(rootId)).toEqual(before);
      expect(a.delivery.activeLeaseCount).toBe(1);
    } finally { sender.close(); }
  });
});

// #1510 chunk 2: the keyed write sites on Postgres (docs/future/postgres-server.md D4). A hosted call's end-of-call touch
// (hosted.ts touchAfter) is keyed by its root: touches of different roots overlap, a root's and its child's don't, and
// every exclusive body (an end, a bind, a revoke, a sweep) waits for a running touch. A posted audit (audit.ts
// writeAudit) is keyed by its subject and overlaps a touch. The touch is held inside its keyed body by a gate on the
// hosted store's touch UPDATE; every wait has a deadline. Without GRAYBOARD_TEST_PG_URL it skips.
const T0 = 1_800_000_000_000;
// Past TOUCH_EVERY_MS (hosted.ts), so a call's end touches its rows.
const LATER = 6_000;

type Gate = { open(): void; wait: Promise<void> };
function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

// One server's hosted composition on `url` (as `instance` above) with an injected clock, the hosted store's touch
// UPDATE gated in keyed bodies, and its exclusive bodies recorded.
async function keyedInstance(url: string) {
  const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
  let clock = T0;
  const repo: PgRepo = await makePgRepo(url, { blobDir, applicationName: "gb-test-keyed-sites", max: 4, now: () => clock });
  const q = repo.writeQueue;
  const store = repo.hosted;
  // The touch gate: an end-of-call touch's UPDATE (a keyed body at the queue site "touch": a keyed gate body's touch, at
  // "gate", passes) waits on `hold` while it's set.
  // `defer`: while set, a hosted exclusive body (the timer's sweep; the heartbeat is keyed) waits on it before it queues, so none
  // lands between two touches a test has released into the queue together.
  const state = { hold: undefined as Gate | undefined, defer: undefined as Gate | undefined, held: 0, entered: [] as string[], touchQueued: 0 };
  // End-of-call touch bodies (touchAfter: the hosted store's writeKeyed at the site "touch") queued and not yet started:
  // the "touch queued" signal no close touch (application.ts, the Repo's writeKeyed) can satisfy (#1527 L4).
  const writeKeyed = store.writeKeyed;
  store.writeKeyed = ((keys: readonly string[], fn: (tx: Tx) => unknown, committed?: (v: unknown) => unknown) => {
    if (currentSite() !== "touch") return writeKeyed(keys, fn as (tx: Tx) => Promise<unknown>, committed);
    state.touchQueued++;
    return writeKeyed(keys, async (tx: Tx) => { state.touchQueued--; return fn(tx); }, committed);
  }) as typeof store.writeKeyed;
  const touch = store.touch.bind(store);
  store.touch = async (tx: Tx, id: string, t: number) => {
    const keyed = (tx as unknown as { txn?: { keys?: ReadonlySet<string> } }).txn?.keys !== undefined;
    if (keyed && currentSite() === "touch" && state.hold) {
      state.entered.push(id);
      state.held++;
      try { await state.hold.wait; } finally { state.held--; }
    }
    return touch(tx, id, t);
  };
  // Every hosted exclusive body (store.write): whether one started while a touch was held, and which were sweeps
  // (a sweep's body reads store.expired first).
  type Body = { queuedHeld: boolean; startedHeld?: boolean; sweep: boolean };
  const bodies: Body[] = [];
  let running: Body | undefined;
  const write = store.write;
  store.write = ((fn: (tx: Tx) => unknown, committed?: (v: unknown) => unknown) => {
    const queue = () => {
      const b: Body = { queuedHeld: state.held > 0, sweep: false };
      bodies.push(b);
      return write(async (tx: Tx) => {
        b.startedHeld = state.held > 0;
        running = b;
        try { return await fn(tx); } finally { running = undefined; }
      }, committed);
    };
    return state.defer ? state.defer.wait.then(queue) : queue();
  }) as typeof store.write;
  const expired = store.expired.bind(store);
  store.expired = (r, t) => { if (running) running.sweep = true; return expired(r, t); };

  const application = createApplication(repo);
  const hosted = createHostedSessions(application, { now: () => clock, isAuthorized: () => true });
  await hosted.ready;
  const user = await seed(repo, tx => repo.users.upsertByEmail(tx, ME, null));
  return {
    repo, q, hosted, user, state, bodies,
    advance(ms: number) { clock += ms; },
    async [Symbol.asyncDispose]() {
      state.hold?.open();
      try { await hosted.close(); await application.stopExpiry(); await repo.close(); }
      finally { rmSync(blobDir, { recursive: true, force: true }); }
    },
  };
}
type Instance = Awaited<ReturnType<typeof keyedInstance>>;

async function principalOf(x: Instance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], grant: string): Promise<OAuthPrincipal> {
  await sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES (${grant}, ${x.user.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb)`;
  return { authed: { user_id: x.user.id, user_email: x.user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: grant, accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
}
// The sessions a test opened, by the source name it gave each: a bind mints a root and a registration a child, each
// named by its handle after (#1690 §2, §4). `ctx` is the context a call naming that handle resolves to. Per test.
const opened = new Map<string, Minted>();
beforeEach(() => { opened.clear(); });
type Opener = { hosted: Parameters<typeof mint>[0] };
// A root `source` bound to `name` (its source name unless given).
async function open(x: Opener, p: OAuthPrincipal, source: string, name = source): Promise<Minted> {
  const m = await mint(x.hosted, p, name);
  opened.set(source, m);
  return m;
}
// A root `source` that holds no name: bound, then unbound, as a root whose last hold went.
async function unboundRoot(x: Opener & { hosted: { unbind: ReturnType<typeof createHostedSessions>["unbind"] } }, p: OAuthPrincipal, source: string): Promise<Minted> {
  const m = await open(x, p, source);
  await x.hosted.unbind(p, m, { name: source });
  return m;
}
// A child `source` registered under the root `root` opened.
async function openChild(x: Opener, p: OAuthPrincipal, root: string, source: string): Promise<Minted> {
  const m = await atSite("other", () => child(x.hosted, p, ctx(root), source));
  opened.set(source, m);
  return m;
}
function ctx(source: string): Minted {
  const m = opened.get(source);
  if (!m) throw new Error(`no session opened as ${source}`);
  return m;
}
const idOf = (source: string) => ctx(source).id;
// Session IDs and handles are random: a row compared across two databases names each opened session by its source. A
// write receipt's dedup fingerprint hashes the session ID (write_dedup.ts), so it is masked too.
const labelled = (text: string) => [...opened].reduce((t, [source, m]) => t.split(m.id).join(`<${source}>`).split(m.handle!).join(`<${source} handle>`), text).replace(/"fp":"[0-9a-f]{64}"/g, '"fp":"<fp>"');

// A whoami tool call (no name needed) on `source` whose clock moves past the touch window during the call, so its end
// touches the row and its root (touchAfter).
const call = (x: Instance, p: OAuthPrincipal, source: string) => x.hosted.run(p, ctx(source), "whoami", () => { x.advance(LATER); return null; });
// Calls on `sources` whose ends are released together: each is a transfer, whose callback runs outside any write body,
// waiting until every call is in its callback. Their gate bodies (exclusive) are then all done, so nothing exclusive
// of theirs queues between the touches, and `defer` keeps the timer's out until the test opens it.
function together(x: Instance, p: OAuthPrincipal, sources: string[]) {
  let arrived = 0;
  const all = gate();
  return sources.map(s => x.hosted.transfer(p, ctx(s), async () => {
    x.advance(LATER);
    if (++arrived === sources.length) { x.state.defer = gate(); all.open(); }
    await all.wait;
    return null;
  }));
}

describePg("keyed write sites (Postgres)", () => {
  // Mutation: touchAfter's writeKeyed back to write (exclusive): the second root's touch never enters while the first
  // is held.
  test("end-of-call touches of different roots overlap; a root's and its child's run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await keyedInstance(db.url);
    const p = await principalOf(x, db.sql, "G1");
    // transfer needs a named root.
    await open(x, p, "root-a", "fe");
    await open(x, p, "root-b", "be");
    await openChild(x, p, "root-a", "kid-a");
    const release = () => { x.state.hold!.open(); x.state.defer?.open(); x.state.defer = undefined; };

    // Two roots: both touches are inside their keyed bodies at once.
    x.state.hold = gate();
    const both = together(x, p, ["root-a", "root-b"]);
    try { await until(() => x.state.held === 2, 10_000, "both roots' touches held at once"); }
    finally { release(); }
    expect(new Set(x.state.entered)).toEqual(new Set([idOf("root-a"), idOf("root-b")]));
    await Promise.all(both);

    // A root and its child: the child's touch (root-a's key) waits in the queue behind the root's.
    x.state.hold = gate();
    x.state.entered = [];
    const pair = together(x, p, ["root-a", "kid-a"]);
    try {
      // The other call's end-of-call touch waits under the same key (touchQueued: not a close touch, application.ts,
      // which queues under the same root and site, #1527 L4).
      await until(() => x.state.held === 1 && x.state.touchQueued === 1, 10_000, "one touch held, its root's other queued");
      expect(x.state.entered).toHaveLength(1);
    } finally { release(); }
    await Promise.all(pair);
    // The second touch ran once the first committed: the child's row is written (its root's, at the same instant, is
    // already current and skipped).
    expect(x.state.entered).toHaveLength(2);
    expect(x.state.entered).toContain(idOf("kid-a"));
  });

  // Mutations: touchAfter's key without the root (`root:${row.session_id}`): the child's touch enters beside its root's
  // (previous test); the scheduler letting an exclusive body start beside a keyed one (store/queue.ts startNext): the
  // bodies below start while the touch is held.
  test("an end, a bind, a revoke and a sweep each wait for a running touch; a posted audit overlaps it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await keyedInstance(db.url);
    const p = await principalOf(x, db.sql, "G1");
    await open(x, p, "root-a");
    await open(x, p, "root-b");
    // The bind's root, opened before the hold: its mint is an exclusive body.
    const c = await open(x, p, "root-c");
    // The revoke's target: another user, so the bind below keeps its grant.
    const other = await seed(x.repo, tx => x.repo.users.upsertByEmail(tx, "other@example.com", null));
    const ended = idOf("root-b");

    x.state.hold = gate();
    const touched = call(x, p, "root-a");
    await until(() => x.state.held === 1, 10_000, "root-a's touch held");
    // A posted audit commits while the touch is held.
    writeAudit(x.repo, x.repo.read, "hosted.write", ME, "keyed-audit", { n: 1 });
    await until(async () => (await db.sql`SELECT count(*)::int AS n FROM access_log WHERE target = 'keyed-audit'`)[0].n === 1, 10_000, "the posted audit committed beside the touch");
    expect(x.state.held).toBe(1);

    // Each exclusive body is queued (synchronously for release and the revoke; a bind reaches its gate body after its
    // in-memory gate and auth check) and none starts while the touch is held. root-b's end and bind: the bind is another
    // root's, since a bind of root-a waits on root-a's in-memory gate, which the call holds, before it reaches the queue.
    const before = x.q.waiting;
    const end = x.hosted.release(ended, "closed");
    expect(x.q.waiting).toBe(before + 1);
    const revoke = x.repo.write(tx => x.repo.sessions.revokeAllForUser(tx, other.id));
    expect(x.q.waiting).toBe(before + 2);
    // A sweep called directly: the timer's skips when the pool finds nothing due (#1537 PR 6).
    const swept = x.hosted.sweep(true);
    expect(x.q.waiting).toBe(before + 3);
    const bind = x.hosted.bind(p, c, { name: "fe", create: true });
    await until(() => x.q.waitingAt("gate") === 1, 10_000, "the bind's gate body queued");
    expect(x.state.held).toBe(1);
    expect(x.bodies.filter(b => b.startedHeld)).toEqual([]);

    x.state.hold.open();
    await Promise.all([touched, end, revoke, bind, swept]);
    await until(() => x.bodies.some(b => b.queuedHeld && b.sweep), 10_000, "a sweep queued during the hold ran after it");
    expect(x.bodies.filter(b => b.startedHeld)).toEqual([]);
    expect(await x.repo.hosted.get(x.repo.read, ended)).toBeUndefined();
  });
  // #1527 L4: an exclusive writer of the held root's own rows waits. The user's revoke (revokeAllForUser: G1's grant,
  // then root-a's end) queues while root-a's end-of-call touch is held, starts only after the touch committed, and
  // then ends the row the touch wrote. Mutation: touchAfter's writeKeyed passing no key the revoke conflicts with is
  // impossible (exclusive conflicts with every key); the scheduler letting an exclusive body start beside a keyed one
  // (store/queue.ts startNext): the revoke starts while the touch is held.
  test("a revoke of the held root's grant waits for its touch, then ends the root (#1527 L4)", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await keyedInstance(db.url);
    const p = await principalOf(x, db.sql, "G1");
    const id = (await open(x, p, "root-a")).id;
    const order: string[] = [];
    const touch = x.repo.hosted.touch;
    x.repo.hosted.touch = async (tx, sid, t) => { await touch(tx, sid, t); if (currentSite() === "touch") order.push(`touch ${sid}`); };
    x.state.hold = gate();
    const touched = call(x, p, "root-a");
    await until(() => x.state.held === 1, 10_000, "root-a's touch held");
    const before = x.q.waiting;
    const revoke = x.repo.write(async tx => { order.push("revoke"); await x.repo.sessions.revokeAllForUser(tx, x.user.id); });
    expect(x.q.waiting).toBe(before + 1);
    // Still queued: the revoke's body hasn't run, the grant is live and the row stands.
    expect(order).toEqual([]);
    expect((await db.sql`SELECT revoked_at FROM oauth_grants WHERE id = 'G1'`)[0].revoked_at).toBeNull();
    x.state.hold.open();
    await Promise.all([touched, revoke]);
    expect(order).toEqual([`touch ${id}`, "revoke"]);
    expect(await x.repo.hosted.get(x.repo.read, id)).toBeUndefined();
  });

  // Mutation: writeAudit's key back to one per row (`audit:<n>`): the subject's second row commits beside the first.
  test("posted audits of one subject commit in posting order, across actions; another subject's overlap them", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await keyedInstance(db.url);
    const hold = gate();
    let first = true, held = false;
    const write = x.repo.audit.write.bind(x.repo.audit);
    x.repo.audit.write = async (tx, row) => {
      if (first && row.target === "pair") { first = false; held = true; await hold.wait; held = false; }
      return write(tx, row);
    };
    const count = async (target: string) => (await db.sql`SELECT count(*)::int AS n FROM access_log WHERE target = ${target}`)[0].n as number;
    try {
      writeAudit(x.repo, x.repo.read, "hosted.write", ME, "pair", { n: 1 });
      await until(() => held, 10_000, "the pair's first audit held in its body");
      writeAudit(x.repo, x.repo.read, "hosted.legacy_dropped", ME, "pair", { n: 2 });
      writeAudit(x.repo, x.repo.read, "hosted.write", ME, "other", { n: 3 });
      await until(async () => await count("other") === 1, 10_000, "the other subject's audit committed beside the held one");
      expect(x.q.waitingAt("audit")).toBe(1);
      expect(await count("pair")).toBe(0);
    } finally { hold.open(); }
    await until(async () => await count("pair") === 2, 10_000, "both of the subject's audits committed");
    expect((await db.sql`SELECT detail->>'n' AS n FROM access_log WHERE target = 'pair' ORDER BY id`).map((r: { n: string }) => r.n)).toEqual(["1", "2"]);
  });
});

// #1510 chunk 3: the hosted gate's keyed fast path (hosted.ts keyedBody) on Postgres. A live session's gate body runs
// keyed by its root; anything that would write beyond the touch misses before its first write and runs the exclusive
// body. The keyed body is held after settle's row locks (the grant's share lock and the root's and row's FOR UPDATE
// taken); every wait has a deadline. Without GRAYBOARD_TEST_PG_URL it skips.
const ORIGIN = "https://grayboard.example.com";
const RESOURCE = `${ORIGIN}/hosted/mcp`;

// One server's hosted composition with an injected clock and, with `oauth`, the real authorization (oauth.ts
// isAuthorized: the auth cache outside a body, uncached reads inside one). `state.hold`: a keyed gate body waits on it
// once settle has locked its rows. `defer`: while set, a write queued at a timer site (the timer's sweep and
// reconcile) waits on it before it queues, so a test's clock moves reach its own requests first. `beforePrior`: run once
// as the next prior body (withPrior's keyed body) is queued, after its checks outside the body. `priorHold`: a keyed
// prior body waits on it at its first row read, after its authorization and grant reads. `toolHold`: a board_post's tool
// body (keyed or exclusive) waits on it after its post's insert.
async function gateInstance(url: string, opts: { oauth?: boolean; keyedGate?: false; side?: string; idleSeconds?: number; caps?: { perContext: number; global: number } } = {}) {
  const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
  let clock = T0;
  const repo: PgRepo = await makePgRepo(url, { blobDir, applicationName: `gb-test-gate-${opts.side ?? "a"}`, max: 4, now: () => clock });
  const store = repo.hosted;
  const state = { hold: undefined as Gate | undefined, held: 0, keyedQueued: 0, defer: undefined as Gate | undefined, exclusive: [] as Array<{ site: string | undefined; startedHeld?: boolean }>,
    beforePrior: undefined as (() => Promise<void>) | undefined, priorHold: undefined as Gate | undefined, toolHold: undefined as Gate | undefined, absent: new Map<string, number>(), onAbsent: undefined as ((id: string) => void) | undefined, denyNext: false };
  const isKeyed = (tx: unknown) => (tx as { txn?: { keys?: ReadonlySet<string> } }).txn?.keys !== undefined;
  const get = store.get.bind(store);
  store.get = (async (r: Parameters<typeof store.get>[0], id: string) => {
    if (isKeyed(r) && currentSite() === "prior" && state.priorHold) { state.held++; try { await state.priorHold.wait; } finally { state.held--; } }
    const row = await get(r, id);
    if (!isTx(r) && row === undefined) { state.absent.set(id, (state.absent.get(id) ?? 0) + 1); state.onAbsent?.(id); }
    return row;
  }) as typeof store.get;
  const lock = store.lock.bind(store);
  store.lock = async (tx: Tx, id: string) => {
    const row = await lock(tx, id);
    const keyed = (tx as unknown as { txn?: { keys?: ReadonlySet<string> } }).txn?.keys !== undefined;
    if (keyed && currentSite() === "gate" && state.hold) { state.held++; try { await state.hold.wait; } finally { state.held--; } }
    return row;
  };
  const insertPost = repo.boards.insertPost;
  repo.boards.insertPost = (async (tx: Tx, row: Parameters<typeof insertPost>[1]) => {
    const out = await insertPost(tx, row);
    if (currentSite() === "tool" && state.toolHold) { state.held++; try { await state.toolHold.wait; } finally { state.held--; } }
    return out;
  }) as typeof insertPost;
  // Keyed gate bodies queued and not yet started.
  const writeKeyed = store.writeKeyed;
  store.writeKeyed = ((keys: readonly string[], fn: (tx: Tx) => unknown, committed?: (v: unknown) => unknown) => {
    if (currentSite() === "prior" && state.beforePrior) {
      const before = state.beforePrior;
      state.beforePrior = undefined;
      return before().then(() => writeKeyed(keys, fn as (tx: Tx) => Promise<unknown>, committed));
    }
    if (currentSite() !== "gate") return writeKeyed(keys, fn as (tx: Tx) => Promise<unknown>, committed);
    state.keyedQueued++;
    return writeKeyed(keys, async (tx: Tx) => { state.keyedQueued--; return fn(tx); }, committed);
  }) as typeof store.writeKeyed;
  const write = store.write;
  store.write = ((fn: (tx: Tx) => unknown, committed?: (v: unknown) => unknown) => {
    const site = currentSite();
    const queue = () => {
      const b: { site: string | undefined; startedHeld?: boolean } = { site };
      state.exclusive.push(b);
      return write(async (tx: Tx) => { b.startedHeld = state.held > 0; return fn(tx); }, committed);
    };
    return timerSite(site) && state.defer ? state.defer.wait.then(queue) : queue();
  }) as typeof store.write;
  const application = createApplication(repo);
  const oauth = opts.oauth ? createOAuthServer(repo, { store: { kind: "postgres", url }, blobDir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: `${ORIGIN}:443/hosted`, messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { now: () => clock }) : undefined;
  await oauth?.ready;
  const hosted = createHostedSessions(application, { now: () => clock, isAuthorized: (p, r) => { if (state.denyNext) { state.denyNext = false; return false; } return oauth ? oauth.isAuthorized(p, r) : true; }, ...(opts.keyedGate === false ? { keyedGate: false as const } : {}), ...(opts.idleSeconds ? { idleSeconds: opts.idleSeconds } : {}), ...(opts.caps ? { caps: opts.caps } : {}) });
  await hosted.ready;
  // Delivery on the same authorization, for the subscriber calls' verdict reuse (#1537 C5, C7).
  const delivery = createDelivery(hosted, { isAuthorized: (p, r) => oauth ? oauth.isAuthorized(p, r) : true });
  return {
    repo, application, hosted, delivery, state, oauth, q: repo.writeQueue,
    advance(ms: number) { clock += ms; },
    get clock() { return clock; },
    // Every write queued so far committed (an exclusive body waits for the keyed ones ahead of it): the posted audits
    // and close touches among them.
    drain: () => atSite("other", () => repo.write(() => {})),
    async [Symbol.asyncDispose]() {
      state.hold?.open(); state.defer?.open(); state.priorHold?.open(); state.toolHold?.open();
      try { delivery.close(); await hosted.close(); await application.stopExpiry(); oauth?.close(); await repo.close(); }
      finally { rmSync(blobDir, { recursive: true, force: true }); }
    },
  };
}
type GateInstance = Awaited<ReturnType<typeof gateInstance>>;

// A real principal: a grant issued through the store and its token authenticated, as a request's would be.
async function issued(x: GateInstance, email = ME) {
  const i = await issueOAuth(x.repo, RESOURCE, email, ["grayboard:tools"], x.clock, OPENCODE_CLIENT);
  const p = await x.oauth!.authenticate(new Request(RESOURCE, { headers: { Authorization: `Bearer ${i.token}` } }), ["grayboard:tools"]);
  if (p instanceof Response) throw new Error("fixture auth failed");
  // `token`: the refresh token, whose revoke revokes the grant (and ends its sessions); `access`: the access token,
  // whose revoke leaves the grant live.
  return { p, token: i.refreshToken, access: i.token };
}
// A whoami tool call on the session opened as `source`.
const whoami = (x: GateInstance, p: OAuthPrincipal, source: string) => x.hosted.run(p, ctx(source), "whoami", async () => null);
const delta = () => {
  const at = { keyed: gateCount("gate", "keyed"), miss: gateCount("gate", "miss"), skipped: gateCount("gate", "skipped") };
  return () => ({ keyed: gateCount("gate", "keyed") - at.keyed, miss: gateCount("gate", "miss") - at.miss, skipped: gateCount("gate", "skipped") - at.skipped });
};
const priorDelta = () => {
  const at = { keyed: gateCount("prior", "keyed"), miss: gateCount("prior", "miss") };
  return () => ({ keyed: gateCount("prior", "keyed") - at.keyed, miss: gateCount("prior", "miss") - at.miss });
};
const lockWaiters = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) =>
  (await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n as number;

describePg("hosted gate keyed fast path (Postgres)", () => {
  // Mutations: keyedBody's writeKeyed back to write (the second root's body never enters while the first is held);
  // its key `root:${context.id}` dropped for a constant (two roots' bodies run one at a time).
  test("fast paths of one grant on different roots overlap; two on one root run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    await open(x, p, "root-b");
    const d = delta();
    x.state.hold = gate();
    const both = [whoami(x, p, "root-a"), whoami(x, p, "root-b")];
    try { await until(() => x.state.held === 2, 10_000, "both roots' keyed gate bodies held at once"); } finally { x.state.hold.open(); }
    await Promise.all(both);
    x.state.hold = gate();
    const same = [whoami(x, p, "root-a"), whoami(x, p, "root-a")];
    try {
      await until(() => x.state.held === 1 && x.state.keyedQueued === 1, 10_000, "one root-a body held, the other queued under its key");
      expect(x.state.held).toBe(1);
    } finally { x.state.hold.open(); }
    await Promise.all(same);
    expect(d()).toEqual({ keyed: 4, miss: 0, skipped: 0 });
  });

  // #1537 PR 0: the keyed gate body's statements, pinned so a later round-trip cut updates them on purpose. A live
  // root, no facts, the touch window not passed: 8, BEGIN; authorized's findActiveAccess and users.active; grantLive's
  // FOR SHARE; settle's store.lock (the root probe, then the row FOR UPDATE); the auth-mark read; COMMIT. rowFor and
  // rootOf send nothing (they use settle's rows). With the clock past the touch window the root's touch adds its
  // UPDATE: 9. Every statement is awaited, so each is its own round trip. The method label is the tool call's (`tool`).
  // Mutation: tx.ts statements() without counted (the counts drop to the framing's 3).
  test("a keyed gate body sends a pinned number of statements, one round trip each (#1537 PR 0)", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    await whoami(x, p, "root-a");
    const measured = async (fn: () => Promise<unknown>) => {
      const at = statementTotals("gate"), tool = gateCount("gate", "keyed", "tool");
      await fn();
      const now = statementTotals("gate");
      return { bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips, keyedTool: gateCount("gate", "keyed", "tool") - tool };
    };
    expect(await measured(() => whoami(x, p, "root-a"))).toEqual({ bodies: 1, statements: 8, roundTrips: 8, keyedTool: 1 });
    x.advance(LATER);
    expect(await measured(() => whoami(x, p, "root-a"))).toEqual({ bodies: 1, statements: 9, roundTrips: 9, keyedTool: 1 });
  });

  // Each exclusive writer of the held root's rows queues behind the keyed gate body and starts only after it: a
  // revoke and a disable (each ends the root), an end, and the timer's sweep. The call the gate let through then meets
  // the committed change in its tool body (fence), which queued behind it: a revoke or disable refuses it
  // unauthenticated, an end unbound. Mutation: the scheduler letting an
  // exclusive body start beside a keyed one (store/queue.ts startNext): each starts while the body is held.
  for (const op of ["revoke", "disable", "end", "sweep"] as const) test(`a ${op} waits for a running keyed gate body of the root`, async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p, token } = await issued(x);
    const id = (await open(x, p, "root-a")).id;
    const d = delta();
    x.state.hold = gate();
    const held = whoami(x, p, "root-a");
    await until(() => x.state.held === 1, 10_000, "root-a's keyed gate body held");
    const before = x.state.exclusive.length;
    const run = op === "revoke" ? x.repo.write(tx => x.repo.oauth.revokeToken(tx, hashToken(token), OPENCODE_CLIENT, x.clock))
      : op === "disable" ? x.repo.write(tx => x.repo.users.setDisabled(tx, p.authed.user_id, true))
      : op === "end" ? x.hosted.release(id, "closed")
      : atSite("other", () => x.hosted.sweep(true));
    await until(() => x.q.waiting >= 1, 10_000, `the ${op} queued`);
    expect(x.state.held).toBe(1);
    x.state.hold.open();
    const [result] = await Promise.all([held.catch((e: Error) => e.message), run]);
    expect(result).toBe(op === "revoke" || op === "disable" ? "unauthenticated" : op === "end" ? "session binding changed; select the current binding again" : null);
    expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    if (op !== "sweep") expect(await x.repo.hosted.get(x.repo.read, id)).toBeUndefined();
  });

  // #1535: a keyed gate body whose request aborts while it waits (behind an exclusive holder) is skipped: the call
  // rejects RequestAbortedError, and the exclusive body never runs after it (a skip isn't a miss). Mutation: keyedBody
  // catching RequestAbortedError as MISS (the exclusive gate body runs); no signal passed (the body runs).
  test("a keyed gate body whose request aborts while it waits is skipped, with no exclusive fallback", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    const d = delta(), before = x.state.exclusive.length;
    let release!: () => void;
    const holder = x.q.run(() => new Promise<void>(r => { release = r; }));
    const ac = new AbortController();
    const call = x.hosted.run(p, ctx("root-a"), "whoami", async () => null, undefined, undefined, ac.signal);
    const failed = call.catch(e => e);
    try {
      await until(() => x.state.keyedQueued === 1, 10_000, "root-a's keyed gate body queued behind the holder");
      ac.abort();
      expect(await failed).toBeInstanceOf(RequestAbortedError);
    } finally { release(); }
    await holder;
    await x.drain();
    expect(d()).toEqual({ keyed: 0, miss: 0, skipped: 0 });
    expect(x.state.exclusive.slice(before).filter(b => b.site === "gate")).toEqual([]);
    expect(x.q.idle).toBe(true);
  });

  // A revoke (of the grant, or of only the access token) or a disable that commits after the gate's cached check and
  // before its body: the keyed body's authorization, read in its own transaction, refuses before the probe, so no keyed
  // body acts on auth state older than its start. Mutation: keyedBody without its authorized(p, tx): the access token's
  // revoke leaves the grant live, so grantLive passes and the body runs keyed (the tool body's fence refuses later).
  for (const op of ["revoke", "access revoke", "disable"] as const) test(`a ${op} committed between the gate's cached check and its keyed body refuses it`, async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p, token, access } = await issued(x);
    await open(x, p, "root-a");
    // Warm: the cache serves the gate's check outside the body.
    await whoami(x, p, "root-a");
    const d = delta(), before = x.state.exclusive.length;
    const call = hostedPause("hosted:gate:checked", () => whoami(x, p, "root-a"), async () => {
      await x.repo.write(tx => op === "disable" ? x.repo.users.setDisabled(tx, p.authed.user_id, true) : x.repo.oauth.revokeToken(tx, hashToken(op === "revoke" ? token : access), OPENCODE_CLIENT, x.clock));
    });
    await expect(call).rejects.toThrow("unauthenticated");
    expect(d()).toEqual({ keyed: 0, miss: 0, skipped: 0 });
    // Nor does an exclusive gate body run.
    expect(x.state.exclusive.slice(before).filter(b => b.site === "gate")).toEqual([]);
  });

  // An end, a park and an idle sweep that would happen (or happened) first: the keyed attempt misses before its first
  // write and the exclusive body does the work. An ended session never comes back (#1690 §2): its next call is refused
  // session_ended. Mutation: keyedBody running settle outside readsOnly (the end, the park: the keyed body writes them,
  // so no miss is counted).
  test("an ended root, an idle child and an idle root each miss, and the exclusive body refuses, parks and unparks, or ends and refuses", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true, idleSeconds: 60 });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    await openChild(x, p, "root-a", "kid-a");
    await open(x, p, "root-b");
    x.state.defer = gate();
    const refusal = (q: Promise<unknown>) => q.then(() => null, (e: { code?: string }) => e.code);
    // An end committed first: the row is gone, so the pool pre-read finds none (a skip), and the exclusive body refuses.
    const d = delta();
    await atSite("other", () => x.hosted.release(idOf("root-b"), "closed"));
    expect(await refusal(whoami(x, p, "root-b"))).toBe("session_ended");
    expect(d()).toEqual({ keyed: 0, miss: 0, skipped: 1 });
    // An idle child under a fresh root: settle would park it.
    await whoami(x, p, "kid-a");
    x.advance(36_000);
    await whoami(x, p, "root-a");
    x.advance(30_000);
    const parks = async (action: string) => (await db.sql`SELECT count(*)::int AS n FROM access_log WHERE action = ${action}`)[0].n as number;
    const d2 = delta();
    await whoami(x, p, "kid-a");
    await x.drain();
    expect(d2()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect([await parks("hosted.child_parked"), await parks("hosted.child_unparked")]).toEqual([1, 1]);
    // An idle root with no hold: settle would end it.
    const c = await unboundRoot(x, p, "root-c");
    x.advance(61_000);
    const d3 = delta();
    expect(await refusal(whoami(x, p, "root-c"))).toBe("session_ended");
    expect(d3()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect(await x.repo.hosted.get(x.repo.read, c.id)).toBeUndefined();
  });

  // Across instances a bind's exclusive body (another process's) waits on the keyed body's row locks; its commit
  // first leaves nothing for the keyed body to miss on (bind changes neither settle's nor rowFor's verdict).
  // Mutation: store.lock without FOR UPDATE (the other instance's bind doesn't wait on a lock).
  test("another instance's bind waits on the keyed body's row locks; a bind committed first leaves the next call keyed", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using a = await gateInstance(db.url, { oauth: true, side: "a" });
    await using b = await gateInstance(db.url, { oauth: true, side: "b" });
    const { p } = await issued(a);
    const id = (await open(a, p, "root-a")).id;
    const was = (await a.repo.hosted.get(a.repo.read, id))!.bind_gen;
    a.state.hold = gate();
    const held = whoami(a, p, "root-a");
    await until(() => a.state.held === 1, 10_000, "A's keyed gate body held");
    const bind = b.hosted.bind(p, ctx("root-a"), { name: "fe", create: true });
    try { await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "B's bind waiting on A's row lock"); } finally { a.state.hold.open(); }
    // A's call's tool body (fence) runs on A's queue, beside B's bind on another process: it commits before the bind
    // (the call stands) or meets it (the binding it selected changed). Either is the exclusive path's outcome too.
    const [result] = await Promise.all([held.catch((e: Error) => e.message), bind]);
    expect([null, "session binding changed; select the current binding again"]).toContain(result);
    const gen = (await a.repo.hosted.get(a.repo.read, id))!.bind_gen;
    expect(gen).toBe(was + 1);
    const d = delta();
    await whoami(a, p, "root-a");
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
  });

  // Miss-then-exclusive writes what the exclusive body alone writes: one script (two binds, a child, a park, a facts
  // change, a launcher declaration, an idle end) on two fresh databases, one with the fast path
  // and one without (keyedGate: false), then every row of the tables the gate writes compared. Mutation: keyedBody
  // without its probe (readsOnly): the keyed attempt writes a park or an end itself and the exclusive body runs on
  // top, so the rows differ.
  // The timer's sweep parks an idle child of the held root only once the keyed gate body has committed: the sweep body
  // itself (queued at the site "other" here, unlike the timer's) waits, starts after the hold, and parks. The timer's own
  // bodies are deferred so none of them parks the child first. Mutation: as above, the scheduler letting an exclusive
  // body start beside a keyed one.
  test("a sweep that parks the held root's idle child waits for the keyed gate body, then parks it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true, idleSeconds: 60 });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    await openChild(x, p, "root-a", "kid-a");
    await whoami(x, p, "kid-a");
    x.state.defer = gate();
    x.advance(36_000);
    await whoami(x, p, "root-a");
    x.advance(30_000);
    const kid = idOf("kid-a");
    const d = delta();
    x.state.hold = gate();
    const held = whoami(x, p, "root-a");
    await until(() => x.state.held === 1, 10_000, "root-a's keyed gate body held");
    const before = x.state.exclusive.length;
    const sweep = atSite("other", () => x.hosted.sweep(true));
    await until(() => x.q.waiting >= 1, 10_000, "the sweep queued");
    const body = x.state.exclusive.slice(before).filter(b => b.site === "other");
    expect(body).toHaveLength(1);
    expect(body[0]!.startedHeld).toBeUndefined();
    expect((await x.repo.hosted.get(x.repo.read, kid))?.parked_at).toBeNull();
    x.state.hold.open();
    await Promise.all([held, sweep]);
    expect(body[0]!.startedHeld).toBe(false);
    expect((await x.repo.hosted.get(x.repo.read, kid))?.parked_at).not.toBeNull();
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
  });

  // An in-process bind of the held root: the BindGate holds it behind the running call, so it queues nothing until the
  // keyed body and the call finish, then binds.
  test("an in-process bind of the held root waits for the keyed gate body's call, then binds", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    const d = delta();
    x.state.hold = gate();
    const held = whoami(x, p, "root-a");
    await until(() => x.state.held === 1, 10_000, "root-a's keyed gate body held");
    let bound = false;
    const bind = x.hosted.bind(p, ctx("root-a"), { name: "fe", create: true }).then(r => { bound = true; return r; });
    await new Promise(r => setTimeout(r, 200));
    expect(bound).toBe(false);
    expect(x.state.held).toBe(1);
    expect((await db.sql`SELECT count(*)::int AS n FROM aliases WHERE name = 'fe'`)[0].n).toBe(0);
    x.state.hold.open();
    await Promise.all([held, bind]);
    expect(bound).toBe(true);
    expect((await db.sql`SELECT count(*)::int AS n FROM aliases WHERE name = 'fe'`)[0].n).toBe(1);
    expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    expect(d().keyed).toBeGreaterThanOrEqual(1);
  });

  // The pool's pre-read names a root the row no longer lives under (here: the child read as a root): the keyed body,
  // keyed by that stale root, finds the row under another and misses before its touch, so no keyed body writes another
  // key's rows; the exclusive body then sees the change and the retry runs keyed under the real root. Mutation: the
  // keyed body's `!== id` MISS dropped (it touches root-a's rows under key `root:<kid>`: keyed 2, miss 0).
  test("a row under another root than the pool read named misses before its touch", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await open(x, p, "root-a");
    await openChild(x, p, "root-a", "kid-a");
    await whoami(x, p, "kid-a");
    const kid = idOf("kid-a");
    const get = x.repo.hosted.get;
    let stale = true;
    x.repo.hosted.get = (async (r: Parameters<typeof get>[0], id: string) => {
      const row = await get(r, id);
      if (stale && r === x.repo.read && id === kid && row) { stale = false; return { ...row, root_session_id: null }; }
      return row;
    }) as typeof get;
    const d = delta();
    await whoami(x, p, "kid-a");
    expect(stale).toBe(false);
    expect(d()).toEqual({ keyed: 1, miss: 1, skipped: 0 });
  });

  // A revoke of only the access token (the grant stays live) or a disable committed after withPrior's checks outside the
  // body and before its keyed body: the body's own authorization, read uncached in its transaction, refuses before it
  // compares or touches anything. Mutation: the prior body without authorized(p, tx) (it runs keyed and touches, and only
  // the tool body's fence refuses: prior keyed 1).
  for (const op of ["access revoke", "disable"] as const) test(`a ${op} committed between withPrior's checks and its keyed body refuses it`, async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p, access } = await issued(x);
    const c = await open(x, p, "root-a");
    const verdict = (await x.hosted.snapshot(p, c, false)).verdict!;
    // The path works: a prior call with nothing between runs keyed.
    const warm = priorDelta();
    await x.hosted.run(p, c, "whoami", async () => null, undefined, verdict);
    expect(warm()).toEqual({ keyed: 1, miss: 0 });
    const d = priorDelta();
    x.state.beforePrior = async () => {
      await atSite("other", () => x.repo.write(tx => op === "disable" ? x.repo.users.setDisabled(tx, p.authed.user_id, true) : x.repo.oauth.revokeToken(tx, hashToken(access), OPENCODE_CLIENT, x.clock)));
    };
    await expect(x.hosted.run(p, c, "whoami", async () => null, undefined, verdict)).rejects.toThrow("unauthenticated");
    expect(x.state.beforePrior).toBeUndefined();
    expect(d()).toEqual({ keyed: 0, miss: 0 });
  });

  // A prior call whose root moved to another grant after its snapshot (#1690 §2, two grants alternating on one handle):
  // attaching moves every row of the ownership, an exclusive body's write, so the keyed prior body misses and the full
  // gate attaches root and child. Mutation: the prior body
  // without its attach guard (prior keyed 1, the move written under the root key alone).
  test("a prior call under another grant misses the keyed body; the full gate attaches the ownership", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const first = (await issued(x)).p, second = (await issued(x)).p;
    expect(second.grantId).not.toBe(first.grantId);
    const root = await open(x, first, "root-a");
    const kid = await openChild(x, first, "root-a", "kid-a");
    const moved = await resolved(x.hosted, second, root.session);
    // The exchange's snapshot attaches to `second`; a call under `first` lands before the tool call and moves it back.
    const verdict = (await x.hosted.snapshot(second, moved, false)).verdict!;
    await x.hosted.run(first, root, "whoami", async () => null);
    expect((await db.sql`SELECT grant_id FROM hosted_sessions`).map((r: { grant_id: string }) => r.grant_id)).toEqual([first.grantId, first.grantId]);
    const d = priorDelta();
    await x.hosted.run(second, moved, "whoami", async () => null, undefined, verdict);
    expect(d()).toEqual({ keyed: 0, miss: 1 });
    expect((await db.sql`SELECT session_id, grant_id FROM hosted_sessions WHERE session_id IN (${root.id}, ${kid.id})`).map((r: { grant_id: string }) => r.grant_id)).toEqual([second.grantId, second.grantId]);
    // Attached, the next prior call runs keyed.
    const again = priorDelta();
    await x.hosted.run(second, moved, "whoami", async () => null, undefined, (await x.hosted.snapshot(second, moved, false)).verdict!);
    expect(again()).toEqual({ keyed: 1, miss: 0 });
  });

  // The prior body share-locks its grant before it reads the rows: another process's revoke of the grant waits for the
  // body (and the body, reading after a revoke, refuses), so no call outlives its grant's revoke. Mutation: the prior
  // body without grantLive (the revoke's UPDATE commits while the body is held).
  test("another process's grant revoke waits for a running prior body's share lock", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    const c = await open(x, p, "root-a");
    const verdict = (await x.hosted.snapshot(p, c, false)).verdict!;
    const d = priorDelta();
    x.state.priorHold = gate();
    const held = x.hosted.run(p, c, "whoami", async () => null, undefined, verdict);
    await until(() => x.state.held === 1, 10_000, "the prior body held after its grant read");
    let revoked = false;
    const revoke = db.sql`UPDATE oauth_grants SET revoked_at = ${x.clock} WHERE id = ${p.grantId}`.then(() => { revoked = true; });
    await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "the revoke waiting on the grant's share lock");
    expect(revoked).toBe(false);
    x.state.priorHold.open();
    await Promise.all([held.catch(() => {}), revoke]);
    expect(revoked).toBe(true);
    expect(d()).toEqual({ keyed: 1, miss: 0 });
  });

  // pg_repo wires the notices' refusal (makeNotices' refuseKeyed): a notice-queuing write in a keyed body refuses by its
  // op name before its statement runs. Mutation: makeNotices without the refusal (the write runs, and only the
  // afterCommit refusal, naming no op, rolls it back).
  test("a notice-queuing Repo write in a keyed body refuses by its op name and writes nothing", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    await expect(atSite("other", () => x.repo.writeKeyed(["k"], tx => x.repo.users.setDisabled(tx, p.authed.user_id, true))))
      .rejects.toThrow("users.setDisabled (it queues a change notice) refused in a keyed write body");
    expect((await db.sql`SELECT disabled_at FROM users WHERE id = ${p.authed.user_id}`)[0].disabled_at).toBeNull();
  });

  // The Repo's writeKeyed passes no options through (audit L7): `{ effects: true }` exists only on PgTransactions, so a
  // caller that slips it past the types still has its effect refused. Mutation: the Repo's writeKeyed as t.writeKeyed.
  test("the Repo's writeKeyed drops an effects opt-in a caller passes past its types", async () => {
    await using db = await pgDatabase({ max: 2 });
    const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
    const repo = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-l7", max: 2 });
    try {
      let ran = 0;
      type Loose = (keys: string[], fn: (tx: Tx) => Promise<void>, committed: undefined, opts: { effects: true }) => Promise<void>;
      for (const loose of [repo.writeKeyed as unknown as Loose, repo.hosted.writeKeyed as unknown as Loose]) {
        await expect(atSite("other", () => loose(["k"], async tx => { tx.afterCommit(() => { ran++; }); }, undefined, { effects: true })))
          .rejects.toThrow("afterCommit effect refused in a keyed write body (keys k)");
      }
      expect(ran).toBe(0);
    } finally { await repo.close(); rmSync(blobDir, { recursive: true, force: true }); }
  });

  test("miss-then-exclusive writes the same rows as the exclusive body alone", async () => {
    const script = async (x: GateInstance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const user = await seed(x.repo, tx => x.repo.users.upsertByEmail(tx, ME, null));
      await sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES ('G1', ${user.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb)`;
      const p: OAuthPrincipal = { authed: { user_id: user.id, user_email: user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: "G1", accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
      x.state.defer = gate();
      const d = delta();
      await open(x, p, "root-a"); x.advance(10);
      await open(x, p, "root-b"); x.advance(10);
      await openChild(x, p, "root-a", "kid-a"); x.advance(10);
      await whoami(x, p, "kid-a"); x.advance(36_000);
      await whoami(x, p, "root-a"); x.advance(30_000);
      await whoami(x, p, "kid-a"); x.advance(6_000);
      await x.hosted.update(p, ctx("root-a"), { model: "m-2" }); x.advance(6_000);
      await x.hosted.update(p, ctx("root-a"), { launcher: true }); x.advance(6_000);
      await x.hosted.update(p, ctx("root-a"), { launcher: true, model: "m-2" }); x.advance(6_000);
      // root-a's last hold released, so settle ends it once it is idle; its handle then names an ended session.
      await whoami(x, p, "kid-a"); await x.hosted.unbind(p, ctx("root-a"), { name: "root-a" }); x.advance(61_000);
      await expect(whoami(x, p, "root-a")).rejects.toHaveProperty("code", "session_ended"); x.advance(10);
      await expect(whoami(x, p, "root-a")).rejects.toHaveProperty("code", "session_ended");
      await x.drain();
      return d();
    };
    const dump = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const out: Record<string, string[]> = {};
      for (const [table, drop] of [["hosted_sessions", []], ["hosted_ownerships", []], ["hosted_handles", []], ["ids", []], ["access_log", ["id"]], ["binding_events", ["id"]]] as const) {
        const rows: Array<Record<string, unknown>> = await sql.unsafe(`SELECT * FROM ${table}`);
        out[table] = rows.map(r => labelled(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !(drop as readonly string[]).includes(k)).sort(([a], [b]) => a < b ? -1 : 1)), (_k, v) => typeof v === "bigint" ? String(v) : v))).sort();
      }
      return out;
    };
    await using fastDb = await pgDatabase({ max: 2 });
    await using refDb = await pgDatabase({ max: 2 });
    let fastRows: Record<string, string[]>, refRows: Record<string, string[]>, counts: { keyed: number; miss: number; skipped: number };
    { await using fast = await gateInstance(fastDb.url, { idleSeconds: 60, side: "fast" }); counts = await script(fast, fastDb.sql); fastRows = await dump(fastDb.sql); }
    { await using ref = await gateInstance(refDb.url, { idleSeconds: 60, side: "ref", keyedGate: false }); await script(ref, refDb.sql); refRows = await dump(refDb.sql); }
    // The fast instance ran both kinds: keyed hits and misses (the park, the idle end). Facts and the launcher flag are
    // session_update's, written in its own body after the gate (#1690 §3), so they no longer miss a keyed selection.
    expect(counts.keyed).toBeGreaterThan(0);
    expect(counts.miss).toBeGreaterThanOrEqual(2);
    expect(fastRows).toEqual(refRows);
    expect(fastRows.access_log!.length).toBeGreaterThan(0);
  });
});

// #1510 chunk 4: delivery's renew and receipt keyed by their root on Postgres (delivery.ts keyedOr, D4). Each runs its
// reads in a probe, then writes only the session's own rows; anything else misses into today's exclusive body. A keyed
// renew is held at its lease UPDATE and a keyed receipt at its delivery stamp or first board acknowledge (`state.hold`);
// `state.entry`, while set, holds a renew or receipt after its gate, before its keyed body queues, so two of one root
// can both be past their gates. Every wait has a deadline. Without GRAYBOARD_TEST_PG_URL it skips.
async function leaseInstance(url: string, opts: { keyed?: false; keyedTools?: false; side?: string } = {}) {
  const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
  let clock = T0;
  const repo: PgRepo = await makePgRepo(url, { blobDir, applicationName: `gb-test-lease-${opts.side ?? "a"}`, max: 4, now: () => clock });
  const store = repo.hosted;
  const state = { hold: undefined as Gate | undefined, entry: undefined as Gate | undefined, arrived: 0, held: 0, entered: [] as string[], marked: [] as number[],
    exclusive: [] as Array<{ site: string | undefined; startedHeld?: boolean }>, defer: undefined as Gate | undefined };
  const keyedTx = (tx: unknown) => (tx as { txn?: { keys?: ReadonlySet<string> } }).txn?.keys !== undefined;
  const holdHere = async (what: string) => {
    if (!state.hold) return;
    state.entered.push(what); state.held++;
    try { await state.hold.wait; } finally { state.held--; }
  };
  const update = store.update;
  store.update = (async (tx: Tx, id: string, patch: Parameters<typeof update>[2]) => {
    if (keyedTx(tx) && currentSite() === "renew") await holdHere(`renew ${id}`);
    return update(tx, id, patch);
  }) as typeof store.update;
  const deliver = repo.messages.deliver;
  repo.messages.deliver = async (tx, recipients, ids, at) => {
    const first = currentSite() === "receipt" && !state.marked.length;
    if (currentSite() === "receipt") state.marked.push(...ids);
    const out = await deliver(tx, recipients, ids, at);
    // After its stamp's row locks, so a held receipt holds those messages' rows.
    if (keyedTx(tx) && first && ids.length) await holdHere(`receipt ${ids[0]}`);
    return out;
  };
  const acknowledgeMany = repo.boards.acknowledgeMany;
  repo.boards.acknowledgeMany = async (tx, handle, refs, receiver) => {
    if (keyedTx(tx) && currentSite() === "receipt") await holdHere(`ack ${handle}`);
    return acknowledgeMany(tx, handle, refs, receiver);
  };
  const writeKeyedEffects = repo.writeKeyedEffects!;
  repo.writeKeyedEffects = (async (keys: readonly string[], notices: readonly string[], fn: (tx: Tx) => Promise<unknown>, committed?: (v: unknown) => unknown) => {
    if (state.entry) { state.arrived++; await state.entry.wait; }
    return writeKeyedEffects(keys, notices, fn, committed);
  }) as typeof repo.writeKeyedEffects;
  // Every exclusive body, hosted's and the Repo's: whether it started while a keyed body was held. `defer`: while set,
  // a hosted write queued at a timer site (timerSite: the sweep and the reconcile) waits on it before it queues.
  for (const target of [repo, store] as Array<{ write: PgRepo["write"] }>) {
    const write = target.write;
    target.write = ((fn: (tx: Tx) => unknown, committed?: (v: unknown) => unknown) => {
      const site = currentSite();
      const queue = () => {
        const b: { site: string | undefined; startedHeld?: boolean } = { site };
        state.exclusive.push(b);
        return write(async (tx: Tx) => { b.startedHeld = state.held > 0; return fn(tx); }, committed);
      };
      return target === store && timerSite(site) && state.defer ? state.defer.wait.then(queue) : queue();
    }) as PgRepo["write"];
  }
  const application = createApplication(repo);
  const hosted = createHostedSessions(application, { now: () => clock, isAuthorized: () => true, ...(opts.keyedTools === false ? { keyedTools: false as const } : {}) });
  await hosted.ready;
  const delivery = createDelivery(hosted, { isAuthorized: () => true, ...(opts.keyed === false ? { keyed: false as const } : {}) });
  const user = await seed(repo, tx => repo.users.upsertByEmail(tx, ME, null));
  return {
    repo, application, hosted, delivery, user, state, q: repo.writeQueue,
    advance(ms: number) { clock += ms; },
    get clock() { return clock; },
    async [Symbol.asyncDispose]() {
      state.hold?.open(); state.entry?.open(); state.defer?.open();
      try { delivery.close(); await hosted.close(); await application.stopExpiry(); await repo.close(); }
      finally { rmSync(blobDir, { recursive: true, force: true }); }
    },
  };
}
type LeaseInstance = Awaited<ReturnType<typeof leaseInstance>>;
const leasePrincipal = async (x: LeaseInstance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], grant = "G1"): Promise<OAuthPrincipal> => {
  await sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES (${grant}, ${x.user.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb) ON CONFLICT DO NOTHING`;
  return { authed: { user_id: x.user.id, user_email: x.user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: grant, accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
};
// A root `source` bound to `name` with an open lease; `changed` counts the lease's wakes.
async function leased(x: LeaseInstance, p: OAuthPrincipal, source: string, name: string) {
  const c = await open(x, p, source, name);
  const wakes = { n: 0 };
  const lease = await x.delivery.open(p, c, { changed: () => { wakes.n++; } });
  x.delivery.accept(lease);
  return { c, id: c.id, lease, wakes };
}
const renewDelta = (site: "renew" | "receipt") => {
  const at = { keyed: gateCount(site, "keyed"), miss: gateCount(site, "miss"), skipped: gateCount(site, "skipped") };
  return () => ({ keyed: gateCount(site, "keyed") - at.keyed, miss: gateCount(site, "miss") - at.miss, skipped: gateCount(site, "skipped") - at.skipped });
};

describePg("keyed renew and receipt (Postgres)", () => {
  // The renew's notice (hosted.update's, its one opted-in notice) is what moves the lease's row, which `deliver()`
  // judges: past the first deadline a DM still wakes the lease. Mutation: renew's notices [] (the keyed update
  // refuses and renew rejects); keyedOr's countGate("keyed") dropped (the count is 0).
  test("a keyed renew writes the lease's columns, and its notice keeps the lease waking past its first deadline", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, id, lease, wakes } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      x.advance(20_000);
      const d = renewDelta("renew");
      const renewed = await x.delivery.renew(p, c, lease.capability);
      expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
      expect(renewed.expiresAt).toBe(x.clock + 30_000);
      const row = (await db.sql`SELECT lease_deadline, last_seen_at FROM hosted_sessions WHERE session_id = ${id}`)[0];
      expect([Number(row.lease_deadline), Number(row.last_seen_at)]).toEqual([x.clock + 30_000, x.clock]);
      // Past the open's deadline, inside the renewed one.
      x.advance(15_000);
      const before = wakes.n;
      await sender.send(`${ME}/fe`, "after the first deadline");
      await until(() => wakes.n > before, 10_000, "the renewed lease woke for the DM");
      expect(x.delivery.activeLeaseCount).toBe(1);
    } finally { sender.close(); }
  });

  // Mutation: renew's key `root:<capability>` (two of one root overlap) or one key for every renew (different roots
  // don't). `defer` holds the timer's site-less writes: one queued behind a's held renew is exclusive, and every keyed
  // waiter behind it waits (queue.ts behind()), so b's renew would never enter (#1547). Every renew settles before the
  // dispose closes delivery, so a failure here is not charged to the next test.
  test("renews of different roots overlap; two of one root run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const a = await leased(x, p, "root-a", "fe"), b = await leased(x, p, "root-b", "be");
    const renews: Promise<unknown>[] = [];
    const renew = (l: typeof a) => { const r = x.delivery.renew(p, l.c, l.lease.capability); renews.push(r); return r; };
    x.state.defer = gate();
    try {
      // Different roots: a is held at its update, and b's enters beside it.
      x.state.hold = gate();
      const ra = renew(a);
      await until(() => x.state.held === 1, 10_000, "a's renew held");
      const rb = renew(b);
      await until(() => x.state.held === 2, 10_000, "b's renew entered beside a's");
      x.state.hold.open();
      await Promise.all([ra, rb]);
      expect(x.state.entered).toEqual([`renew ${a.id}`, `renew ${b.id}`]);
      // One root: both past their gates first, then released into the queue together; the second waits on the key.
      x.state.entered = [];
      x.state.entry = gate(); x.state.arrived = 0;
      const r1 = renew(a), r2 = renew(a);
      await until(() => x.state.arrived === 2, 10_000, "both renews past their gates");
      x.state.hold = gate();
      x.state.entry.open(); x.state.entry = undefined;
      await until(() => x.state.held === 1 && x.q.waitingAt("renew") === 1, 10_000, "one renew held, the other queued on its key");
      expect(x.state.entered).toEqual([`renew ${a.id}`]);
      x.state.hold.open();
      await Promise.all([r1, r2]);
      expect(x.state.entered).toEqual([`renew ${a.id}`, `renew ${a.id}`]);
    } finally {
      x.state.hold?.open(); x.state.entry?.open(); x.state.defer.open();
      await Promise.allSettled(renews);
    }
  });

  // A renew and a receipt of one root, both past their gates, run one at a time; the second waits on the root's key.
  // Mutation: receipt's key `root:<capability>` or one per call (the receipt's mark enters beside the held renew).
  // `defer` and the settled finally as in the test above (#1547).
  test("a renew and a receipt of one root run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, id, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    let renewed: Promise<unknown> | undefined, receipt: Promise<unknown> | undefined;
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await x.delivery.pending(p, c, lease.capability);
      x.state.entry = gate(); x.state.arrived = 0; x.state.marked = []; x.state.defer = gate();
      renewed = x.delivery.renew(p, c, lease.capability);
      await until(() => x.state.arrived === 1, 10_000, "the renew past its gate");
      receipt = x.delivery.receipt(p, c, lease.capability, items.map(i => i.id));
      await until(() => x.state.arrived === 2, 10_000, "the receipt past its gate");
      x.state.hold = gate();
      x.state.entry.open(); x.state.entry = undefined;
      await until(() => x.state.held === 1 && x.q.waitingAt("receipt") === 1, 10_000, "the renew held, the receipt queued on its key");
      expect(x.state.entered).toEqual([`renew ${id}`]);
      expect(x.state.marked).toEqual([]);
      x.state.hold.open();
      await Promise.all([renewed, receipt]);
      expect(x.state.marked).toHaveLength(1);
    } finally {
      x.state.hold?.open(); x.state.entry?.open(); x.state.defer?.open();
      await Promise.allSettled([renewed, receipt]);
      sender.close();
    }
  });

  // Anything the receipt's reads would write (pending's lost-ack repair is the one today) refuses in the probe: a miss,
  // and the exclusive body runs it. Injected here as a no-op UPDATE in the cursor read pending makes. Mutation:
  // keyedOr treating a ProbeWrite as the request's (the receipt rejects with it).
  test("a write the receipt's probed reads would send misses, and the exclusive body sends it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await x.delivery.pending(p, c, lease.capability);
      const get = x.repo.cursors.get;
      let sent = 0;
      x.repo.cursors.get = async (r, ...a) => {
        if (currentSite() === "receipt") { await pgOf(r)`UPDATE hosted_sessions SET last_seen_at = last_seen_at WHERE false`; sent++; }
        return get(r, ...a);
      };
      const d = renewDelta("receipt");
      await x.delivery.receipt(p, c, lease.capability, items.map(i => i.id));
      expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
      expect(sent).toBeGreaterThan(0);
      expect(await x.repo.cursors.directFor(x.repo.read, `${ME}/fe`)).toBe(Number(items[0]!.id.slice("direct:".length)));
    } finally { sender.close(); }
  });

  // Across processes the probe's FOR UPDATE of the root is the ownership recheck (#1510 chunk 4 audit M1): another
  // instance's unbind (bind_gen + 1, lease_deadline NULL) waits for a keyed renew held past its probe, then commits
  // over it. Mutation: the renew probe's store.lock as store.get (the unbind commits first and the renew's UPDATE
  // re-arms a lease on the unbound root).
  test("another instance's unbind waits for a keyed renew held after its probe, and leaves no lease on the root", async () => {
    await using db = await pgDatabase({ max: 4 });
    await using a = await leaseInstance(db.url, { side: "a" });
    await using b = await leaseInstance(db.url, { side: "b" });
    const p = await leasePrincipal(a, db.sql);
    const { c, id, lease } = await leased(a, p, "root-a", "fe");
    a.advance(1_000);
    a.state.hold = gate();
    const renewed = a.delivery.renew(p, c, lease.capability);
    await until(() => a.state.held === 1, 10_000, "the renew held before its update");
    const unbound = b.hosted.unbind(p, c, { name: "fe" });
    try { await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "the unbind waiting on the renew's root lock"); }
    finally { a.state.hold.open(); }
    await renewed;
    await unbound;
    expect((await db.sql`SELECT lease_deadline FROM hosted_sessions WHERE session_id = ${id}`)[0].lease_deadline).toBeNull();
  });

  // The same for a keyed receipt held at its delivery stamp: the probe's lock holds another instance's unbind until the
  // receipt commits. Mutation: the receipt probe's store.lock as store.get (the unbind commits beside the receipt).
  test("another instance's unbind waits for a keyed receipt held after its probe", async () => {
    await using db = await pgDatabase({ max: 4 });
    await using a = await leaseInstance(db.url, { side: "a" });
    await using b = await leaseInstance(db.url, { side: "b" });
    const p = await leasePrincipal(a, db.sql);
    const { c, lease } = await leased(a, p, "root-a", "fe");
    const sender = new AppSession(a.application, a.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await a.delivery.pending(p, c, lease.capability);
      a.state.marked = []; a.state.hold = gate();
      const receipt = a.delivery.receipt(p, c, lease.capability, items.map(i => i.id));
      await until(() => a.state.held === 1, 10_000, "the receipt held after its delivery stamp");
      let done = false;
      const unbound = b.hosted.unbind(p, c, { name: "fe" }).finally(() => { done = true; });
      try {
        await until(async () => done || await lockWaiters(db.sql) >= 1, 10_000, "the unbind waiting on the receipt's root lock, or done");
        expect(done).toBe(false);
      } finally { a.state.hold.open(); }
      await receipt;
      await unbound;
      expect(await a.repo.cursors.directFor(a.repo.read, `${ME}/fe`)).toBe(Number(items[0]!.id.slice("direct:".length)));
    } finally { sender.close(); }
  });

  // A user disabled by an outside commit the probe's authorization read missed (#1510 chunk 4 audit L2): pending's
  // valid() terminates the session inside the probe, whose Tx refuses close's row write. The transport is still told,
  // so the lease finishes, as the exclusive body's terminate finishes it. Mutation: terminate's sink.closed outside its
  // finally (the lease stays tracked).
  test("a user disabled outside the queue during a keyed receipt's probe leaves no lease tracked", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await x.delivery.pending(p, c, lease.capability);
      await db.sql`UPDATE users SET disabled_at = 1 WHERE id = ${x.user.id}`;
      const d = renewDelta("receipt");
      // The probe's terminate finished the lease, so the exclusive body finds the capability stale.
      await expect(x.delivery.receipt(p, c, lease.capability, items.map(i => i.id))).rejects.toHaveProperty("code", "not_found");
      expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
      expect(x.delivery.activeLeaseCount).toBe(0);
    } finally { sender.close(); }
  });

  // An ApplicationError from the receipt's writes (its session closed meanwhile, outside the queue) is a miss, not the
  // request's error: the keyed attempt rolls back and the exclusive body runs, refusing the closed session as it would
  // have alone (#1510 chunk 4 audit L3). A bare close leaves the lease open, so the exclusive body's refusal is the
  // session's, not a stale capability's. Mutation: keyedOr's write part rethrowing ApplicationError (m09: the request
  // fails from the keyed attempt, counted neither keyed nor missed, and the exclusive body never runs).
  test("a session closed during a keyed receipt's writes misses, and the exclusive body refuses it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await x.delivery.pending(p, c, lease.capability);
      const receiptDirect = x.application.receiptDirect;
      const calls: Array<string | undefined> = [];
      x.application.receiptDirect = async (tx, session, ...rest) => {
        // On the body's Tx: its row write (the touch) rolls back with the keyed attempt.
        if (calls.push(currentSite()) === 1) x.application.close(session, tx);
        return receiptDirect(tx, session, ...rest);
      };
      const d = renewDelta("receipt");
      await expect(x.delivery.receipt(p, c, lease.capability, items.map(i => i.id))).rejects.toThrow("session is closed");
      expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
      // Only the keyed attempt reached the writes: the exclusive body's reads (pending's valid) refuse the closed session.
      expect(calls).toEqual(["receipt"]);
      expect(await x.repo.cursors.directFor(x.repo.read, `${ME}/fe`)).toBe(0);
    } finally { sender.close(); }
  });

  // The notices a keyed body may queue are fixed in pg_repo.ts, not by the caller (#1510 chunk 4 audit L1), and only
  // for its own root's row. Mutations: KEYED_NOTICE_OPS check dropped (hosted.end's opt-in is accepted and the body
  // runs); refuseKeyedNotice's root-key check dropped (another root's update commits keyed).
  test("writeKeyedEffects accepts only hosted.update's notices, for the body's own root's row", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { id } = await leased(x, p, "root-a", "fe");
    const { id: other } = await leased(x, p, "root-b", "be");
    let ran = 0;
    await expect(x.repo.writeKeyedEffects!([`root:${id}`], ["hosted.update", "hosted.end"], async () => { ran++; })).rejects.toThrow("a keyed body may not queue hosted.end's notices");
    expect(ran).toBe(0);
    await expect(x.repo.writeKeyedEffects!([`root:${id}`], ["hosted.update"], tx => x.repo.hosted.update(tx, other, { last_seen_at: 1 }))).rejects.toThrow(`for ${other}, not this body's root refused in a keyed write body`);
    await x.repo.writeKeyedEffects!([`root:${id}`], ["hosted.update"], tx => x.repo.hosted.update(tx, id, { last_seen_at: 1 }));
    expect(Number((await db.sql`SELECT last_seen_at FROM hosted_sessions WHERE session_id = ${id}`)[0].last_seen_at)).toBe(1);
  });

  // A lease finished while a keyed renew's update awaits: the renew misses, and the exclusive body refuses it, so the
  // new deadline is rolled back (delivery.test.ts's #807 P3 A6e2 test, keyed). Mutation: the keyed body's lease recheck
  // after its update dropped (the deadline commits, then `committed` refuses).
  test("a lease finished while a keyed renew's update awaits stays finished, and its deadline is rolled back", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, id, lease } = await leased(x, p, "root-a", "fe");
    const deadline = async () => Number((await db.sql`SELECT lease_deadline FROM hosted_sessions WHERE session_id = ${id}`)[0].lease_deadline);
    const before = await deadline();
    x.advance(1_000);
    const d = renewDelta("renew");
    x.state.hold = gate();
    const renewed = x.delivery.renew(p, c, lease.capability);
    await until(() => x.state.held === 1, 10_000, "the renew held at its update");
    x.delivery.close();
    expect(x.delivery.activeLeaseCount).toBe(0);
    x.state.hold.open();
    await expect(renewed).rejects.toHaveProperty("code", "not_found");
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect(await deadline()).toBe(before);
  });

  // Mutation: the scheduler letting an exclusive body start beside a keyed one (each exclusive body below starts held).
  test("an end, a bind, a revoke and a sweep each wait for a running keyed renew; a bind of its root waits on its call", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const a = await leased(x, p, "root-a", "fe");
    await open(x, p, "root-b");
    // The bind's root, opened before the hold: its mint is an exclusive body.
    const c = await open(x, p, "root-c");
    const other = await seed(x.repo, tx => x.repo.users.upsertByEmail(tx, "other@example.com", null));
    x.state.exclusive = [];
    x.state.hold = gate();
    const renewed = x.delivery.renew(p, a.c, a.lease.capability);
    await until(() => x.state.held === 1, 10_000, "the renew held");
    const end = x.hosted.release(idOf("root-b"), "closed");
    const revoke = x.repo.write(tx => x.repo.sessions.revokeAllForUser(tx, other.id));
    const bind = x.hosted.bind(p, c, { name: "be", create: true });
    // The held root's own bind waits in memory, on the root's gate the renew's call holds.
    const sameRoot = x.hosted.bind(p, a.c, { name: "qa", create: true });
    // A sweep called directly (the timer's skips when the pool finds nothing due, #1537 PR 6).
    const swept = x.hosted.sweep(true);
    await until(() => x.q.waitingAt("gate") >= 1 && x.q.waitingAt("end") >= 1 && x.q.waitingAt("other") >= 2, 10_000, "the end, the revoke, the bind and the sweep queued");
    expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    x.state.hold.open();
    await Promise.all([renewed, end, revoke, bind, sameRoot, swept]);
    expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    expect(x.state.entered).toEqual([`renew ${a.id}`]);
    // The bind committed after the renew, so the lease is finished by it.
    expect(x.delivery.activeLeaseCount).toBe(0);
  });

  // A bind another instance commits between the gate and the renew's body: the probe's row differs from the gate's,
  // so the renew misses, and the exclusive body refuses the stale capability with one audit. Mutation: the probe's
  // comparison with the gate's row dropped survives (get's lease match refuses the same rows: reported); keyedOr
  // treating an ApplicationError from the probe as the request's (the renew refuses keyed, miss 0).
  test("a renew whose root another instance re-bound since its gate misses, and the exclusive body refuses it once; a receipt the same", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using a = await leaseInstance(db.url, { side: "a" });
    await using b = await leaseInstance(db.url, { side: "b" });
    const p = await leasePrincipal(a, db.sql);
    // fe and be, so the root keeps a hold after B's unbind of fe.
    const c = await open(a, p, "root-a", "fe"), id = c.id;
    await a.hosted.bind(p, c, { name: "be", create: true });
    const lease = await a.delivery.open(p, c);
    a.delivery.accept(lease);
    a.state.entry = gate(); a.state.arrived = 0;
    const d = renewDelta("renew");
    const renewed = a.delivery.renew(p, c, lease.capability);
    await until(() => a.state.arrived === 1, 10_000, "the renew past its gate");
    await b.hosted.unbind(p, c, { name: "fe" });
    a.state.entry.open(); a.state.entry = undefined;
    await expect(renewed).rejects.toHaveProperty("code", "not_found");
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    await atSite("other", () => a.repo.write(() => {}));
    expect((await db.sql`SELECT count(*)::int AS n FROM access_log WHERE action = 'hosted.stale_capability' AND target = ${id}`)[0].n).toBe(1);
    // A receipt the same: its probe's lease check refuses the new generation, a miss, and the exclusive body's refusal
    // is audited once.
    const r = renewDelta("receipt");
    await expect(a.delivery.receipt(p, c, lease.capability, [])).rejects.toHaveProperty("code", "not_found");
    expect(r()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    const audits = async () => (await db.sql`SELECT count(*)::int AS n FROM access_log WHERE action = 'hosted.stale_capability' AND target = ${id}`)[0].n as number;
    // The refusal's audit is posted (writeAudit): committed once the posted write has run.
    await until(async () => await audits() === 2, 10_000, "the receipt's refusal audited");
    await atSite("other", () => a.repo.write(() => {}));
    expect(await audits()).toBe(2);
  });

  // The send is exclusive: it waits for the keyed receipt of its address. Mutation: receipt's key dropped to none
  // (writeKeyedEffects([])) is refused by the scheduler; the scheduler starting the send beside it (startedHeld).
  test("a send to the address waits for a running keyed receipt, then lands after it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      await sender.send(`${ME}/fe`, "one");
      const items = await x.delivery.pending(p, c, lease.capability);
      expect(items).toHaveLength(1);
      x.state.exclusive = [];
      x.state.hold = gate();
      const d = renewDelta("receipt");
      const receipt = x.delivery.receipt(p, c, lease.capability, items.map(i => i.id));
      await until(() => x.state.held === 1, 10_000, "the receipt held after its delivery stamp");
      const before = x.q.waiting;
      const sent = sender.send(`${ME}/fe`, "two");
      await until(() => x.q.waiting > before, 10_000, "the send queued");
      expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
      x.state.hold.open();
      await Promise.all([receipt, sent]);
      expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
      expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
      const next = await x.delivery.pending(p, c, lease.capability);
      expect(next.map(i => (i.event as { message: { body: string } }).message.body)).toEqual(["two"]);
    } finally { sender.close(); }
  });

  // handleAck marks in id order whatever order the client sent (scope pair 4), so it locks messages as
  // messages.prune's batch does. Mutation: handleAck without its sort (the marks come in the client's order).
  test("a receipt of unsorted ids marks them in id order", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const { c, lease } = await leased(x, p, "root-a", "fe");
    const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      for (const body of ["one", "two", "three"]) await sender.send(`${ME}/fe`, body);
      const items = await x.delivery.pending(p, c, lease.capability);
      x.state.marked = [];
      await x.delivery.receipt(p, c, lease.capability, items.map(i => i.id).reverse());
      const ids = items.map(i => Number(i.id.slice("direct:".length)));
      expect(x.state.marked).toEqual([...ids].sort((m, n) => m - n));
      expect(ids.length).toBe(3);
    } finally { sender.close(); }
  });

  // The deadlock pairs (scope pairs 4 and 5), forced across two instances, since on one the scheduler never runs a
  // prune or an end beside a keyed receipt. A's receipt of reversed ids is held after its delivery stamp; B's prune
  // of those messages, then B's end of the root, wait on its locks and finish after it, with no 40P01. The stamp locks
  // its rows in one statement (messages.deliver's ORDER BY id, #1510 chunk 5), so the hold comes after every row lock:
  // this test pins the waits, not the lock order. Dropping that ORDER BY fails no test, since a primary-key index scan
  // of `id = ANY(…)` visits the ids in order anyway; the clause keeps the order from depending on the plan.
  test("another instance's prune and end of the root wait for a held keyed receipt, with no deadlock", async () => {
    await using db = await pgDatabase({ max: 4 });
    await using a = await leaseInstance(db.url, { side: "a" });
    await using b = await leaseInstance(db.url, { side: "b" });
    const p = await leasePrincipal(a, db.sql);
    const { c, id, lease } = await leased(a, p, "root-a", "fe");
    const sender = new AppSession(a.application, a.repo, p.authed, "be", { push: false });
    await sender.connect();
    try {
      for (const body of ["one", "two", "three"]) await sender.send(`${ME}/fe`, body);
      const items = await a.delivery.pending(p, c, lease.capability);
      a.state.marked = [];
      a.state.hold = gate();
      const receipt = a.delivery.receipt(p, c, lease.capability, items.map(i => i.id).reverse());
      await until(() => a.state.held === 1, 10_000, "the receipt held after its delivery stamp");
      const prune = atSite("other", () => b.repo.write(tx => b.repo.messages.prune(tx, a.clock + 1)));
      await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "the prune waits on the receipt's row lock");
      a.state.hold.open();
      await receipt;
      await prune;
      expect(await db.sql`SELECT id FROM messages`).toEqual([]);

      // The end: B ends the root while A's next receipt is held.
      await sender.send(`${ME}/fe`, "four");
      const more = await a.delivery.pending(p, c, lease.capability);
      a.state.marked = [];
      a.state.hold = gate();
      const second = a.delivery.receipt(p, c, lease.capability, more.map(i => i.id));
      await until(() => a.state.held === 1, 10_000, "the second receipt held");
      const ended = b.hosted.release(id, "closed");
      await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "the end waits on the receipt's root lock");
      a.state.hold.open();
      await second;
      await ended;
      expect(await b.repo.hosted.get(b.repo.read, id)).toBeUndefined();
    } finally { sender.close(); }
  });
});

describePg("keyed renew and receipt rows (Postgres)", () => {
  // One script on two databases: keyed (receipts of DMs, a broadcast push, a queue board's push whose first ack credits
  // its take (#1595), one receipt of a DM and pushes on a broadcast board and two queue boards, the invoker's receipt of
  // a lane's reply, renews) with misses (a stale capability's renew and receipt, each refused and audited once by the
  // exclusive body), and the same with the keyed path off. Mutations: the miss path skipping the exclusive body (the
  // rows differ); a stale capability counted as the request's in the keyed body (audited twice or not at all). A skipped
  // or misdirected take credit is not caught here: the lane is bound when the take is logged, so the credit rewrites the
  // same session; `boards.pg.test.ts` kills that one by binding the holder after the take.
  test("miss-then-exclusive writes the same rows as the exclusive bodies alone", async () => {
    const script = async (x: LeaseInstance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const p = await leasePrincipal(x, sql);
      const tool = (source: string, name: string, args: Record<string, unknown>) =>
        x.hosted.run(p, ctx(source), name, (session, tx) => x.application.call(tx, session, name, args));
      const ops = await leased(x, p, "root-s", "ops");
      await tool("root-s", "board_create", { name: "b1", purpose: "broadcast" });
      await tool("root-s", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
      await tool("root-s", "board_create", { name: "q2", purpose: "queue", kind: "queue" });
      const { c, lease } = await leased(x, p, "root-a", "fe");
      for (const board of ["b1", "q1", "q2"]) await tool("root-a", "board_subscribe", { board, mode: "push" });
      // A fixed key, so the sender's ID is the same in both runs.
      const sender = new AppSession(x.application, x.repo, p.authed, "be", { push: false, key: "rows-sender-key" });
      await sender.connect();
      const renew = renewDelta("renew"), receipt = renewDelta("receipt");
      try {
        x.state.defer = gate();
        for (const body of ["one", "two"]) { await sender.send(`${ME}/fe`, body); x.advance(10); }
        await tool("root-s", "board_post", { board: "b1", body: "news" }); x.advance(10);
        await tool("root-s", "board_post", { board: "q1", body: "job" }); x.advance(10);
        const items = await x.delivery.pending(p, c, lease.capability);
        const kinds = items.map(i => i.id.split(":")[0]);
        expect(kinds).toEqual(["direct", "direct", "push", "push"]);
        x.advance(10);
        await x.delivery.receipt(p, c, lease.capability, [items[1]!.id, items[0]!.id]); x.advance(10);
        await x.delivery.receipt(p, c, lease.capability, [items[2]!.id]); x.advance(10);
        await x.delivery.receipt(p, c, lease.capability, [items[3]!.id]); x.advance(10);
        // One receipt of a DM and pushes on b1, q1 and q2.
        await sender.send(`${ME}/fe`, "three"); x.advance(10);
        for (const board of ["b1", "q1", "q2"]) { await tool("root-s", "board_post", { board, body: `mixed ${board}` }); x.advance(10); }
        const mixed = await x.delivery.pending(p, c, lease.capability);
        expect(mixed.map(i => i.id.split(":")[0])).toEqual(["direct", "push", "push", "push"]);
        await x.delivery.receipt(p, c, lease.capability, mixed.map(i => i.id)); x.advance(10);
        // fe answers q1's first job: a thread push to ops, whose receipt is the invoker's.
        const job = (items[3]!.event as { item: { post: { id: number } } }).item.post.id;
        await tool("root-a", "board_post", { board: "q1", body: "done", parent_id: job }); x.advance(10);
        const answered = await x.delivery.pending(p, ops.c, ops.lease.capability);
        expect(answered).toHaveLength(1);
        await x.delivery.receipt(p, ops.c, ops.lease.capability, answered.map(i => i.id)); x.advance(10);
        await x.delivery.renew(p, c, lease.capability); x.advance(10);
        await expect(x.delivery.renew(p, c, "no-such-capability")).rejects.toHaveProperty("code", "not_found"); x.advance(10);
        await expect(x.delivery.receipt(p, c, lease.capability, ["direct:999999"])).rejects.toHaveProperty("code", "not_found"); x.advance(10);
        await x.delivery.renew(p, c, lease.capability);
        await atSite("other", () => x.repo.write(() => {}));
      } finally { sender.close(); }
      return { renew: renew(), receipt: receipt() };
    };
    const dump = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const out: Record<string, string[]> = {};
      for (const [table, drop] of [["hosted_sessions", []], ["messages", []], ["mailbox_cursors", []], ["outbox", []], ["subscriptions", []], ["claim_events", ["id"]], ["dm_acks", []], ["access_log", ["id"]]] as const) {
        const rows: Array<Record<string, unknown>> = await sql.unsafe(`SELECT * FROM ${table}`);
        // A message's delivered_at is the application's wall clock (application.ts now), not the injected one: only
        // whether it was set is compared.
        const norm = (r: Record<string, unknown>) => table === "messages" ? { ...r, delivered_at: r.delivered_at === null ? null : "set" } : r;
        out[table] = rows.map(r => labelled(JSON.stringify(Object.fromEntries(Object.entries(norm(r)).filter(([k]) => !(drop as readonly string[]).includes(k)).sort(([a], [b]) => a < b ? -1 : 1)), (_k, v) => typeof v === "bigint" ? String(v) : v))).sort();
      }
      return out;
    };
    await using fastDb = await pgDatabase({ max: 2 });
    await using refDb = await pgDatabase({ max: 2 });
    let fastRows: Record<string, string[]>, refRows: Record<string, string[]>, fast: Awaited<ReturnType<typeof script>>, ref: Awaited<ReturnType<typeof script>>;
    { await using x = await leaseInstance(fastDb.url, { side: "fast" }); fast = await script(x, fastDb.sql); fastRows = await dump(fastDb.sql); }
    { await using x = await leaseInstance(refDb.url, { side: "ref", keyed: false }); ref = await script(x, refDb.sql); refRows = await dump(refDb.sql); }
    expect(fast).toEqual({ renew: { keyed: 2, miss: 1, skipped: 0 }, receipt: { keyed: 5, miss: 1, skipped: 0 } });
    expect(ref).toEqual({ renew: { keyed: 0, miss: 0, skipped: 3 }, receipt: { keyed: 0, miss: 0, skipped: 6 } });
    expect(fastRows).toEqual(refRows);
    // The rows the receipts wrote: every DM delivered, both boards' takes credited to fe's session, every push to fe and
    // the reply to ops delivered, two stale-capability audits.
    expect(fastRows.messages!.every(r => !r.includes('"delivered_at":null'))).toBe(true);
    const takes = fastRows.claim_events!.filter(r => r.includes('"event":"take"'));
    expect(takes).toHaveLength(3);
    expect(takes.every(r => r.includes('"session_id":"<root-a>"'))).toBe(true);
    expect(fastRows.outbox!.every(r => !r.includes('"delivered_at":null'))).toBe(true);
    expect(fastRows.access_log!.filter(r => r.includes("hosted.stale_capability"))).toHaveLength(2);
  });
});

// #1537 C5, C7: the subscriber's renew, receipt and pending (hosted `control`) and its delivery open and bind (`owning`)
// reuse the exchange's selection verdict (withPrior) in place of a second gate body. Each change between the selection
// and the call ends as it does with no verdict (today's full gate): the same answer, the same leases tracked, and the
// same rows, audits and refusal rows (every table but the OAuth ones, whose tokens are random; secrets normalized, session IDs and handles named by source). The change
// commits in one of three windows: before the call; inside the prior, after its checks outside the body and before the
// body (`beforePrior`; the full arm's reference is the change before the call, the same state when its gate starts);
// and after the gate or prior, before the call's own body (its testPause point; none for renew, whose fn goes straight
// to its keyed body, so the existing keyed renew tests cover that window against the gate's row). The changes: an end,
// a rebind (the generation bump, by this process with its notice and by an outside writer without one), the grant
// revoked (by this process and by an outside writer's UPDATE, whose NOTIFY this process may not have heard), the user
// disabled, the access token (the request's secret) revoked. Mutations: withPrior's bind_gen comparison dropped; its
// fallback on a miss replaced by the call (no full gate); the body's authorization read dropped (pinned by the
// existing "committed between withPrior's checks" tests); renew's own ownership/generation check dropped. Results in
// p1537/c4/result.md.
type VerdictOp = "renew" | "receipt" | "pending" | "open" | "bind";
const VERDICT_STALES = ["nothing", "end", "rebind", "rebind outside", "grant revoke", "grant revoke outside", "disable", "access revoke"] as const;
type VerdictStale = typeof VERDICT_STALES[number];
type VerdictWindow = "before" | "in prior" | "in call";
const CALL_PAUSE: Partial<Record<VerdictOp, string>> = { open: "hosted:owning:before-txn", bind: "hosted:owning:before-txn", receipt: "hosted:receipt:before-txn", pending: "hosted:pending:in-gate" };
const OAUTH_TABLES = /^(oauth_|auth_|gb_|schema_|hosted_meta$|sessions$|users$|login_)/;

async function verdictRun(op: VerdictOp, stale: VerdictStale, window: VerdictWindow, arm: "prior" | "full") {
  await using db = await pgDatabase({ max: 3 });
  await using x = await gateInstance(db.url, { oauth: true });
  const { p, token, access } = await issued(x);
  const s = await open(x, p, "root-s", "sender");
  const c = await open(x, p, "root-a", "fe"), id = c.id;
  await x.hosted.bind(p, c, { name: "be", create: true });
  const lease = await x.delivery.open(p, c);
  x.delivery.accept(lease);
  await x.hosted.run(p, s, "dm_send", (session, tx) => x.hosted.application.send(tx, session, "fe", "one"));
  const items = await x.delivery.pending(p, c, lease.capability);
  expect(items).toHaveLength(1);
  const verdict = (await x.hosted.snapshot(p, c)).verdict!;
  const prior = arm === "prior" ? verdict : undefined;
  const write = (fn: (tx: Tx) => Promise<unknown>) => atSite("other", () => x.repo.write(fn));
  const act = async () => {
    switch (stale) {
      case "nothing": return;
      case "end": await write(tx => x.repo.hosted.end(tx, id, "closed", x.clock)); return;
      case "rebind": await write(async tx => { const r = (await x.repo.hosted.get(tx, id))!; await x.repo.hosted.update(tx, id, { bind_gen: r.bind_gen + 1 }); }); return;
      case "rebind outside": await db.sql`UPDATE hosted_sessions SET bind_gen = bind_gen + 1 WHERE session_id = ${id}`; return;
      case "grant revoke": await write(tx => x.repo.oauth.revokeToken(tx, hashToken(token), OPENCODE_CLIENT, x.clock)); return;
      case "grant revoke outside": await db.sql`UPDATE oauth_grants SET revoked_at = ${x.clock} WHERE id = ${p.grantId}`; return;
      case "disable": await write(tx => x.repo.users.setDisabled(tx, p.authed.user_id, true)); return;
      case "access revoke": await write(tx => x.repo.oauth.revokeToken(tx, hashToken(access), OPENCODE_CLIENT, x.clock)); return;
    }
  };
  const call = (): Promise<unknown> => {
    switch (op) {
      case "renew": return x.delivery.renew(p, c, lease.capability, undefined, prior);
      case "receipt": return x.delivery.receipt(p, c, lease.capability, items.map(i => i.id), prior);
      case "pending": return x.delivery.pending(p, c, lease.capability, 100, prior);
      case "open": return x.delivery.open(p, c, {}, {}, prior);
      case "bind": return x.hosted.bind(p, c, { name: "qa", create: true }, undefined, prior);
    }
  };
  const answer = (pr: Promise<unknown>) => pr.then(() => "ok", (e: { code?: string; message?: string }) => labelled(`${e.code ?? "error"}: ${e.message}`));
  const method = op;
  const at = { gate: ["keyed", "miss", "skipped"].map(o => gateCount("gate", o as "keyed", method)), prior: ["keyed", "miss", "skipped"].map(o => gateCount("prior", o as "keyed", method)) };
  let outcome: string;
  if (window === "before") { await act(); outcome = await answer(call()); }
  else if (window === "in prior") {
    let ran = false;
    x.state.beforePrior = async () => { ran = true; await act(); };
    outcome = await answer(call());
    x.state.beforePrior = undefined;
    expect([op, stale, "beforePrior ran", ran]).toEqual([op, stale, "beforePrior ran", true]);
  } else outcome = await answer(hostedPause(CALL_PAUSE[op]!, call, act));
  const counts = { gate: ["keyed", "miss", "skipped"].map((o, i) => gateCount("gate", o as "keyed", method) - at.gate[i]!), prior: ["keyed", "miss", "skipped"].map((o, i) => gateCount("prior", o as "keyed", method) - at.prior[i]!) };
  // Posted audits (writeAudit) and end-of-call touches committed.
  await x.drain(); await x.drain();
  const secrets = [p.grantId, token, access, hashToken(token), hashToken(access)];
  const rows: Record<string, string[]> = {};
  const tables = (await db.sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`).map((r: { tablename: string }) => r.tablename).filter((t: string) => !OAUTH_TABLES.test(t));
  for (const table of tables) {
    let found: Array<Record<string, unknown>> = await db.sql.unsafe(`SELECT * FROM ${table}`);
    // A disable or revoke ends a user's roots in session-ID order (their lock order), and session IDs are random: a
    // binding event's id is compared as its place among its own session's events.
    if (table === "binding_events") {
      const seen = new Map<unknown, number>();
      found = found.sort((a, b) => Number(a.id) - Number(b.id)).map(r => {
        const n = (seen.get(r.session_id) ?? 0) + 1;
        seen.set(r.session_id, n);
        return { ...r, id: n };
      });
    }
    rows[table] = found.map(r => {
      // A column the application stamps with its wall clock (application.ts now: a hold's bound_at, a write receipt's
      // at, a message's delivered_at), not the injected one: only that it was set is compared.
      const wall = (v: unknown) => { const n = typeof v === "bigint" || typeof v === "string" && /^\d{13}$/.test(v) ? Number(v) : v; return typeof n === "number" && Math.abs(n - Date.now()) < 86_400_000 ? "wall" : v; };
      let text = JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== "id" || table !== "access_log").map(([k, v]) => [k, wall(v)]).sort(([a], [b]) => String(a) < String(b) ? -1 : 1)), (_k, v) => typeof v === "bigint" ? String(v) : v);
      for (const secret of secrets) text = text.split(secret).join("<secret>");
      return labelled(text);
    }).sort();
  }
  return { outcome, leases: x.delivery.activeLeaseCount, lost: x.hosted.refusalRowsLost, rows, counts };
}

describePg("control and owning reuse the exchange's verdict (#1537 C5, C7) (Postgres)", () => {
  // A normal exchange: the call's gate body is gone (0 at the gate site for its method), and its prior ran keyed.
  test("with nothing changed, each call's second gate body is a keyed prior: renew, receipt, pending, open, bind", async () => {
    for (const op of ["renew", "receipt", "pending", "open", "bind"] as const) {
      const full = await verdictRun(op, "nothing", "before", "full"), got = await verdictRun(op, "nothing", "before", "prior");
      expect([op, full.outcome, full.counts]).toEqual([op, "ok", { gate: [1, 0, 0], prior: [0, 0, 0] }]);
      expect([op, got.outcome, got.counts]).toEqual([op, "ok", { gate: [0, 0, 0], prior: [1, 0, 0] }]);
      expect([op, got.leases, got.lost, got.rows]).toEqual([op, full.leases, full.lost, full.rows]);
    }
  }, 120_000);

  for (const op of ["renew", "receipt", "pending", "open", "bind"] as const) {
    test(`${op}: each change between the selection and the call ends as it does with no verdict, in every window`, async () => {
      const windows: VerdictWindow[] = CALL_PAUSE[op] ? ["before", "in prior", "in call"] : ["before", "in prior"];
      const seen: string[] = [];
      for (const stale of VERDICT_STALES.filter(s => s !== "nothing")) for (const window of windows) {
        const ref = await verdictRun(op, stale, window === "in prior" ? "before" : window, "full");
        const got = await verdictRun(op, stale, window, "prior");
        expect([stale, window, got.outcome, got.leases, got.lost]).toEqual([stale, window, ref.outcome, ref.leases, ref.lost]);
        expect([stale, window, got.rows]).toEqual([stale, window, ref.rows]);
        // The prior site ran for every prior call (keyed or missed, or refused in its body).
        expect([stale, window, got.counts.prior.reduce((a: number, b: number) => a + b, 0) <= 1]).toEqual([stale, window, true]);
        seen.push(`${stale} / ${window}: ${got.outcome}`);
      }
      // A change that refuses refuses in both arms: the outcome list is what the reference gave.
      expect(seen.length).toBeGreaterThan(0);
    }, 600_000);
  }
});

// #1537 PR 5 (#1510 chunk 6a, docs/future/postgres-server.md D4): dm_send's tool body keyed on Postgres under the
// sender's root, the recipient's stream (`dm:<address>`) and, when the recipient has a live holder, that holder's root
// (D5's conservative key). A keyed send is held right after its INSERT (its id allocated, its row and FK locks taken)
// by a gate on messages.insert, with the timer's bodies deferred meanwhile (an exclusive one queued behind a held keyed
// body would hold every later body behind it); every wait has a deadline. Results and mutation killers: p1537/c5/result.md.
// The keyed write tools' gate counts (dm_send, board_post): every other tool's exclusive body counts `other` (#1604).
const writeGate = (o: "keyed" | "miss" | "skipped") => gateCount("tool", o, "dm_send") + gateCount("tool", o, "board_post");
const toolDelta = () => {
  const at = { keyed: writeGate("keyed"), miss: writeGate("miss"), skipped: writeGate("skipped") };
  return () => ({ keyed: writeGate("keyed") - at.keyed, miss: writeGate("miss") - at.miss, skipped: writeGate("skipped") - at.skipped });
};
const keyedTx = (tx: unknown) => (tx as { txn?: { keys?: ReadonlySet<string> } }).txn?.keys !== undefined;
// Bodies queued under a call's own sites (its gate body, its tool body), not a timer's.
const callWaiting = (x: LeaseInstance) => x.q.waitingAt("gate") + x.q.waitingAt("prior") + x.q.waitingAt("tool");
// Keyed sends held after their insert while `hold` is set; `entered`: `<sender> > <recipient>` in insert order.
function holdSends(x: LeaseInstance) {
  const sends = { hold: undefined as Gate | undefined, held: 0, entered: [] as string[] };
  const insert = x.repo.messages.insert;
  x.repo.messages.insert = (async (tx: Tx, sender: string, type: string, recipient: string, ...rest: unknown[]) => {
    const row = await (insert as (...a: unknown[]) => Promise<unknown>)(tx, sender, type, recipient, ...rest);
    if (keyedTx(tx) && currentSite() === "tool" && sends.hold) {
      sends.entered.push(`${sender} > ${recipient}`); sends.held++;
      try { await sends.hold.wait; } finally { sends.held--; }
    }
    return row;
  }) as typeof insert;
  return sends;
}
const bound = (x: LeaseInstance, p: OAuthPrincipal, source: string, name: string) => open(x, p, source, name);
const dm = (x: LeaseInstance, p: OAuthPrincipal, source: string, to: string, body: string, options: Parameters<LeaseInstance["application"]["send"]>[4] = {}) =>
  x.hosted.dmSend(p, ctx(source), to, body, options);

describePg("keyed dm_send (Postgres)", () => {
  // Two sends to one recipient (from different roots, the recipient with no live holder) run one at a time on its
  // stream key; a send to another recipient enters beside the held one. Ids then commit in allocation order per
  // address. Mutation: the `dm:` key dropped from runTool's keys (the second send to r1 enters beside the first).
  test("two sends to one recipient never overlap; a send to another recipient overlaps them", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-s3", "s3"], ["root-r1", "r1"], ["root-r2", "r2"]]) await bound(x, p, s!, n!);
    const sends = holdSends(x);
    const d = toolDelta();
    sends.hold = gate(); x.state.defer = gate();
    const first = dm(x, p, "root-s1", `${ME}/r1`, "one");
    await until(() => sends.held === 1, 10_000, "s1's send to r1 held after its insert");
    const second = dm(x, p, "root-s2", `${ME}/r1`, "two");
    try {
      // Queued on r1's stream in its tool body, or (a slow run past the gate's fast path) earlier, in an exclusive body.
      await until(() => callWaiting(x) === 1 || sends.held > 1, 10_000, "s2's send to r1 queued");
      expect(sends.held).toBe(1);
      const other = dm(x, p, "root-s3", `${ME}/r2`, "three");
      await until(() => sends.held === 2, 10_000, "s3's send to r2 entered beside s1's to r1");
      sends.hold.open();
      await Promise.all([first, second, other]);
    } finally { sends.hold.open(); x.state.defer?.open(); }
    expect(sends.entered).toEqual([`${ME}/s1 > ${ME}/r1`, `${ME}/s3 > ${ME}/r2`, `${ME}/s2 > ${ME}/r1`]);
    const r1 = await db.sql`SELECT id, body FROM messages WHERE recipient = ${`${ME}/r1`} ORDER BY id`;
    expect(r1.map((r: { body: string }) => r.body)).toEqual(["one", "two"]);
    expect(d()).toEqual({ keyed: 3, miss: 0, skipped: 0 });
  });

  // Two sends of one sender root run one at a time, whatever their recipients. Mutation: the sender's `root:` key
  // dropped (the second enters beside the first).
  test("two sends of one sender root run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-r1", "r1"], ["root-r2", "r2"]]) await bound(x, p, s!, n!);
    const sends = holdSends(x);
    sends.hold = gate(); x.state.defer = gate();
    const first = dm(x, p, "root-s1", `${ME}/r1`, "one");
    await until(() => sends.held === 1, 10_000, "the first send held");
    const second = dm(x, p, "root-s1", `${ME}/r2`, "two");
    try {
      // It queues on the root key, in its gate body (site prior) or its tool body.
      await until(() => callWaiting(x) === 1 || sends.held > 1, 10_000, "the second send queued on the sender's root");
      expect(sends.held).toBe(1);
    } finally { sends.hold.open(); x.state.defer?.open(); }
    await Promise.all([first, second]);
    expect(sends.entered).toEqual([`${ME}/s1 > ${ME}/r1`, `${ME}/s1 > ${ME}/r2`]);
  });

  // D5: a send to a recipient with a live holder (an open lease) waits for a keyed renew of that holder's root, which
  // can finish or rebuild the holder (its notice), then lands and wakes the lease. Mutation: the holder's `root:` key
  // dropped (the send commits while the renew is held).
  test("a send to a live holder waits for a running keyed renew of its root, then wakes the lease", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    const { c, id, lease, wakes } = await leased(x, p, "root-a", "fe");
    const d = toolDelta();
    x.advance(1_000);
    x.state.hold = gate(); x.state.defer = gate();
    const renewed = x.delivery.renew(p, c, lease.capability);
    await until(() => x.state.held === 1, 10_000, "the renew held at its update");
    const before = wakes.n;
    // Whether the send's insert ran while the renew was held.
    let early = false;
    const insert = x.repo.messages.insert;
    x.repo.messages.insert = ((...a: Parameters<typeof insert>) => { if (x.state.held > 0) early = true; return insert(...a); }) as typeof insert;
    const sent = dm(x, p, "root-s1", `${ME}/fe`, "to the holder");
    try {
      // Queued on the holder's root in its tool body, or (a slow run past the gate's fast path) earlier, exclusive.
      await until(() => callWaiting(x) === 1 || early, 10_000, "the send queued behind the held renew");
      expect(early).toBe(false);
      expect(x.state.entered).toEqual([`renew ${id}`]);
    } finally { x.state.hold.open(); x.state.defer?.open(); }
    await renewed;
    expect(await sent).toMatchObject({ delivered_now: true });
    await until(() => wakes.n > before, 10_000, "the lease woke for the DM");
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
  });

  // A→B beside B→A (neither recipient with a live holder, so their keys are disjoint): both held after their inserts
  // at once, neither waits on the other's locks (their rows in common take share locks at most: a reply's parent
  // FOR KEY SHARE), and both commit, with no 40P01.
  test("A to B and B to A held at once commit with no lock wait and no deadlock", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-a", "fa"); await bound(x, p, "root-b", "fb");
    const sends = holdSends(x);
    const d = toolDelta();
    sends.hold = gate(); x.state.defer = gate();
    const ab = dm(x, p, "root-a", `${ME}/fb`, "a to b"), ba = dm(x, p, "root-b", `${ME}/fa`, "b to a");
    try {
      await until(() => sends.held === 2, 10_000, "both sends held after their inserts");
      expect(await lockWaiters(db.sql)).toBe(0);
    } finally { sends.hold.open(); x.state.defer?.open(); }
    await Promise.all([ab, ba]);
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
    expect((await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n).toBe(2);
  });

  // A drain whose read lands mid-burst (a push session binding the recipient, held after its read) loses nothing:
  // sends committed before the read come through the drain, sends committed while it's held go to session.draining
  // through deliverSend (the keyed body's afterCommit effect), and each arrives once, in id order. Mutation: the keyed
  // body without effects (deliverSend refuses; the sends reject).
  test("a drain read in the middle of a burst of keyed sends loses nothing and delivers in id order", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-s2", "s2");
    const first = new AppSession(x.application, x.repo, p.authed, "rx", { key: "rx-key", bind: { create: true } });
    await first.connect();
    first.close();
    const d = toolDelta();
    const ids: number[] = [];
    const burst = async (tag: string) => {
      const out = await Promise.all([dm(x, p, "root-s1", `${ME}/rx`, `${tag} s1`), dm(x, p, "root-s2", `${ME}/rx`, `${tag} s2`)]);
      ids.push(...out.map(r => (r as { message_id: number }).message_id));
    };
    await burst("before");
    const rx = new AppSession(x.application, x.repo, p.authed, "rx", { key: "rx-key", bind: { create: true } });
    try {
      await hostedPause("server:drain:after-read", () => rx.connect(), async () => { await burst("during"); });
      await burst("after");
      const got = () => rx.events.filter(e => e.kind === "direct").map(e => (e as { message: { id: number } }).message.id);
      await until(() => got().length >= ids.length, 10_000, "every message delivered to rx");
      expect(got()).toEqual([...ids].sort((a, b) => a - b));
    } finally { rx.close(); }
    expect(d().keyed).toBe(6);
  });

  // The plan's live holder changed before the keyed body (a lease opened for the recipient after the pool's plan, so
  // the body holds no key of that root): the body's check before its insert misses, writing nothing, and the
  // exclusive body sends and wakes the new lease. Mutation: handleSend's holder guard dropped (the send runs keyed).
  test("a recipient whose live holder changed after the plan misses before the insert, and the exclusive body sends", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-a", "fe");
    const planned = gate(), arrived = gate();
    const plan = x.application.sendPlan;
    x.application.sendPlan = async (...a) => { const out = await plan(...a); arrived.open(); await planned.wait; return out; };
    const d = toolDelta();
    const sent = dm(x, p, "root-s1", `${ME}/fe`, "to a new holder");
    await arrived.wait;
    const wakes = { n: 0 };
    let lease;
    try {
      lease = await x.delivery.open(p, ctx("root-a"), { changed: () => { wakes.n++; } });
      x.delivery.accept(lease);
    } finally { planned.open(); }
    expect(await sent).toMatchObject({ delivered_now: true });
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    await until(() => wakes.n > 0, 10_000, "the new lease woke for the DM");
    expect((await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n).toBe(1);
  });

  // A plan whose recipient the body resolves differently misses before anything is written (the store's refusal of a
  // keyed insert without its `dm:` key is the backstop). Mutation: handleSend's recipient check dropped (the insert
  // refuses with a plain error and the send rejects).
  test("a plan whose recipient the body resolves differently misses, and the exclusive body sends", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
    const plan = x.application.sendPlan;
    x.application.sendPlan = async (...a) => { const out = await plan(...a); return out && { ...out, to: `${ME}/elsewhere` }; };
    const d = toolDelta();
    expect(await dm(x, p, "root-s1", `${ME}/r1`, "one")).toMatchObject({ delivered_now: false });
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect((await db.sql`SELECT recipient FROM messages`).map((r: { recipient: string }) => r.recipient)).toEqual([`${ME}/r1`]);
  });

  // A Slack-bridge human's session never plans keyed (its bodies share one afterRollback), nor runs sendKeyed; a send to
  // a human holder (the bridge's registered session) plans none either. Mutation: sendPlan's or sendKeyed's
  // `session.human` check dropped; sendPlan's human-holder check dropped.
  test("a human sender's send, or one to a human holder, has no keyed plan, and sendKeyed refuses a human as a miss", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-r1", "r1");
    const { session: human } = await x.application.attachHuman(p.authed, { deliver() {}, closed() {} });
    expect(await x.application.sendPlan(human, `${ME}/r1`)).toBeUndefined();
    const agent = new AppSession(x.application, x.repo, p.authed, "s1", { bind: { create: true } });
    await agent.connect();
    try {
      expect(await x.application.sendPlan(agent.session, `${ME}/r1`)).toMatchObject({ to: `${ME}/r1` });
      expect(await x.application.sendPlan(agent.session, `${ME}/human`)).toBeUndefined();
    } finally { agent.close(); }
    const plan = { from: human.primary, to: `${ME}/r1`, live: undefined, holder: null };
    await expect(x.repo.writeKeyedSend!([`root:none`, `dm:${ME}/r1`], tx => x.application.sendKeyed(tx, human, plan, `${ME}/r1`, "hi"))).rejects.toBeInstanceOf(KeyedSendMiss);
    expect((await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n).toBe(0);
  });

  // The enforcement (D4): a keyed body without the recipient's `dm:` key refuses messages.insert before any statement;
  // writeKeyedSend takes only a root and exactly one stream, and lets its afterCommit effects run where a plain keyed
  // body refuses them. Mutation: writeKeyedSend's key check dropped (the malformed key sets run).
  test("a keyed insert without its dm: key refuses; writeKeyedSend takes a root and exactly one stream, and runs its effects", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-r1", "r1");
    const insert = (tx: Tx) => x.repo.messages.insert(tx, `${ME}/s`, "user", `${ME}/r1`, "x", null);
    await expect(x.repo.writeKeyed(["root:a"], insert)).rejects.toThrow(`without the key dm:${ME}/r1`);
    await expect(x.repo.writeKeyedSend!(["root:a", `dm:${ME}/r2`], insert)).rejects.toThrow(`without the key dm:${ME}/r1`);
    for (const keys of [[`dm:${ME}/r1`], ["root:a"], ["root:a", `dm:${ME}/r1`, `dm:${ME}/r2`], ["root:", `dm:${ME}/r1`], ["root:a", "dm:"]]) {
      await expect(x.repo.writeKeyedSend!(keys, insert)).rejects.toThrow("writeKeyedSend: a keyed send names a root and exactly one recipient stream");
    }
    let ran = 0;
    await expect(x.repo.writeKeyed(["root:a"], async tx => { tx.afterCommit(() => { ran++; }); })).rejects.toThrow("afterCommit effect refused in a keyed write body");
    await x.repo.writeKeyedSend!(["root:a", `dm:${ME}/r1`], async tx => { await insert(tx); tx.afterCommit(() => { ran++; }); });
    expect(ran).toBe(1);
    expect((await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n).toBe(1);
  });

  // A normal exchange: the selection's verdict, then dm_send reusing it (withPrior), keyed in its tool body: counted as
  // the tool site's dm_send keyed, the prior's tool keyed, and one keyed body at the queue's `tool` site. The body's
  // statements are pinned so a later cut changes them on purpose (#1537 C6 among them): to a same-user recipient with
  // no live holder (isAuthorized stubbed, so fence's authorization reads nothing; fence takes no grant lock), 18
  // statements in 13 round trips: BEGIN; fence's store.lock (the root probe, then the row FOR UPDATE; rootOf reuses
  // them); sendKeyed's disabled read; the recipient's alias find (memoized: aliasHidden and the wake reuse it); dedup's
  // SAVEPOINT, prune and first claim (one flight); isHuman; the insert; lastSeen, its holder's sight (#1640,
  // presence.ts) and the undelivered count (one flight); the receipt upsert; RELEASE; the hosted.write audit and the auth-mark read (one flight); COMMIT.
  test("dm_send in a normal exchange runs keyed, counted by method, with a pinned statement count", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
    const c = ctx("root-s1");
    await dm(x, p, "root-s1", `${ME}/r1`, "warm");
    const at = statementTotals("tool"), prior = gateCount("prior", "keyed", "tool"), d = toolDelta(), method = gateCount("tool", "keyed", "dm_send");
    const { verdict } = await x.hosted.snapshot(p, c, false);
    await x.hosted.dmSend(p, c, `${ME}/r1`, "in an exchange", {}, undefined, verdict);
    const now = statementTotals("tool");
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(gateCount("tool", "keyed", "dm_send") - method).toBe(1);
    expect(gateCount("prior", "keyed", "tool") - prior).toBe(1);
    expect({ bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips }).toEqual({ bodies: 1, statements: 18, roundTrips: 13 });
  });
});

describePg("keyed dm_send rows (Postgres)", () => {
  // The sender's binding changed after the call's gate (its root's bind_gen moved while the call waits at
  // hosted:tool:in-gate): the keyed body's fence refuses it unbound, a miss with nothing written, and the exclusive
  // body's fence refuses it again. Mutation: runTool's keyed body without its fence (the send commits keyed).
  test("a sender whose binding changed after the gate is refused unbound, keyed attempt and exclusive body alike", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
    const d = toolDelta();
    const out = await hostedPause("hosted:tool:in-gate", () => dm(x, p, "root-s1", `${ME}/r1`, "after rebind"), async () => {
      const bumped = await db.sql`UPDATE hosted_sessions SET bind_gen = bind_gen + 1 WHERE session_id = ${idOf("root-s1")} AND root_session_id IS NULL RETURNING session_id`;
      expect(bumped).toHaveLength(1);
    }).then(r => `sent ${JSON.stringify(r)}`, (e: { code?: string; message?: string }) => `refused ${e.code}: ${e.message}`);
    expect(out).toBe("refused unbound: session binding changed; select the current binding again");
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect((await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n).toBe(0);
  });

  // One script on two databases, keyed tool bodies on and off: keyed sends (plain, a replay, a resend, pending, a reply,
  // to a live holder), misses (a policy deny, whose authz.decision row the exclusive body writes once; a missing
  // alias's refusal; a disabled user, whose session the exclusive body terminates) and a skip (a send with files). Every row matches, message ids included (no keyed attempt
  // allocated one). Mutations: runTool's miss path skipping the exclusive body (the deny row and refusal differ);
  // the keyed attempt's refusal rows flushed as well as the exclusive body's (two deny rows).
  test("keyed sends and miss-then-exclusive write the same rows as the exclusive bodies alone", async () => {
    const script = async (x: LeaseInstance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const p = await leasePrincipal(x, sql);
      const other = await seed(x.repo, async tx => {
        const u = await x.repo.users.upsertByEmail(tx, "other@example.com", null);
        await x.repo.aliases.create(tx, { scope_kind: "person", scope_ref: u.email, name: "human" }, u.email);
        return u;
      });
      await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
      await leased(x, p, "root-a", "fe");
      const d = toolDelta();
      // The replay's note and first_at, and last_seen's age, carry the wall clock the two runs don't share.
      const outcome = (q: Promise<unknown>) => q.then(r => JSON.stringify(r), (e: { code?: string; message?: string }) => `refused ${e.code}: ${e.message}`)
        .then(t => labelled(t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/-?\d+[smhd] ago/g, "<ago>")));
      const out: string[] = [];
      const step = async (q: Promise<unknown>) => { out.push(await outcome(q)); x.advance(10); };
      await step(dm(x, p, "root-s1", `${ME}/r1`, "one"));
      await step(dm(x, p, "root-s1", `${ME}/r1`, "one"));
      await step(dm(x, p, "root-s1", `${ME}/r1`, "one", { resend: true }));
      await step(dm(x, p, "root-s1", `${ME}/r1`, "owe me", { pending: true }));
      const parent = Number((await sql`SELECT min(id) AS id FROM messages`)[0].id);
      await step(dm(x, p, "root-r1", `${ME}/s1`, "reply", { parent_id: parent }));
      await step(dm(x, p, "root-s1", `${ME}/fe`, "to the holder"));
      await step(dm(x, p, "root-s1", `${other.email}/human`, "denied"));
      await step(dm(x, p, "root-s1", `${ME}/nobody`, "missing"));
      await step(dm(x, p, "root-s1", `${ME}/r1`, "with files", { attachment_ids: [999] }));
      // Last: the user's row marked disabled after the call's gate, before its tool body, by a bare UPDATE (users.setDisabled
      // would also end the sessions, which fence then refuses first; isAuthorized is stubbed, so fence passes): the keyed
      // body misses on its own user read, and the exclusive body's valid() terminates the session and refuses.
      await step(hostedPause("hosted:tool:in-gate", () => dm(x, p, "root-s1", `${ME}/r1`, "disabled"),
        async () => { await sql`UPDATE users SET disabled_at = ${x.clock} WHERE id = ${p.authed.user_id}`; }));
      await atSite("other", () => x.repo.write(() => {}));
      return { counts: d(), out };
    };
    const dump = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const out: Record<string, string[]> = {};
      // Receipts' `at`, holds' bound_at, a replay's first_at and last_seen's age are the wall clock, which the runs don't share.
      for (const [table, drop] of [["messages", []], ["write_receipts", ["at"]], ["mailbox_cursors", []], ["access_log", ["id"]], ["hosted_sessions", []], ["binding_events", ["id"]], ["ids", []], ["alias_holds", ["bound_at"]]] as const) {
        const rows: Array<Record<string, unknown>> = await sql.unsafe(`SELECT * FROM ${table}`);
        out[table] = rows.map(r => labelled(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !(drop as readonly string[]).includes(k)).sort(([a], [b]) => a < b ? -1 : 1)), (_k, v) => typeof v === "bigint" ? String(v) : v)
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/-?\d+[smhd] ago/g, "<ago>"))).sort();
      }
      return out;
    };
    await using fastDb = await pgDatabase({ max: 2 });
    await using refDb = await pgDatabase({ max: 2 });
    let fastRows: Record<string, string[]>, refRows: Record<string, string[]>, fast: Awaited<ReturnType<typeof script>>, ref: Awaited<ReturnType<typeof script>>;
    { await using x = await leaseInstance(fastDb.url, { side: "fast" }); fast = await script(x, fastDb.sql); fastRows = await dump(fastDb.sql); }
    { await using x = await leaseInstance(refDb.url, { side: "ref", keyedTools: false }); ref = await script(x, refDb.sql); refRows = await dump(refDb.sql); }
    expect(fast.out).toEqual(ref.out);
    expect(fast.counts).toEqual({ keyed: 6, miss: 3, skipped: 1 });
    expect(ref.counts).toEqual({ keyed: 0, miss: 0, skipped: 10 });
    expect(fast.out.at(-1)).toMatch(/^refused/);
    expect(fastRows).toEqual(refRows);
    expect(fastRows.access_log!.filter(r => r.includes('"authz.decision"'))).toHaveLength(1);
    expect(fastRows.access_log!.filter(r => r.includes('"request.replayed"'))).toHaveLength(1);
    expect(fastRows.access_log!.filter(r => r.includes('"request.resent"'))).toHaveLength(1);
  });
});

// board_post keyed (#1537 PR 6, D4): a keyed post is held after its insert (its id allocated, its row and FK locks
// taken), or after its outbox insert (its last write), by a gate on the boards store, with the timer's bodies deferred
// meanwhile; every wait has a deadline. A held post counts in x.state.held, so an exclusive body that starts beside it
// is marked startedHeld. Results and mutation killers: p1537/c6/result.md.
const boardTool = (x: LeaseInstance, p: OAuthPrincipal, source: string, name: string, args: Record<string, unknown>) =>
  x.hosted.run(p, ctx(source), name, (session, tx) => x.application.call(tx, session, name, args));
const post = (x: LeaseInstance, p: OAuthPrincipal, source: string, args: Record<string, unknown>) => x.hosted.boardPost(p, ctx(source), args);
const postId = (r: unknown) => (r as { post_id: number }).post_id;
function holdPosts(x: LeaseInstance, at: "insert" | "outbox" = "insert") {
  const posts = { hold: undefined as Gate | undefined, held: 0, entered: [] as string[] };
  const wait = async (what: string) => {
    posts.entered.push(what); posts.held++; x.state.held++;
    try { await posts.hold!.wait; } finally { posts.held--; x.state.held--; }
  };
  if (at === "insert") {
    const insertPost = x.repo.boards.insertPost;
    x.repo.boards.insertPost = (async (tx: Tx, row: Parameters<typeof insertPost>[1]) => {
      const out = await insertPost(tx, row);
      if (keyedTx(tx) && currentSite() === "tool" && posts.hold) await wait(`${row.author} > #${row.board}`);
      return out;
    }) as typeof insertPost;
  } else {
    const insertOutbox = x.repo.boards.insertOutbox;
    x.repo.boards.insertOutbox = (async (tx: Tx, id: number, targets: Parameters<typeof insertOutbox>[2]) => {
      await insertOutbox(tx, id, targets);
      if (keyedTx(tx) && currentSite() === "tool" && posts.hold) await wait(`post ${id}`);
    }) as typeof insertOutbox;
  }
  return posts;
}
const subscribe = (x: LeaseInstance, handle: string, board: string, mode: "push" | "digest" | "off" = "push") =>
  seed(x.repo, tx => x.repo.boards.setSubscription(tx, handle, board, mode));
// Service `svc`'s queue board `name` (scope `service:<svc>`, as a service's session creates it); `grant`: ME's user
// holds service_invoke on svc.
async function serviceBoard(sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], name: string, svc = "svc", grant = true) {
  await sql`INSERT INTO principals (kind, name, created_at) VALUES ('service', ${svc}, 0) ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO boards (name, purpose, scope, kind, created_by, created_at) VALUES (${name}, 'service', ${`service:${svc}`}, 'queue', ${`${ME}/s1`}, 0)`;
  if (grant) {
    await sql`INSERT INTO role_bindings (principal_id, role, scope_id, granted_by, granted_at)
      SELECT h.id, 'service_invoke', s.id, NULL, 0 FROM principals h, principals s
      WHERE h.kind = 'user' AND h.name = ${ME} AND s.kind = 'service' AND s.name = ${svc} ON CONFLICT DO NOTHING`;
  }
}
const claimRows = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) =>
  (await sql`SELECT key, holder FROM claims ORDER BY key`).map((r: { key: string; holder: string }) => ({ key: r.key, holder: r.holder }));
const claimEvents = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], notes = false) =>
  (await sql`SELECT key, handle, event, note FROM claim_events ORDER BY id`).map((r: { key: string; handle: string; event: string; note: string | null }) =>
    ({ key: r.key, handle: r.handle, event: r.event, ...(notes ? { note: r.note } : {}) }));

describePg("keyed board_post (Postgres)", () => {
  // Two posts on one board (from different roots) run one at a time on its key; a post on another board enters beside
  // the held one. Ids then commit in allocation order per board, where every reader's cursor is. Mutation: the
  // `board:` key dropped from boardPost's keys (writeKeyedPost refuses the key set; with its check gone too, the second
  // post on b1 enters beside the first).
  test("two posts on one board never overlap; a post on another board overlaps them", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-s3", "s3"], ["root-o", "owner"]]) await bound(x, p, s!, n!);
    await boardTool(x, p, "root-o", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-o", "board_create", { name: "b2", purpose: "two" });
    const posts = holdPosts(x);
    const d = toolDelta();
    posts.hold = gate(); x.state.defer = gate();
    const first = post(x, p, "root-s1", { board: "b1", body: "one" });
    await until(() => posts.held === 1, 10_000, "s1's post on b1 held after its insert");
    const second = post(x, p, "root-s2", { board: "b1", body: "two" });
    try {
      await until(() => callWaiting(x) === 1 || posts.held > 1, 10_000, "s2's post on b1 queued");
      expect(posts.held).toBe(1);
      const other = post(x, p, "root-s3", { board: "b2", body: "three" });
      await until(() => posts.held === 2, 10_000, "s3's post on b2 entered beside s1's on b1");
      posts.hold.open();
      await Promise.all([first, second, other]);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    expect(posts.entered).toEqual([`${ME}/s1 > #b1`, `${ME}/s3 > #b2`, `${ME}/s2 > #b1`]);
    const b1 = await db.sql`SELECT body FROM posts WHERE board = 'b1' ORDER BY id`;
    expect(b1.map((r: { body: string }) => r.body)).toEqual(["one", "two"]);
    expect(d()).toEqual({ keyed: 3, miss: 0, skipped: 0 });
  });

  // Two posts of one root run one at a time, whatever their boards. Mutation: the poster's `root:` key dropped (the
  // second enters beside the first; writeKeyedPost's check refuses first, so with that check gone too).
  test("two posts of one root run one at a time", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-s1", "board_create", { name: "b2", purpose: "two" });
    const posts = holdPosts(x);
    posts.hold = gate(); x.state.defer = gate();
    const first = post(x, p, "root-s1", { board: "b1", body: "one" });
    await until(() => posts.held === 1, 10_000, "the first post held");
    const second = post(x, p, "root-s1", { board: "b2", body: "two" });
    try {
      await until(() => callWaiting(x) === 1 || posts.held > 1, 10_000, "the second post queued on the root");
      expect(posts.held).toBe(1);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    await Promise.all([first, second]);
    expect(posts.entered).toEqual([`${ME}/s1 > #b1`, `${ME}/s1 > #b2`]);
  });

  // A push subscriber's drain whose read lands mid-burst (a session binding the address, held after its first board
  // read) loses nothing: posts committed before come through that drain, posts committed while it's held through the
  // wakes (the keyed body's afterCommit effects), each once, in id order. Mutation: the keyed body without effects
  // (the posts reject: an effect refused in a keyed write body).
  test("a subscriber's drain in the middle of a burst of keyed posts loses nothing and delivers in id order", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-s2", "s2");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await subscribe(x, `${ME}/rx`, "b1");
    const first = new AppSession(x.application, x.repo, p.authed, "rx", { key: "rx-key", bind: { create: true } });
    await first.connect();
    first.close();
    const d = toolDelta();
    const ids: number[] = [];
    const burst = async (tag: string) => {
      const out = await Promise.all([post(x, p, "root-s1", { board: "b1", body: `${tag} s1` }), post(x, p, "root-s2", { board: "b1", body: `${tag} s2` })]);
      ids.push(...out.map(postId));
    };
    await burst("before");
    const rx = new AppSession(x.application, x.repo, p.authed, "rx", { key: "rx-key", bind: { create: true } });
    try {
      await hostedPause("server:drain-boards:before-read", () => rx.connect(), async () => { await burst("during"); });
      await burst("after");
      const got = () => rx.events.filter(e => e.kind === "board").map(e => ((e as { item: { post?: { id: number } } }).item.post?.id));
      await until(() => got().length >= ids.length, 10_000, "every post delivered to rx");
      expect(got()).toEqual([...ids].sort((a, b) => a - b));
    } finally { rx.close(); }
    expect(d().keyed).toBe(6);
  });

  // Post against a bind, a subscribe and an unsubscribe (each exclusive: a gate body, two tool bodies), queued while the
  // post is held: none starts until it commits, so a subscribe queued after it misses it (its cursor is at the tip) and
  // an unsubscribe queued after it still got it; the next post sees both changes. Mutation: the scheduler letting an
  // exclusive body start beside a keyed one (store/queue.ts startNext): each starts while the post is held.
  test("a bind, a subscribe and an unsubscribe queued behind a held post start after it commits", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-s3", "s3"]]) await bound(x, p, s!, n!);
    await open(x, p, "root-r");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-s3", "board_subscribe", { board: "b1", mode: "push" });
    const posts = holdPosts(x);
    const d = toolDelta();
    x.state.exclusive = [];
    posts.hold = gate(); x.state.defer = gate();
    const held = post(x, p, "root-s1", { board: "b1", body: "first" });
    let bind, sub, unsub;
    try {
      await until(() => posts.held === 1, 10_000, "the post held");
      bind = x.hosted.bind(p, ctx("root-r"), { name: "rx", create: true });
      sub = boardTool(x, p, "root-s2", "board_subscribe", { board: "b1", mode: "push" });
      unsub = boardTool(x, p, "root-s3", "board_subscribe", { board: "b1", mode: "off" });
      // One body of each call, not counting the timer's: where each waits depends on where it met the first exclusive
      // waiter (a subscribe's keyed gate body or its tool body; the bind's prior touch, keyed gate or owning body), and
      // each call has at most one body queued at a time.
      const calls = () => x.q.waiting - x.q.waitingAt("heartbeat") - x.q.waitingAt("sweep") - x.q.waitingAt("reconcile");
      await until(() => calls() >= 3, 10_000, "a body of the bind and of both subscribes queued");
      expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    const firstId = postId(await held);
    await Promise.all([bind, sub, unsub]);
    expect(x.state.exclusive.filter(b => b.startedHeld)).toEqual([]);
    const second = postId(await post(x, p, "root-s1", { board: "b1", body: "second" }));
    const outbox = async (id: number) => (await db.sql`SELECT handle FROM outbox WHERE post_id = ${id} ORDER BY handle`).map((r: { handle: string }) => r.handle);
    expect(await outbox(firstId)).toEqual([`${ME}/s3`]);
    expect(await outbox(second)).toEqual([`${ME}/s2`]);
    expect(Number((await db.sql`SELECT cursor FROM subscriptions WHERE board = 'b1' AND handle = ${`${ME}/s2`}`)[0].cursor)).toBeGreaterThanOrEqual(firstId);
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
  });

  // A post with a push subscriber beside a dm_send to that subscriber: disjoint keys (board and poster root; the DM's
  // stream and sender root), so the DM commits while the post is held, and the subscriber gets both.
  test("a dm_send to a post's subscriber commits while the post is held", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-r1", "r1"]]) await bound(x, p, s!, n!);
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-r1", "board_subscribe", { board: "b1", mode: "push" });
    const posts = holdPosts(x, "outbox");
    const d = toolDelta();
    posts.hold = gate(); x.state.defer = gate();
    const held = post(x, p, "root-s1", { board: "b1", body: "news" });
    try {
      await until(() => posts.held === 1, 10_000, "the post held after its outbox insert");
      expect(await dm(x, p, "root-s2", `${ME}/r1`, "meanwhile")).toMatchObject({ message_id: expect.any(Number) });
      expect(posts.held).toBe(1);
      expect(await lockWaiters(db.sql)).toBe(0);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    const id = postId(await held);
    expect((await db.sql`SELECT handle FROM outbox WHERE post_id = ${id}`).map((r: { handle: string }) => r.handle)).toEqual([`${ME}/r1`]);
    expect((await db.sql`SELECT count(*)::int AS n FROM messages WHERE recipient = ${`${ME}/r1`}`)[0].n).toBe(1);
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
  });

  // A on b1 beside B on b2, each subscribed to the other's board (each post writes an outbox row for the other's
  // address), then each replying in the other's thread (the parent FOR KEY SHARE): both held after their last write at
  // once, neither waits on a lock, and both commit, with no 40P01.
  test("crossed posts and crossed replies held at once commit with no lock wait and no deadlock", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-a", "fa"); await bound(x, p, "root-b", "fb");
    await boardTool(x, p, "root-a", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-b", "board_create", { name: "b2", purpose: "two" });
    await boardTool(x, p, "root-a", "board_subscribe", { board: "b2", mode: "push" });
    await boardTool(x, p, "root-b", "board_subscribe", { board: "b1", mode: "push" });
    const posts = holdPosts(x, "outbox");
    const d = toolDelta();
    const pair = async (a: Record<string, unknown>, b: Record<string, unknown>) => {
      posts.hold = gate(); x.state.defer = gate();
      const pa = post(x, p, "root-a", a), pb = post(x, p, "root-b", b);
      try {
        await until(() => posts.held === 2, 10_000, "both posts held after their outbox inserts");
        expect(await lockWaiters(db.sql)).toBe(0);
      } finally { posts.hold.open(); x.state.defer?.open(); }
      return (await Promise.all([pa, pb])).map(postId);
    };
    const [onB1, onB2] = await pair({ board: "b1", body: "a on b1" }, { board: "b2", body: "b on b2" });
    await pair({ board: "b2", body: "a replies", parent_id: onB2 }, { board: "b1", body: "b replies", parent_id: onB1 });
    expect(d()).toEqual({ keyed: 4, miss: 0, skipped: 0 });
    expect((await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n).toBe(4);
  });

  // A plan whose board the body resolves differently misses before the insert, and the exclusive body posts. Mutation:
  // handleBoardPost's board check dropped (insertPost's refuseKeyed throws, which fails the call as a fault).
  test("a plan whose board the body resolves differently misses, and the exclusive body posts", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    const plan = x.application.postPlan;
    x.application.postPlan = async (...a) => { const out = await plan(...a); return out && { board: "elsewhere" }; };
    const d = toolDelta();
    expect(await post(x, p, "root-s1", { board: "b1", body: "one" })).toMatchObject({ board: "b1" });
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect((await db.sql`SELECT board FROM posts`).map((r: { board: string }) => r.board)).toEqual(["b1"]);
  });

  // A queue board's top-level post and its lane's reply run keyed on the board (#1594): the post rotates (the lane's
  // claim and its take event), the reply acks (the claim deleted, a release noted "ack"). Mutations: postPlan's queue
  // exit restored (skipped, not keyed); handleBoardPost's queue miss restored (a miss); insertClaimEvent refusing every
  // keyed body (the post fails as a fault).
  test("a queue board's post and its lane's reply run keyed: the post rotates to the lane, the reply acks", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-l", "lane");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
    const d = toolDelta();
    const job = postId(await post(x, p, "root-s1", { board: "q1", body: "job" }));
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(await claimRows(db.sql)).toEqual([{ key: `queue:q1:${job}`, holder: `${ME}/lane` }]);
    expect(await claimEvents(db.sql)).toEqual([{ key: `queue:q1:${job}`, handle: `${ME}/lane`, event: "take" }]);
    await post(x, p, "root-l", { board: "q1", body: "done", parent_id: job });
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
    expect(await claimRows(db.sql)).toEqual([]);
    expect((await claimEvents(db.sql, true)).at(-1)).toEqual({ key: `queue:q1:${job}`, handle: `${ME}/lane`, event: "release", note: "ack" });
  });

  // The plan leaves each exclusive case out: a Slack-bridge human's session, files, `attachments`, an `@id:` mention,
  // an invocation the pool denies, a human address, a missing board. A queue board's post and reply plan their board,
  // and so does an allowed invocation (#1594). Mutations: each of postPlan's checks dropped (that case plans a board).
  // postPlan's deny exit is a backstop this can't isolate: a principal the invocation denies can't see the board either
  // (readableBoard refuses it as missing, so the plan is undefined without the exit), and the body misses on a deny.
  test("postPlan has no plan for the exclusive cases", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-h", "hum");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await serviceBoard(db.sql, "svc-ok", "svc-ok");
    await serviceBoard(db.sql, "svc-b", "svc", false);
    await db.sql`UPDATE aliases SET human = true WHERE name = 'hum'`;
    // The application sessions below bind the same names: the hosted roots let them go first.
    await x.hosted.unbind(p, ctx("root-s1"), { name: "s1" }); await x.hosted.unbind(p, ctx("root-h"), { name: "hum" });
    const { session: human } = await x.application.attachHuman(p.authed, { deliver() {}, closed() {} });
    const agent = new AppSession(x.application, x.repo, p.authed, "s1", { push: false });
    await agent.connect();
    const hum = new AppSession(x.application, x.repo, p.authed, "hum", { push: false });
    await hum.connect();
    try {
      const plan = (args: Record<string, unknown>, s = agent.session) => x.application.postPlan(s, args);
      expect(await plan({ board: "b1", body: "ok @s1" })).toEqual({ board: "b1" });
      expect(await plan({ board: "b1", body: "ok", attachment_ids: [] })).toEqual({ board: "b1" });
      expect(await plan({ board: "q1", body: "job" })).toEqual({ board: "q1" });
      expect(await plan({ board: "q1", body: "done", parent_id: 1 })).toEqual({ board: "q1" });
      expect(await plan({ board: "svc-ok", body: "invoke" })).toEqual({ board: "svc-ok" });
      expect(await plan({ board: "b1", body: "ok" }, human)).toBeUndefined();
      expect(await plan({ board: "q1", body: "job" }, human)).toBeUndefined();
      expect(await plan({ board: "b1", body: "files", attachment_ids: [1] })).toBeUndefined();
      expect(await plan({ board: "b1", body: "files", attachments: [] })).toBeUndefined();
      expect(await plan({ board: "b1", body: `hi @${agent.id}` })).toBeUndefined();
      expect(await plan({ board: "svc-b", body: "invoke" })).toBeUndefined();
      expect(await plan({ board: "b1", body: "as a human" }, hum.session)).toBeUndefined();
      expect(await plan({ board: "nowhere", body: "missing" })).toBeUndefined();
    } finally { agent.close(); hum.close(); }
  });

  // The lane order reads live presence inside the keyed body (#1594, D4: a synchronous registry read, only a
  // preference): of two lanes never woken, `la` sorts first by name but holds no lease, `lb` is live, and the keyed
  // post goes to lb. Mutations: `ctx.online` left throwing on a queue board (a miss, not keyed); `online` passed as
  // undefined (la gets it).
  test("a keyed queue post's lane order prefers a live lane", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-a", "la");
    const lb = await leased(x, p, "root-b", "lb");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-a", "board_subscribe", { board: "q1", mode: "push" });
    await boardTool(x, p, "root-b", "board_subscribe", { board: "q1", mode: "push" });
    expect(lb.lease).toBeDefined();
    const d = toolDelta();
    const job = postId(await post(x, p, "root-s1", { board: "q1", body: "job" }));
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(await claimRows(db.sql)).toEqual([{ key: `queue:q1:${job}`, holder: `${ME}/lb` }]);
  });

  // Two posts on one queue board serialize on its key and rotate: the second waits for the first's commit and sees its
  // take, so the two go to different lanes; a post on another queue board enters beside them. Mutation: the board key
  // made per post (hosted.ts boardPost's keys, with refuseKeyed's key check relaxed to the board: prefix so the store
  // lets it through): the second post enters beside the first.
  test("two posts on one queue board run one at a time and rotate; a post on another queue board overlaps them", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-s3", "s3"], ["root-a", "la"], ["root-b", "lb"]]) await bound(x, p, s!, n!);
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-s1", "board_create", { name: "q2", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-a", "board_subscribe", { board: "q1", mode: "push" });
    await boardTool(x, p, "root-b", "board_subscribe", { board: "q1", mode: "push" });
    const posts = holdPosts(x);
    const d = toolDelta();
    posts.hold = gate(); x.state.defer = gate();
    const first = post(x, p, "root-s1", { board: "q1", body: "one" });
    await until(() => posts.held === 1, 10_000, "s1's post on q1 held after its insert");
    const second = post(x, p, "root-s2", { board: "q1", body: "two" });
    try {
      await until(() => callWaiting(x) === 1 || posts.held > 1, 10_000, "s2's post on q1 queued");
      expect(posts.held).toBe(1);
      const other = post(x, p, "root-s3", { board: "q2", body: "three" });
      await until(() => posts.held === 2, 10_000, "s3's post on q2 entered beside s1's on q1");
      posts.hold.open();
      await Promise.all([first, second, other]);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    expect(posts.entered).toEqual([`${ME}/s1 > #q1`, `${ME}/s3 > #q2`, `${ME}/s2 > #q1`]);
    const held = await db.sql`SELECT p.body, c.holder FROM claims c JOIN posts p ON c.key = 'queue:q1:' || p.id ORDER BY p.id`;
    expect(held.map((r: { body: string; holder: string }) => [r.body, r.holder])).toEqual([["one", `${ME}/la`], ["two", `${ME}/lb`]]);
    expect(d()).toEqual({ keyed: 3, miss: 0, skipped: 0 });
  });

  // An invocation the pool allowed but whose binding is revoked before the body (principle 11: the body decides it
  // again on its own transaction) misses with nothing written, and the exclusive body refuses it as a missing board,
  // writing the deny's row and charging the deny limiter once. Twenty such calls (the first planned for real, the
  // rest stubbed to plan anyway) write twenty deny rows, under the limiter's burst of 30 only if each charges once.
  // Mutations: the keyed body recording the deny before it misses (a charge per attempt: the limiter stops the rows at
  // 15); the miss turned into a plain Error (the call fails as a fault). Deleting the body's explicit deny miss fails no
  // test: the hidden-board refusal after it misses too and drops the deferred row. The line states the intent.
  test("an invocation revoked between plan and body misses, and the exclusive body refuses it with one deny row", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await serviceBoard(db.sql, "svc-b");
    const plan = x.application.postPlan;
    let planned = 0;
    x.application.postPlan = async (...a) => {
      const out = await plan(...a);
      if (out) { planned++; await db.sql`DELETE FROM role_bindings WHERE role = 'service_invoke'`; }
      return out ?? { board: "svc-b" };
    };
    const d = toolDelta();
    for (let i = 0; i < 20; i++) await expect(post(x, p, "root-s1", { board: "svc-b", body: `invoke ${i}` })).rejects.toThrow("no such board #svc-b; see board_list");
    expect(planned).toBe(1);
    expect(d()).toEqual({ keyed: 0, miss: 20, skipped: 0 });
    const rows = (await accessAudits(x.repo, "authz.decision")).filter(r => r.detail.verb === "service.invoke");
    expect(rows).toHaveLength(20);
    expect(rows.every(r => r.detail.allow === false && r.target === "service:svc")).toBe(true);
    expect((await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n).toBe(0);
  });

  // An allowed invocation runs keyed and records one allow row naming its post. A miss forced after that row (the
  // hosted.write audit, the keyed body's last write) rolls it back with the post, and the exclusive retry writes it
  // once: two posts, two allow rows, each naming its own. Mutation: the allow recorded outside the body's transaction
  // (on repo.read: the post guard refuses it inside a body, failing the call; without that guard the missed attempt's
  // row would survive, three rows).
  test("an allowed invocation runs keyed with one allow row naming its post, and a miss after it writes the row once", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await serviceBoard(db.sql, "svc-b");
    const d = toolDelta();
    const first = postId(await post(x, p, "root-s1", { board: "svc-b", body: "invoke" }));
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    const write = x.repo.audit.write;
    let armed = true;
    x.repo.audit.write = ((tx: Tx, row: Parameters<typeof write>[1]) => {
      if (armed && keyedTx(tx) && row.action === "hosted.write") { armed = false; throw new KeyedSendMiss("forced after the decision row"); }
      return write(tx, row);
    }) as typeof write;
    const second = postId(await post(x, p, "root-s1", { board: "svc-b", body: "again" }));
    expect(armed).toBe(false);
    expect(d()).toEqual({ keyed: 1, miss: 1, skipped: 0 });
    const rows = (await accessAudits(x.repo, "authz.decision")).filter(r => r.detail.verb === "service.invoke");
    expect(rows.map(r => [r.detail.allow, r.detail.post_id])).toEqual([[true, first], [true, second]]);
    expect((await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n).toBe(2);
  });

  // The store's backstop (D4): a claim_events insert in a keyed body needs the board key its claim key names, not its
  // row's `board`; a non-queue key refuses every keyed body; claimQueuePost and claims.ackQueue check the same before
  // their first statement. Mutations: insertClaimEvent's needs taken from `c.board` (the mismatched row passes under
  // board:q2); either backstop dropped (claimQueuePost answers false for the missing post, ackQueue deletes nothing,
  // and neither throws).
  test("a keyed claim_events insert, rotation or ack needs the board key of its queue claim's key", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const event = (key: string, board: string) => (tx: Tx) => insertClaimEvent(tx, "take", `${ME}/lane`, { key, board }, x.clock);
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q2"], event("queue:q1:1", "q2"))).rejects.toThrow("without the key board:q1");
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q1"], event("ticket:ENG-142", "q1"))).rejects.toThrow("claim_events insert");
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q1"], event("queue:q1", "q1"))).rejects.toThrow("claim_events insert");
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q2"], tx => x.repo.boards.claimQueuePost(tx, "q1", 1, `${ME}/lane`, x.clock, { note: "n", push: true }))).rejects.toThrow("without the key board:q1");
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q2"], tx => x.repo.claims.ackQueue(tx, [`${ME}/lane`], "queue:q1:1", x.clock))).rejects.toThrow("without the key board:q1");
    expect(await claimEvents(db.sql)).toEqual([]);
    await x.repo.writeKeyedPost!(["root:a", "board:q1"], event("queue:q1:1", "q2"));
    expect(await claimEvents(db.sql)).toEqual([{ key: "queue:q1:1", handle: `${ME}/lane`, event: "take" }]);
  });

  // The events view's ordering backstop (docs/server-events.md §1): a binding event other than a refusal refuses every
  // keyed body, so binding_events ids commit in allocation order. A refusal isn't in that stream and passes. Mutation:
  // the guard dropped from bindings.log (the bound row is written).
  test("a keyed binding_events insert is refused unless it is a refusal", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const log = (event: "bound" | "refused") => (tx: Tx) => x.repo.bindings.log(tx, "id:0000000000001", `${ME}/fe`, event, event === "refused" ? "held" : null, x.clock);
    await expect(x.repo.writeKeyedPost!(["root:a", "board:q1"], log("bound"))).rejects.toThrow("binding_events insert");
    expect((await db.sql`SELECT count(*)::int AS n FROM binding_events`)[0].n).toBe(0);
    await x.repo.writeKeyedPost!(["root:a", "board:q1"], log("refused"));
    expect((await db.sql`SELECT event FROM binding_events`).map((r: { event: string }) => r.event)).toEqual(["refused"]);
  });

  // Statements pinned for a rotated queue post (one push lane, after a warm post: 34 statements in 31 round trips) and
  // for an allowed invocation on a service's queue board with no service lane (31 in 27), with keyed tool bodies off.
  // Keyed, the identity memo (#1618) answers the repeated identity reads: 30 in 27 and 26 in 22. A later cut changes them on
  // purpose. Mutation: no memo (the counts equal again).
  test("a rotated queue post and an invocation run keyed with the exclusive body's statement counts", async () => {
    const measure = async (opts: { keyedTools?: false }) => {
      await using db = await pgDatabase({ max: 2 });
      await using x = await leaseInstance(db.url, opts);
      const p = await leasePrincipal(x, db.sql);
      await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-l", "lane");
      await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
      await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
      await serviceBoard(db.sql, "svc-b");
      await post(x, p, "root-s1", { board: "q1", body: "warm" });
      const one = async (args: Record<string, unknown>) => {
        const at = statementTotals("tool"), d = toolDelta();
        await post(x, p, "root-s1", args);
        const now = statementTotals("tool");
        return { counts: d(), bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips };
      };
      const rotated = await one({ board: "q1", body: "job" });
      const invoked = await one({ board: "svc-b", body: "invoke" });
      expect((await claimRows(db.sql)).map((r: { holder: string }) => r.holder)).toEqual([`${ME}/lane`, `${ME}/lane`]);
      return { rotated, invoked };
    };
    const keyed = await measure({}), ref = await measure({ keyedTools: false });
    const shape = (m: { counts: unknown; bodies: number; statements: number; roundTrips: number }) => ({ bodies: m.bodies, statements: m.statements, roundTrips: m.roundTrips });
    expect(keyed.rotated.counts).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(keyed.invoked.counts).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(ref.rotated.counts).toEqual({ keyed: 0, miss: 0, skipped: 1 });
    expect({ rotated: shape(ref.rotated), invoked: shape(ref.invoked) }).toEqual({ rotated: { bodies: 1, statements: 34, roundTrips: 31 }, invoked: { bodies: 1, statements: 31, roundTrips: 27 } });
    expect({ rotated: shape(keyed.rotated), invoked: shape(keyed.invoked) }).toEqual({ rotated: { bodies: 1, statements: 30, roundTrips: 27 }, invoked: { bodies: 1, statements: 26, roundTrips: 22 } });
  });

  // The enforcement (D4): a keyed body without the board's key refuses boards.insertPost before any statement;
  // writeKeyedPost takes exactly one root and one board, and lets its afterCommit effects run where a plain keyed body
  // refuses them. Mutation: writeKeyedPost's key check dropped (the malformed key sets run).
  test("a keyed post insert without its board: key refuses; writeKeyedPost takes one root and one board, and runs its effects", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    const insert = (tx: Tx) => x.repo.boards.insertPost(tx, { board: "b1", author: `${ME}/s1`, body: "x", parentId: null, now: x.clock, expiresAt: null, authorId: null, via: null, authorUser: null, human: false });
    await expect(x.repo.writeKeyed(["root:a"], insert)).rejects.toThrow("without the key board:b1");
    await expect(x.repo.writeKeyedPost!(["root:a", "board:b2"], insert)).rejects.toThrow("without the key board:b1");
    for (const keys of [["board:b1"], ["root:a"], ["root:a", "root:b", "board:b1"], ["root:a", "board:b1", "board:b2"], ["root:a", "board:b1", "dm:x"], ["root:", "board:b1"], ["root:a", "board:"]]) {
      await expect(x.repo.writeKeyedPost!(keys, insert)).rejects.toThrow("writeKeyedPost: a keyed post names one root and one board");
    }
    let ran = 0;
    await x.repo.writeKeyedPost!(["root:a", "board:b1"], async tx => { await insert(tx); tx.afterCommit(() => { ran++; }); });
    expect(ran).toBe(1);
    expect((await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n).toBe(1);
  });

  // A normal exchange: the selection's verdict, then board_post reusing it (withPrior), keyed in its tool body. The
  // body's statements are pinned so a later cut changes them on purpose: a top-level post with one push subscriber
  // besides its author (isAuthorized stubbed), 26 statements in 23 round trips: the exclusive body's count for the same
  // post (measured with keyedTools off) less the identity reads the keyed body's memo answers (#1618).
  test("board_post in a normal exchange runs keyed, counted by method, with a pinned statement count", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    await boardTool(x, p, "root-r1", "board_subscribe", { board: "b1", mode: "push" });
    const c = ctx("root-s1");
    await post(x, p, "root-s1", { board: "b1", body: "warm" });
    const at = statementTotals("tool"), prior = gateCount("prior", "keyed", "tool"), d = toolDelta(), method = gateCount("tool", "keyed", "board_post");
    const { verdict } = await x.hosted.snapshot(p, c, false);
    await x.hosted.boardPost(p, c, { board: "b1", body: "in an exchange" }, undefined, verdict);
    const now = statementTotals("tool");
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(gateCount("tool", "keyed", "board_post") - method).toBe(1);
    expect(gateCount("prior", "keyed", "tool") - prior).toBe(1);
    expect({ bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips }).toEqual({ bodies: 1, statements: 26, roundTrips: 23 });
  });
});

describePg("keyed board_post rows (Postgres)", () => {
  // One script on two databases, keyed tool bodies on and off: keyed posts (plain, a replay, a resend, a reply, a
  // mention, a queue board's post and its lane's ack, an allowed invocation, #1594), skips (an `@id:` mention, files, a
  // missing board, a service's board whose deny the exclusive body records once, a human address) and misses (an archived board's refusal; a disabled user, whose
  // session the exclusive body terminates). Every row matches, post ids included (no keyed attempt allocated one).
  // Mutations: runTool's miss path skipping the exclusive body (the refusals and rows differ); the keyed attempt's
  // refusal rows flushed as well as the exclusive body's; a keyed ack skipping its release event (claim_events differ).
  test("keyed posts and miss-then-exclusive write the same rows as the exclusive bodies alone", async () => {
    const script = async (x: LeaseInstance, sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const p = await leasePrincipal(x, sql);
      for (const [s, n] of [["root-s1", "s1"], ["root-s2", "s2"], ["root-r1", "r1"], ["root-h", "hum"]]) await bound(x, p, s!, n!);
      await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
      await boardTool(x, p, "root-s1", "board_create", { name: "b2", purpose: "two" });
      await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
      await boardTool(x, p, "root-r1", "board_subscribe", { board: "b1", mode: "push" });
      await boardTool(x, p, "root-r1", "board_subscribe", { board: "q1", mode: "push" });
      await boardTool(x, p, "root-s1", "board_archive", { board: "b2" });
      await sql`INSERT INTO boards (name, purpose, scope, created_by, created_at) VALUES ('svc-b', 'service', 'service:svc', ${`${ME}/s1`}, 0)`;
      await serviceBoard(sql, "svc-ok", "svc-ok");
      await sql`UPDATE aliases SET human = true WHERE name = 'hum'`;
      const d = toolDelta();
      const outcome = (q: Promise<unknown>) => q.then(r => JSON.stringify(r), (e: { code?: string; message?: string }) => `refused ${e.code}: ${e.message}`)
        .then(t => labelled(t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/-?\d+[smhd] ago/g, "<ago>")));
      const out: string[] = [];
      const step = async (q: Promise<unknown>) => { out.push(await outcome(q)); x.advance(10); };
      await step(post(x, p, "root-s1", { board: "b1", body: "one" }));
      await step(post(x, p, "root-s1", { board: "b1", body: "one" }));
      await step(post(x, p, "root-s1", { board: "b1", body: "one", resend: true }));
      const parent = Number((await sql`SELECT min(id) AS id FROM posts`)[0].id);
      await step(post(x, p, "root-s2", { board: "b1", body: "a reply", parent_id: parent }));
      await step(post(x, p, "root-s2", { board: "b1", body: "look @r1" }));
      await step(post(x, p, "root-s1", { board: "q1", body: "job" }));
      const job = Number((await sql`SELECT id FROM posts WHERE board = 'q1'`)[0].id);
      await step(post(x, p, "root-r1", { board: "q1", body: "done", parent_id: job }));
      await step(post(x, p, "root-s1", { board: "svc-ok", body: "invoke allowed" }));
      await step(post(x, p, "root-s1", { board: "b1", body: `hi @${idOf("root-r1")}` }));
      await step(post(x, p, "root-s1", { board: "b1", body: "with files", attachment_ids: [999] }));
      await step(post(x, p, "root-s1", { board: "nowhere", body: "missing" }));
      await step(post(x, p, "root-s1", { board: "svc-b", body: "invoke" }));
      await step(post(x, p, "root-h", { board: "b1", body: "as a human" }));
      await step(post(x, p, "root-s1", { board: "b2", body: "archived" }));
      // Last: the user's row marked disabled after the call's gate, before its tool body (dm_send's rows test's step).
      await step(hostedPause("hosted:tool:in-gate", () => post(x, p, "root-s1", { board: "b1", body: "disabled" }),
        async () => { await sql`UPDATE users SET disabled_at = ${x.clock} WHERE id = ${p.authed.user_id}`; }));
      await atSite("other", () => x.repo.write(() => {}));
      return { counts: d(), out };
    };
    const dump = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"]) => {
      const out: Record<string, string[]> = {};
      for (const [table, drop] of [["posts", []], ["outbox", []], ["subscriptions", []], ["claims", []], ["claim_events", ["id"]], ["write_receipts", ["at"]], ["access_log", ["id"]], ["hosted_sessions", []], ["boards", []], ["alias_holds", ["bound_at"]]] as const) {
        const rows: Array<Record<string, unknown>> = await sql.unsafe(`SELECT * FROM ${table}`);
        out[table] = rows.map(r => labelled(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !(drop as readonly string[]).includes(k)).sort(([a], [b]) => a < b ? -1 : 1)), (_k, v) => typeof v === "bigint" ? String(v) : v)
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/-?\d+[smhd] ago/g, "<ago>"))).sort();
      }
      return out;
    };
    await using fastDb = await pgDatabase({ max: 2 });
    await using refDb = await pgDatabase({ max: 2 });
    let fastRows: Record<string, string[]>, refRows: Record<string, string[]>, fast: Awaited<ReturnType<typeof script>>, ref: Awaited<ReturnType<typeof script>>;
    { await using x = await leaseInstance(fastDb.url, { side: "fast" }); fast = await script(x, fastDb.sql); fastRows = await dump(fastDb.sql); }
    { await using x = await leaseInstance(refDb.url, { side: "ref", keyedTools: false }); ref = await script(x, refDb.sql); refRows = await dump(refDb.sql); }
    expect(fast.out).toEqual(ref.out);
    expect(fast.counts).toEqual({ keyed: 8, miss: 2, skipped: 5 });
    expect(ref.counts).toEqual({ keyed: 0, miss: 0, skipped: 15 });
    expect(fast.out.at(-1)).toMatch(/^refused/);
    expect(fast.out.at(-2)).toMatch(/^refused/);
    expect(fastRows).toEqual(refRows);
    expect(fastRows.access_log!.filter(r => r.includes('"authz.decision"'))).toHaveLength(2);
    expect(fastRows.access_log!.filter(r => r.includes('"request.replayed"'))).toHaveLength(1);
    expect(fastRows.claim_events).toHaveLength(2);
    expect(fastRows.claims).toEqual([]);
  });
});

// #1595 (docs/future/postgres-server.md D4): a receipt of a queue board's push runs keyed on `root:<root>` plus
// `board:<name>` for each queue board among its pushes, planned before the body from the lease's issued items and a
// board-kind cache; the probe misses on a queue board the plan left out. Every wait has a deadline.
const takeCredit = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], board: string, job: number) =>
  (await sql`SELECT session_id FROM claim_events WHERE key = ${`queue:${board}:${job}`} AND event = 'take'`).map((r: { session_id: string | null }) => r.session_id);
const deliveredTo = async (sql: Awaited<ReturnType<typeof pgDatabase>>["sql"], handle: string, post: number) =>
  (await sql`SELECT delivered_at FROM outbox WHERE handle = ${handle} AND post_id = ${post}`).map((r: { delivered_at: unknown }) => r.delivered_at !== null);
// Pool reads of a board outside any write body (the receipt plan's kind read on a board's first sighting among them); `gateFirst`, while set, holds the next such read until it opens.
function countBoardReads(x: LeaseInstance) {
  const reads = { n: 0, gateFirst: undefined as Gate | undefined, reached: false };
  const get = x.repo.boards.get;
  x.repo.boards.get = (async (r: Parameters<typeof get>[0], name: string) => {
    if (r === x.repo.read && currentSite() === undefined) {
      reads.n++;
      const g = reads.gateFirst;
      if (g) { reads.gateFirst = undefined; reads.reached = true; await g.wait; }
    }
    return get(r, name);
  }) as typeof get;
  return reads;
}
const within = <T>(q: Promise<T>, ms: number, what: string) => Promise.race([q, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`deadline: ${what}`)), ms))]);

describePg("keyed queue receipt (#1595) (Postgres)", () => {
  // The lane's receipt of its rotated push, and the invoker's receipt of the lane's reply (a thread push on the same
  // queue board: reason thread, no take of the invoker's to credit), each run keyed. Mutations: the probe's queue-board
  // miss left in (miss 1); the plan omitted, keys root only (the probe misses: miss 1); the plan and the probe check both
  // dropped (the store refuses the credit: the receipt rejects); the plan keeping only `subscription` pushes or the
  // claim holder's (the invoker's receipt misses).
  test("a lane's receipt of a queue push and the invoker's receipt of its reply run keyed", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    const s1 = await leased(x, p, "root-s1", "s1"), l = await leased(x, p, "root-l", "lane");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
    const job = postId(await post(x, p, "root-s1", { board: "q1", body: "job" }));
    expect((await x.delivery.pending(p, l.c, l.lease.capability)).map(i => i.id)).toEqual([`push:${job}`]);
    const d = renewDelta("receipt");
    await x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job}`]);
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(await deliveredTo(db.sql, `${ME}/lane`, job)).toEqual([true]);
    expect(await takeCredit(db.sql, "q1", job)).toEqual([l.id]);
    const reply = postId(await post(x, p, "root-l", { board: "q1", body: "done", parent_id: job }));
    expect((await x.delivery.pending(p, s1.c, s1.lease.capability)).map(i => i.id)).toEqual([`push:${reply}`]);
    await x.delivery.receipt(p, s1.c, s1.lease.capability, [`push:${reply}`]);
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
    expect(await deliveredTo(db.sql, `${ME}/s1`, reply)).toEqual([true]);
  });

  // A pending that issues the receipt's id after the plan (testPause `delivery:receipt:planned`) puts an unplanned queue
  // board in the body's records: the probe misses and the exclusive body acknowledges it. Mutations: the probe check
  // judging boards re-derived from the records instead of the planned set (keyed without the key: the store refuses,
  // the receipt rejects); the probe check dropped (the same).
  test("a queue push issued after the receipt's plan misses, and the exclusive body acknowledges it", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    const l = await leased(x, p, "root-l", "lane");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
    const job = postId(await post(x, p, "root-s1", { board: "q1", body: "job" }));
    const d = renewDelta("receipt");
    await hostedPause("delivery:receipt:planned", () => x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job}`]), async () => {
      expect((await x.delivery.pending(p, l.c, l.lease.capability)).map(i => i.id)).toEqual([`push:${job}`]);
    });
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect(await deliveredTo(db.sql, `${ME}/lane`, job)).toEqual([true]);
    expect(await takeCredit(db.sql, "q1", job)).toEqual([l.id]);
  });

  // A receipt planned q1 for an id another receipt of the root acknowledged before its body: held but unused, it runs
  // keyed and writes nothing for the id. The first receipt is stopped in its plan's pool read of q1. Mutation: the
  // probe treating a planned board missing from the records as a miss (miss 1).
  test("a receipt over-keyed by an id acknowledged since its plan runs keyed", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    const l = await leased(x, p, "root-l", "lane");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
    const job = postId(await post(x, p, "root-s1", { board: "q1", body: "job" }));
    await x.delivery.pending(p, l.c, l.lease.capability);
    const reads = countBoardReads(x);
    const first = gate();
    reads.gateFirst = first;
    const d = renewDelta("receipt");
    const planned = x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job}`]);
    try {
      await until(() => reads.reached, 10_000, "the first receipt in its plan's read of q1");
      await x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job}`]);
    } finally { first.open(); }
    await planned;
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
    expect(await deliveredTo(db.sql, `${ME}/lane`, job)).toEqual([true]);
  });

  // The receipt waits for a keyed post held on its queue board, and runs beside one held on another board. Mutation: the
  // key spelled other than `board:<name>` in the plan and the refusal alike (e.g. `queue:<name>`: the receipt enters
  // beside the q1 post).
  test("a keyed queue receipt waits for a post on its board and runs beside one on another", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    const l = await leased(x, p, "root-l", "lane");
    await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-s1", "board_create", { name: "q2", purpose: "queue", kind: "queue" });
    await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
    const job1 = postId(await post(x, p, "root-s1", { board: "q1", body: "one" })), job2 = postId(await post(x, p, "root-s1", { board: "q1", body: "two" }));
    await x.delivery.pending(p, l.c, l.lease.capability);
    const posts = holdPosts(x);
    const d = renewDelta("receipt");
    x.state.defer = gate();
    const pending: Promise<unknown>[] = [];
    try {
      posts.hold = gate();
      pending.push(post(x, p, "root-s1", { board: "q2", body: "elsewhere" }));
      await until(() => posts.held === 1, 10_000, "a post on q2 held");
      await within(x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job1}`]), 10_000, "the q1 receipt beside the held q2 post");
      posts.hold.open();
      await Promise.all(pending);
      posts.hold = gate();
      pending.push(post(x, p, "root-s1", { board: "q1", body: "busy" }));
      await until(() => posts.held === 1, 10_000, "a post on q1 held");
      const r = x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job2}`]);
      pending.push(r);
      await until(() => x.q.waitingAt("receipt") === 1, 10_000, "the receipt queued on board:q1");
      expect(await deliveredTo(db.sql, `${ME}/lane`, job2)).toEqual([false]);
      posts.hold.open();
      await Promise.all(pending);
    } finally { posts.hold?.open(); x.state.defer?.open(); await Promise.allSettled(pending); }
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
    expect(await deliveredTo(db.sql, `${ME}/lane`, job2)).toEqual([true]);
  });

  // One receipt of a DM and pushes on a broadcast board and two queue boards holds both queue boards' keys: it waits for
  // a post held on q2 and credits both takes. Mutations: the plan keying only the first queue board (miss 1); the keys
  // given to the probe but not to writeKeyedEffects (the store refuses: the receipt rejects).
  test("a receipt of pushes on two queue boards holds both boards' keys", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    const l = await leased(x, p, "root-l", "lane");
    for (const [name, kind] of [["q1", "queue"], ["q2", "queue"], ["b1", "broadcast"]] as const) {
      await boardTool(x, p, "root-s1", "board_create", { name, purpose: "p", kind });
      await boardTool(x, p, "root-l", "board_subscribe", { board: name, mode: "push" });
    }
    const j1 = postId(await post(x, p, "root-s1", { board: "q1", body: "one" })), j2 = postId(await post(x, p, "root-s1", { board: "q2", body: "two" }));
    const news = postId(await post(x, p, "root-s1", { board: "b1", body: "news" }));
    await dm(x, p, "root-s1", `${ME}/lane`, "hello");
    const items = await x.delivery.pending(p, l.c, l.lease.capability);
    expect(items.map(i => i.id.split(":")[0]).sort()).toEqual(["direct", "push", "push", "push"]);
    const posts = holdPosts(x);
    const d = renewDelta("receipt");
    x.state.defer = gate();
    const pending: Promise<unknown>[] = [];
    try {
      posts.hold = gate();
      pending.push(post(x, p, "root-s1", { board: "q2", body: "busy" }));
      await until(() => posts.held === 1, 10_000, "a post on q2 held");
      pending.push(x.delivery.receipt(p, l.c, l.lease.capability, items.map(i => i.id)));
      await until(() => x.q.waitingAt("receipt") === 1, 10_000, "the receipt queued on board:q2");
      posts.hold.open();
      await Promise.all(pending);
    } finally { posts.hold?.open(); x.state.defer?.open(); await Promise.allSettled(pending); }
    expect(d()).toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect([await takeCredit(db.sql, "q1", j1), await takeCredit(db.sql, "q2", j2)]).toEqual([[l.id], [l.id]]);
    for (const job of [j1, j2, news]) expect(await deliveredTo(db.sql, `${ME}/lane`, job)).toEqual([true]);
  });

  // Two lanes' receipts of pushes on q1 and q2, in crossed orders, both queued behind posts held on q1 and q2: each holds
  // both boards' keys, so the scheduler runs them one after the other and the crossed order never meets a lock; this
  // checks that each receipt holds both keys (one dropped, its probe misses) and that both commit once the posts go.
  test("crossed receipts of two queue boards each hold both board keys and commit after the posts", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-s2", "s2");
    const la = await leased(x, p, "root-a", "la"), lb = await leased(x, p, "root-b", "lb");
    for (const name of ["q1", "q2"]) {
      await boardTool(x, p, "root-s1", "board_create", { name, purpose: "p", kind: "queue" });
      for (const s of ["root-a", "root-b"]) await boardTool(x, p, s, "board_subscribe", { board: name, mode: "push" });
    }
    for (const name of ["q1", "q2"]) for (const body of ["one", "two"]) await post(x, p, "root-s1", { board: name, body });
    const ia = await x.delivery.pending(p, la.c, la.lease.capability), ib = await x.delivery.pending(p, lb.c, lb.lease.capability);
    const byBoard = (items: typeof ia) => items.map(i => ({ id: i.id, board: (i.event as { item: { post: { board: string } } }).item.post.board }));
    expect([byBoard(ia).map(i => i.board).sort(), byBoard(ib).map(i => i.board).sort()]).toEqual([["q1", "q2"], ["q1", "q2"]]);
    const order = (items: typeof ia, first: string) => byBoard(items).sort((a, b) => (a.board === first ? -1 : 0) - (b.board === first ? -1 : 0)).map(i => i.id);
    const posts = holdPosts(x);
    const d = renewDelta("receipt");
    x.state.defer = gate();
    const pending: Promise<unknown>[] = [];
    try {
      posts.hold = gate();
      pending.push(post(x, p, "root-s1", { board: "q1", body: "busy 1" }), post(x, p, "root-s2", { board: "q2", body: "busy 2" }));
      await until(() => posts.held === 2, 10_000, "posts held on q1 and q2");
      const receipts = [x.delivery.receipt(p, la.c, la.lease.capability, order(ia, "q1")), x.delivery.receipt(p, lb.c, lb.lease.capability, order(ib, "q2"))];
      pending.push(...receipts);
      await until(() => x.q.waitingAt("receipt") === 2, 10_000, "both receipts queued");
      posts.hold.open();
      await within(Promise.all(pending), 15_000, "the crossed receipts committed");
    } finally { posts.hold?.open(); x.state.defer?.open(); await Promise.allSettled(pending); }
    expect(d()).toEqual({ keyed: 2, miss: 0, skipped: 0 });
  });

  // writeKeyedEffects takes one root and any distinct board keys, at most 101, and no board key beside a notice; a
  // malformed set rejects before the body runs. Mutation: the key-shape check dropped (the body runs).
  test("writeKeyedEffects takes exactly one root and distinct board keys", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    let ran = 0;
    const body = async () => { ran++; };
    const many = ["root:a", ...Array.from({ length: 101 }, (_, i) => `board:q${i}`)];
    for (const [keys, notices] of [[["board:q1"], []], [["root:a", "dm:x"], []], [["root:a", "root:b"], []], [many, []], [["root:a", "board:q1", "board:q1"], []], [["root:a", "board:q1"], ["hosted.update"]], [["root:a", "board:"], []]] as Array<[string[], string[]]>) {
      await expect(x.repo.writeKeyedEffects!(keys, notices, body)).rejects.toThrow("writeKeyedEffects: a keyed body names one root");
    }
    expect(ran).toBe(0);
    await x.repo.writeKeyedEffects!(["root:a", "board:q1", "board:q2"], [], body);
    await x.repo.writeKeyedEffects!(many.slice(0, 101), [], body);
    expect(ran).toBe(2);
  });

  // A keyed receipt of one queue push sends the exclusive body's statements less the two its identity memo answers
  // (#1618): 14 in 14 round trips against 16 (the probe's reads are the exclusive body's, and a held board needs no kind
  // read), pinned; a second receipt on the same board reads no
  // board from the pool (the kind cache). Mutations: the kind cache dropped (a pool read per
  // receipt); a statement added per ref in the probe (the count moves).
  test("a keyed queue receipt's statements are pinned, and a board's kind is read from the pool once", async () => {
    const measure = async (opts: { keyed?: false }) => {
      await using db = await pgDatabase({ max: 2 });
      await using x = await leaseInstance(db.url, opts);
      const p = await leasePrincipal(x, db.sql);
      await bound(x, p, "root-s1", "s1");
      const l = await leased(x, p, "root-l", "lane");
      await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
      await boardTool(x, p, "root-l", "board_subscribe", { board: "q1", mode: "push" });
      const reads = countBoardReads(x);
      let n = 0;
      const one = async () => {
        const job = postId(await post(x, p, "root-s1", { board: "q1", body: `job ${++n}` }));
        expect((await x.delivery.pending(p, l.c, l.lease.capability)).map(i => i.id)).toEqual([`push:${job}`]);
        const at = statementTotals("receipt"), before = reads.n, d = renewDelta("receipt");
        await x.delivery.receipt(p, l.c, l.lease.capability, [`push:${job}`]);
        const now = statementTotals("receipt");
        return { counts: d(), bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips, poolReads: reads.n - before };
      };
      return { first: await one(), second: await one() };
    };
    const keyed = await measure({}), ref = await measure({ keyed: false });
    expect([keyed.first.counts, keyed.second.counts]).toEqual([{ keyed: 1, miss: 0, skipped: 0 }, { keyed: 1, miss: 0, skipped: 0 }]);
    expect([keyed.first.poolReads, keyed.second.poolReads, ref.first.poolReads, ref.second.poolReads]).toEqual([1, 0, 0, 0]);
    const shape = (m: { bodies: number; statements: number; roundTrips: number }) => ({ bodies: m.bodies, statements: m.statements, roundTrips: m.roundTrips });
    expect({ keyed: shape(keyed.second), ref: shape(ref.second) }).toEqual({ keyed: { bodies: 1, statements: 14, roundTrips: 14 }, ref: { bodies: 1, statements: 16, roundTrips: 16 } });
  });
});

// A keyed tool body's user read awaits (application.ts sendKeyed, postKeyed): a close landing meanwhile changes the
// session outside the write queue, so each checks stillOpen again after it (#1573, the #1537 PR 6 audit's L4). The
// session is closed at the read's testPause point, which the keyed body reaches first (its user read on a keyed Tx at
// the tool site); the recheck makes it a miss with nothing written, and the exclusive body refuses the closed session.
// Mutation: either function's second stillOpen dropped (the keyed body commits the message or post for the closed
// session, counted keyed).
describePg("keyed tool bodies' session recheck (Postgres)", () => {
  for (const tool of ["dm_send", "board_post"] as const) test(`a session closed during a keyed ${tool}'s user read misses, and the exclusive body refuses it with nothing written`, async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1"); await bound(x, p, "root-r1", "r1");
    if (tool === "board_post") await boardTool(x, p, "root-r1", "board_create", { name: "b1", purpose: "one" });
    // The keyed body's session (the call's own, from its gate), and whether its user read ran on a keyed Tx.
    let session: Parameters<LeaseInstance["application"]["close"]>[0] | undefined;
    let keyedRead = false;
    const sendKeyed = x.application.sendKeyed, postKeyed = x.application.postKeyed;
    x.application.sendKeyed = (tx, s, ...rest) => { session = s; return sendKeyed(tx, s, ...rest); };
    x.application.postKeyed = (tx, s, ...rest) => { session = s; return postKeyed(tx, s, ...rest); };
    const isDisabled = x.repo.users.isDisabled;
    x.repo.users.isDisabled = async (r, id) => { if (keyedTx(r) && currentSite() === "tool") keyedRead = true; return isDisabled(r, id); };
    const rowsBefore = { messages: (await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n, posts: (await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n };
    const d = toolDelta();
    const call = () => tool === "dm_send" ? dm(x, p, "root-s1", `${ME}/r1`, "while closing") : post(x, p, "root-s1", { board: "b1", body: "while closing" });
    const out = await hostedPause("valid:user:read", call, async () => {
      expect([keyedRead, session?.active]).toEqual([true, true]);
      x.application.close(session!);
    }).then(r => `sent ${JSON.stringify(r)}`, (e: { code?: string; message?: string }) => `refused ${e.code}: ${e.message}`);
    expect(out).toBe("refused unauthenticated: session is closed");
    expect(d()).toEqual({ keyed: 0, miss: 1, skipped: 0 });
    expect({ messages: (await db.sql`SELECT count(*)::int AS n FROM messages`)[0].n, posts: (await db.sql`SELECT count(*)::int AS n FROM posts`)[0].n }).toEqual(rowsBefore);
  });
});

describePg("timer bodies (Postgres)", () => {
  // The heartbeat is keyed on its one row (#1537 PR 6): it commits while a keyed post is held. Mutation: the heartbeat
  // back to an exclusive write (it waits for the held post, and the stamp never lands while it's held).
  test("a heartbeat commits beside a held keyed post", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    await boardTool(x, p, "root-s1", "board_create", { name: "b1", purpose: "one" });
    const posts = holdPosts(x);
    posts.hold = gate(); x.state.defer = gate();
    const held = post(x, p, "root-s1", { board: "b1", body: "one" });
    try {
      await until(() => posts.held === 1, 10_000, "the post held");
      x.advance(5_000);
      const stamp = x.clock;
      await until(async () => Number((await db.sql`SELECT value FROM server_state WHERE key = 'alive_at'`)[0]?.value ?? 0) >= stamp, 10_000, "a heartbeat stamped while the post is held");
      expect(posts.held).toBe(1);
    } finally { posts.hold.open(); x.state.defer?.open(); }
    await held;
  });

  // Heartbeat stamps share one key (hosted.ts HEARTBEAT_KEY), so a later stamp waits for an earlier one and they commit
  // in the order the timer queued them: alive_at ends at the later stamp (#1573, the #1537 PR 6 audit's L2). The first
  // stamp is held in its body; the timer, its clock moved past a heartbeat again, queues the second. Mutation: a key per
  // stamp (`server:alive_at:${t}`: the second stamp enters beside the held first, never waiting).
  test("heartbeat stamps share their key: a later stamp waits for a held one, and alive_at ends at the later", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using x = await leaseInstance(db.url);
    const beats = { hold: gate() as Gate | undefined, held: 0, entered: [] as number[] };
    const heartbeat = x.repo.hosted.heartbeat;
    x.repo.hosted.heartbeat = async (tx, t) => {
      beats.entered.push(t);
      if (beats.hold) { beats.held++; try { await beats.hold.wait; } finally { beats.held--; } }
      return heartbeat(tx, t);
    };
    let first = 0, second = 0;
    try {
      x.advance(5_000); first = x.clock;
      await until(() => beats.held === 1, 10_000, "the first stamp held in its body");
      x.advance(5_000); second = x.clock;
      await until(() => x.q.waitingAt("heartbeat") === 1, 10_000, "the second stamp queued behind the held first");
      expect([beats.entered, beats.held]).toEqual([[first], 1]);
    } finally { beats.hold!.open(); beats.hold = undefined; }
    const aliveAt = async () => Number((await db.sql`SELECT value FROM server_state WHERE key = 'alive_at'`)[0]?.value ?? 0);
    await until(async () => beats.entered.length === 2 && x.q.waitingAt("heartbeat") === 0 && await aliveAt() === second, 10_000, "both stamps committed, the later last");
    expect(beats.entered).toEqual([first, second]);
  });

  // A full pass the timer's pre-check skips counts as a sweep run now (hosted.ts timerSweep sets `sweptAt`), so a capacity
  // refusal in the same tick runs no nested sweep (`full`: at most one per tick) (#1573, the #1537 PR 6 audit's L3). The
  // clock is moved past startup's sweep first, and stays put until the full pass's pool check has run; the refusal
  // after it then sweeps nothing. A refusal a tick later by the clock sweeps (the nested sweep's disabled read, on its
  // Tx), so the check can see one. Mutation: timerSweep without `if (full) sweptAt = now()` (the first refusal sweeps).
  test("a full pass the pre-check skips stamps the sweep: a capacity refusal in the same tick runs no nested sweep", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    x.advance(1_000);
    // poolChecks: a full pass's pool check; ticks: every tick's (its expired read, called in the same task that stamps a
    // full pass's sweptAt).
    let poolChecks = 0, ticks = 0;
    const nested: Array<string | undefined> = [];
    const disabled = x.repo.hosted.disabled, expired = x.repo.hosted.expired;
    x.repo.hosted.disabled = r => { if (isTx(r)) nested.push(currentSite()); else poolChecks++; return disabled(r); };
    x.repo.hosted.expired = (r, t) => { if (!isTx(r)) ticks++; return expired(r, t); };
    await until(() => poolChecks >= 1, 15_000, "a full pass's pool check (every IDLE_EVERY ticks)");
    expect(nested).toEqual([]);
    x.repo.hosted.counts = async () => ({ total: Number.MAX_SAFE_INTEGER, context: Number.MAX_SAFE_INTEGER });
    // A new session's minting bind, admitted under the caps (#1690 §2).
    const refused = (name: string) => mint(x.hosted, p, name).then(() => "ok", (e: { message?: string }) => e.message);
    const CAPACITY = "hosted session capacity reached; end unused sessions first";
    expect(await refused("root-new-1")).toBe(CAPACITY);
    expect(nested).toEqual([]);
    // The control: a tick later by the clock, the refusal sweeps once. A timer tick during the call could be a full pass
    // that stamps the sweep at the new clock, so a run that saw a tick is retried.
    let swept = false;
    for (let i = 0; i < 20 && !swept; i++) {
      const at = ticks, before = nested.length;
      x.advance(1_000);
      expect(await refused(`root-new-c${i}`)).toBe(CAPACITY);
      if (ticks !== at) continue;
      expect(nested.length - before).toBe(1);
      swept = true;
    }
    expect(swept).toBe(true);
  });

  // The timer's sweep reads the pool first and queues no exclusive body while nothing is due. Mutation: timerSweep
  // queueing the body without the check (a sweep body per tick).
  test("the timer queues no sweep body while nothing is due", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-s1", "s1");
    let reads = 0;
    const expired = x.repo.hosted.expired;
    x.repo.hosted.expired = (r, t) => { if (!isTx(r)) reads++; return expired(r, t); };
    x.state.exclusive = [];
    await until(() => reads >= 4, 10_000, "four timer ticks' pool checks");
    expect(x.state.exclusive.filter(b => b.site === "sweep")).toEqual([]);
  });

  // Each thing a sweep ends brings the timer's body back: a lapsed lease (every tick), an idle unbound root and a
  // disabled user's root (the full pass, every IDLE_EVERY ticks). Mutations: sweepDue without its expired, idle or
  // disabled read (that case is never swept).
  for (const due of ["expired", "idle", "disabled"] as const) test(`the timer sweeps when the pool finds a row due: ${due}`, async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    let id: string;
    if (due === "expired") {
      id = (await leased(x, p, "root-a", "fe")).id;
      x.advance(x.hosted.leaseTtl + 1_000);
    } else if (due === "idle") {
      id = (await unboundRoot(x, p, "root-b")).id;
      x.advance(24 * 3600_000);
    } else {
      const other = await seed(x.repo, tx => x.repo.users.upsertByEmail(tx, "other@example.com", null));
      await db.sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES ('G2', ${other.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb)`;
      const q: OAuthPrincipal = { ...p, authed: { ...p.authed, user_id: other.id, user_email: other.email }, grantId: "G2" };
      id = (await open(x, q, "root-o")).id;
      await db.sql`UPDATE users SET disabled_at = ${x.clock} WHERE id = ${other.id}`;
    }
    x.state.exclusive = [];
    await until(async () => (await x.repo.hosted.get(x.repo.read, id)) === undefined, 15_000, `the ${due} root ended by the timer's sweep`);
    expect(x.state.exclusive.filter(b => b.site === "sweep").length).toBeGreaterThanOrEqual(1);
  });
});

describePg("the backstop reconcile (Postgres)", () => {
  // #1572: the full pass reads every watched row in one statement on its Tx, so its body's statements don't grow with
  // the watched sessions. Pinned at 6: BEGIN; the watched rows (getMany); holdsByOwner; store.all; the auth-mark read;
  // COMMIT. The roots are unbound (no holds), so no build runs. Mutation: readAll back to one store.get per ID (2
  // watched: 7; 6 watched: 11).
  test("a full reconcile body's statements don't grow with the watched sessions (#1572)", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    const watched = new Set<string>();
    const unwatch = x.hosted.watchRows({ ids: () => watched, apply() {} });
    const measured = async () => {
      const at = statementTotals("reconcile");
      await x.hosted.reconcile();
      const now = statementTotals("reconcile");
      return { bodies: now.bodies - at.bodies, statements: now.statements - at.statements, roundTrips: now.roundTrips - at.roundTrips };
    };
    try {
      for (const s of ["r-1", "r-2"]) watched.add((await unboundRoot(x, p, s)).id);
      await x.hosted.reconcile();
      const two = await measured();
      for (const s of ["r-3", "r-4", "r-5", "r-6"]) watched.add((await unboundRoot(x, p, s)).id);
      await x.hosted.reconcile();
      expect(await measured()).toEqual(two);
      expect(two).toEqual({ bodies: 1, statements: 6, roundTrips: 6 });
    } finally { unwatch(); }
  });

  // #1572: each watcher gets its own IDs' rows, as the per-ID reads gave them: a live row, undefined for an ended
  // session and for an ID that never had a row, an ID two watchers share in both, and nothing for a watcher with none.
  // Mutations: the fan-out handing every watcher every row read (a watcher sees IDs it doesn't watch); found.get
  // dropped for a lookup that skips missing IDs (the ended and never-seen IDs vanish from the map).
  test("a full reconcile hands each watcher its own rows: live, ended, missing, shared (#1572)", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await gateInstance(db.url, { oauth: true });
    const { p } = await issued(x);
    for (const s of ["w-a", "w-b", "w-c"]) await unboundRoot(x, p, s);
    const [a, b, c] = ["w-a", "w-b", "w-c"].map(s => idOf(s)) as [string, string, string];
    await x.hosted.release(b, "closed");
    const seen = new Map<string, Map<string, string | undefined>[]>();
    const watcher = (name: string, ids: string[]) => x.hosted.watchRows({
      ids: () => ids,
      apply(rows) { seen.set(name, [...seen.get(name) ?? [], new Map([...rows].map(([id, row]) => [id, row?.session_id]))]); },
    });
    const off = [watcher("one", [a, b, "never-a-session"]), watcher("two", [b, c, a]), watcher("none", [])];
    try {
      await x.hosted.reconcile();
      expect(Object.fromEntries(seen)).toEqual({
        one: [new Map([[a, a], [b, undefined], ["never-a-session", undefined]])],
        two: [new Map([[b, undefined], [c, c], [a, a]])],
        none: [new Map()],
      });
    } finally { for (const f of off) f(); }
  });
});

// #1604 (D4): the read tools' bodies keyed on their root in a read-only probe (hosted.ts KEYED_READS). Each runs beside
// a keyed dm_send held after its insert on another root, so none takes the exclusive body (which would queue behind
// the held send and time out). Mutation: KEYED_READS emptied (each read queues exclusive, the wait fails).
describePg("keyed read tools (Postgres)", () => {
  const readCalls: Array<[string, Record<string, unknown>]> = [
    ["peer_list", {}], ["board_list", {}], ["claim_list", {}], ["dm_history", {}],
  ];
  const callOf = (x: LeaseInstance, p: OAuthPrincipal, source: string, name: string, args: Record<string, unknown>) =>
    x.hosted.run(p, ctx(source), name, (session, tx) =>
      name === "dm_history" ? x.application.history(tx, session, args)
        : name === "dm_inbox" ? x.application.inbox(tx, session, undefined)
          : x.application.call(tx, session, name, args));

  test("each read tool runs keyed beside a held keyed send on another root", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-r1", "r1"], ["root-rd", "rd"]]) await bound(x, p, s!, n!);
    await dm(x, p, "root-s1", `${ME}/rd`, "before");
    const sends = holdSends(x);
    sends.hold = gate(); x.state.defer = gate();
    const held = dm(x, p, "root-s1", `${ME}/r1`, "held");
    try {
      await until(() => sends.held === 1, 10_000, "s1's send held after its insert");
      const before = x.state.exclusive.length;
      for (const [name, args] of readCalls) {
        const at = gateCount("tool", "keyed", name as GateMethod);
        const r = await Promise.race([callOf(x, p, "root-rd", name, args), Bun.sleep(8_000).then(() => { throw new Error(`${name} did not finish beside the held send`); })]);
        expect(r).toBeDefined();
        expect(gateCount("tool", "keyed", name as GateMethod) - at).toBe(1);
      }
      expect(x.state.exclusive.slice(before).filter(b => b.site === "tool")).toEqual([]);
    } finally { sends.hold.open(); x.state.defer.open(); }
    await held;
    // Each keyed read returns what the exclusive body returns.
    const keyedResults = [];
    for (const [name, args] of readCalls) keyedResults.push(await callOf(x, p, "root-rd", name, args));
    await using y = await leaseInstance(db.url, { keyedTools: false, side: "b" });
    const exclusiveResults = [];
    for (const [name, args] of readCalls) exclusiveResults.push(await callOf(y, p, "root-rd", name, args));
    expect(exclusiveResults).toEqual(keyedResults);
  });

  // A refusal in the probe is a miss: the exclusive body refuses the same way. A write tool counts `skipped` by name.
  test("a refused read misses into the exclusive body; a write tool counts as skipped under its name", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-rd", "rd");
    const miss = gateCount("tool", "miss", "peer_list"), keyed = gateCount("tool", "keyed", "peer_list");
    const refused = await callOf(x, p, "root-rd", "peer_list", { match: { bogus: 1 } }).then(() => undefined, (e: Error) => e.message);
    expect(refused).toBeDefined();
    expect({ miss: gateCount("tool", "miss", "peer_list") - miss, keyed: gateCount("tool", "keyed", "peer_list") - keyed }).toEqual({ miss: 1, keyed: 0 });
    // The exclusive path (keyed tools off) refuses with the same text.
    await using y = await leaseInstance(db.url, { keyedTools: false, side: "b" });
    expect(await callOf(y, p, "root-rd", "peer_list", { match: { bogus: 1 } }).then(() => undefined, (e: Error) => e.message)).toBe(refused);
    const status = gateCount("tool", "skipped", "peer_status");
    await callOf(x, p, "root-rd", "peer_status", { text: "busy" });
    expect(gateCount("tool", "skipped", "peer_status") - status).toBe(1);
  });

  // The resource catalog (mcp-resources.ts resources/list) runs as a keyed board_list: its session checks and catalog
  // read on the body's Tx write nothing. Mutation: a write in resources.list (or KEYED_READS emptied) counts a miss.
  test("the resource catalog's board_list runs keyed", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-rd", "rd");
    await callOf(x, p, "root-rd", "board_create", { name: "b1", purpose: "catalog" });
    const resources = createResources(x.application, { isCurrent: () => true, isAuthorized: () => true });
    const at = { keyed: gateCount("tool", "keyed", "board_list"), miss: gateCount("tool", "miss", "board_list") };
    const page = await x.hosted.run(p, ctx("root-rd"), "board_list", (session, tx) => resources.list(tx, session, undefined));
    expect(page.resources.map(r => r.board.name)).toContain("b1");
    expect({ keyed: gateCount("tool", "keyed", "board_list") - at.keyed, miss: gateCount("tool", "miss", "board_list") - at.miss }).toEqual({ keyed: 1, miss: 0 });
    resources.close();
  });

  // A board's snapshot resource (mcp-resources.ts resources/read, hosted.readResource) runs keyed under board_read's
  // gate: its session check and snapshot read write nothing, so the subscriber's read point stays where it was.
  // Mutation: readResource's pure flag dropped (the read runs exclusive, counted skipped).
  test("a board's snapshot resource runs keyed", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-rd", "rd"]]) await bound(x, p, s!, n!);
    await callOf(x, p, "root-s1", "board_create", { name: "b1", purpose: "snapshot" });
    await callOf(x, p, "root-rd", "board_subscribe", { board: "b1", mode: "push" });
    await callOf(x, p, "root-s1", "board_post", { board: "b1", body: "one" });
    const resources = createResources(x.application, { isCurrent: () => true, isAuthorized: () => true });
    const at = { keyed: gateCount("tool", "keyed", "board_read"), miss: gateCount("tool", "miss", "board_read"), skipped: gateCount("tool", "skipped", "board_read") };
    const snap = await x.hosted.readResource(p, ctx("root-rd"), "board_read", (session, tx) => resources.read(tx, session, "grayboard://boards/b1"));
    expect(snap.posts.map(q => q.body)).toEqual(["one"]);
    expect({ keyed: gateCount("tool", "keyed", "board_read") - at.keyed, miss: gateCount("tool", "miss", "board_read") - at.miss, skipped: gateCount("tool", "skipped", "board_read") - at.skipped })
      .toEqual({ keyed: 1, miss: 0, skipped: 0 });
    expect(Number((await db.sql`SELECT cursor FROM subscriptions WHERE board = 'b1' AND handle = ${`${ME}/rd`}`)[0].cursor)).toBe(0);
    resources.close();
  });

  // A keyed claim_list re-arms the claim expiry timer after its body, as the exclusive body's afterCommit does: a claim
  // whose expiry moved under the timer (another process, here SQL) lapses on time. Mutation: armClaims' call dropped.
  test("a keyed claim_list re-arms the claim expiry timer", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    await bound(x, p, "root-rd", "rd");
    // A board claim: only those are on the timer (nextExpiry); a boardless claim lapses lazily on read.
    await callOf(x, p, "root-rd", "board_create", { name: "b1", purpose: "claims" });
    await callOf(x, p, "root-rd", "claim_take", { key: "soon", ttl_minutes: 60, board: "b1" });
    // Already due by the instance's clock: a re-armed timer sweeps it at once; the hour-long arm never would.
    await db.sql`UPDATE claims SET expires_at = ${x.clock - 1} WHERE key = 'soon'`;
    const keyed = gateCount("tool", "keyed", "claim_list");
    await callOf(x, p, "root-rd", "claim_list", {});
    expect(gateCount("tool", "keyed", "claim_list") - keyed).toBe(1);
    await until(async () => (await claimRows(db.sql)).length === 0, 10_000, "the moved claim lapsed after the keyed claim_list re-armed the timer");
  });
});

// #1604 step 2b (D4): board_read's body keyed on the reader's root and the board (hosted.ts boardRead). Its read point,
// outbox and queue take credit are the reader's rows on that board: board_post holds the board's key, so a held post
// keeps a read of another board from waiting on it (the second half, a read of the post's own board waiting, holds under
// either body). Mutation: boardRead's keyed spec dropped (each read runs exclusive and waits behind the held post on
// the other board too).
describePg("keyed board_read (Postgres)", () => {
  const read = (x: LeaseInstance, p: OAuthPrincipal, source: string, board: string) =>
    x.hosted.boardRead(p, ctx(source), { board }) as Promise<{ posts: Array<{ id: number; body: string }>; unread_remaining: number }>;

  test("a read runs keyed beside a held post on another board, and after one on its own board", async () => {
    await using db = await pgDatabase({ max: 2 });
    await using x = await leaseInstance(db.url);
    const p = await leasePrincipal(x, db.sql);
    for (const [s, n] of [["root-s1", "s1"], ["root-rd", "rd"]]) await bound(x, p, s!, n!);
    for (const b of ["b1", "b2"]) await boardTool(x, p, "root-s1", "board_create", { name: b, purpose: "reads" });
    await boardTool(x, p, "root-rd", "board_subscribe", { board: "b1", mode: "push" });
    const ids = [postId(await post(x, p, "root-s1", { board: "b1", body: "one" })), postId(await post(x, p, "root-s1", { board: "b1", body: "two" }))];
    const posts = holdPosts(x);
    posts.hold = gate(); x.state.defer = gate();
    const held = post(x, p, "root-s1", { board: "b2", body: "held" });
    let readB2: Promise<unknown> | undefined;
    try {
      await until(() => posts.held === 1, 10_000, "the post on b2 held after its insert");
      const keyed = gateCount("tool", "keyed", "board_read");
      const r = await Promise.race([read(x, p, "root-rd", "b1"), Bun.sleep(8_000).then(() => { throw new Error("the read of b1 did not finish beside the held post on b2"); })]);
      expect(r.posts.map(q => q.body)).toEqual(["one", "two"]);
      expect(gateCount("tool", "keyed", "board_read") - keyed).toBe(1);
      // The reader's rows on b1 moved: the outbox credited, the read point past both posts.
      expect((await db.sql`SELECT post_id FROM outbox WHERE handle = ${`${ME}/rd`} AND delivered_at IS NULL`).length).toBe(0);
      expect(Number((await db.sql`SELECT cursor FROM subscriptions WHERE board = 'b1' AND handle = ${`${ME}/rd`}`)[0].cursor)).toBe(Math.max(...ids));
      // A read of b2 waits for the held post on b2's key.
      let done = false;
      readB2 = read(x, p, "root-rd", "b2").then(v => { done = true; return v; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    } finally { posts.hold.open(); x.state.defer.open(); }
    await held;
    expect(((await readB2) as { posts: Array<{ body: string }> }).posts.map(q => q.body)).toEqual(["held"]);
  });

  // A queue board's read takes its items as the exclusive body does: the same claims and claim events.
  test("a queue board's read takes its items as the exclusive body does", async () => {
    const run = async (keyedTools: boolean) => {
      await using db = await pgDatabase({ max: 2 });
      await using x = await leaseInstance(db.url, keyedTools ? {} : { keyedTools: false });
      const p = await leasePrincipal(x, db.sql);
      for (const [s, n] of [["root-s1", "s1"], ["root-rd", "rd"]]) await bound(x, p, s!, n!);
      await boardTool(x, p, "root-s1", "board_create", { name: "q1", purpose: "queue", kind: "queue" });
      await boardTool(x, p, "root-rd", "board_subscribe", { board: "q1", mode: "push" });
      await post(x, p, "root-s1", { board: "q1", body: "work" });
      const at = { keyed: gateCount("tool", "keyed", "board_read"), skipped: gateCount("tool", "skipped", "board_read") };
      const r = await read(x, p, "root-rd", "q1");
      const gates = { keyed: gateCount("tool", "keyed", "board_read") - at.keyed, skipped: gateCount("tool", "skipped", "board_read") - at.skipped };
      return { body: r.posts.map(q => q.body), gates, claims: await claimRows(db.sql), events: await claimEvents(db.sql) };
    };
    const keyed = await run(true), exclusive = await run(false);
    expect(keyed.gates).toEqual({ keyed: 1, skipped: 0 });
    expect(exclusive.gates).toEqual({ keyed: 0, skipped: 1 });
    expect(keyed.events.some((e: { handle: string }) => e.handle === `${ME}/rd`)).toBe(true);
    expect({ body: keyed.body, claims: keyed.claims, events: keyed.events }).toEqual({ body: exclusive.body, claims: exclusive.claims, events: exclusive.events });
  });
});

// #1690 test 17: a call under a second writable grant attaches the root (attachGrant: every row of its ownership moves
// to the call's grant) while another instance revokes the root's old grant (revokeUserGrant: the grant's UPDATE, then
// endForGrant, which locks the grant's roots FOR UPDATE). Forced both ways, each instance on its own pool and queue:
// the attach held at its pause inside its gate body, holding the root's lock, or the revoke held open after its body.
// Attach first: the revoke's end waits on the root, re-reads it on G2 and skips it, so the session lives on, moved.
// Revoke first: the call's lock of the root waits, finds it ended and is refused session_ended {revoked}, attaching
// nothing. Either way no row is left on the revoked grant. Mutations: endForGrant's FOR UPDATE dropped (attach first:
// the revoke reads the root on G1 under the held attach and ends it); attachGrant moving the root alone (a child
// stays on G1 and the revoke ends it).
describePg("an attach racing the old grant's revoke (Postgres, #1690 test 17)", () => {
  const live = async (sql: PgDatabase["sql"]) => (await sql`SELECT session_id, grant_id FROM hosted_sessions ORDER BY session_id`)
    .map((r: { session_id: string; grant_id: string }) => ({ id: r.session_id, grant: r.grant_id }));
  const world = async (db: PgDatabase) => {
    const x = await instance(db.url, "a"), y = await instance(db.url, "b");
    const user = await seed(x.repo, tx => x.repo.users.upsertByEmail(tx, ME, null));
    const grant = async (id: string): Promise<OAuthPrincipal> => {
      await db.sql`INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES (${id}, ${user.id}, ${Number.MAX_SAFE_INTEGER}, '{}'::jsonb)`;
      return { authed: { user_id: user.id, user_email: user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: id, accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
    };
    const g1 = await grant("G1"), g2 = await grant("G2");
    const root = await mint(x.hosted, g1, "fe");
    const kid = await child(x.hosted, g1, root, "kid");
    // The call: the root's handle under G2, the grant it attaches to.
    const call = async () => x.hosted.run(g2, await resolved(x.hosted, g2, root.session), "whoami", async () => "called");
    const revoke = (tx: Tx) => y.repo.oauth.revokeUserGrant(tx, user.id, "G1", Date.now());
    return { x, y, root, kid, call, revoke };
  };

  test("attach first: the revoke waits on the root, then leaves it and its child live on the new grant", async () => {
    await using db = await pgDatabase({ max: 2 });
    const w = await world(db);
    await using _x = w.x; await using _y = w.y;
    let revoked: Promise<unknown> | undefined, done = false, waitEvent: string | null = null;
    const called = await hostedPause("hosted:attach:in-txn", w.call, async () => {
      revoked = w.y.repo.write(w.revoke).finally(() => { done = true; });
      waitEvent = await blockedOrSettled({ db }, () => done, "the revoke blocked on the attaching root");
    });
    expect(called).toBe("called");
    expect(await revoked).toMatchObject({ status: "ok" });
    expect(await live(db.sql)).toEqual([{ id: w.root.id, grant: "G2" }, { id: w.kid.id, grant: "G2" }].sort((a, b) => a.id.localeCompare(b.id)));
    expect((await db.sql`SELECT revoked_at FROM oauth_grants WHERE id = 'G1'`)[0].revoked_at).not.toBeNull();
    expect((await accessAudits(w.x.repo, "hosted.grant_attached")).map(a => a.detail)).toMatchObject([{ from: "G1", to: "G2" }]);
    expect<string | null>(waitEvent).toBe("transactionid");
  });

  test("revoke first: the call waits on the root, finds it ended and is refused session_ended, attaching nothing", async () => {
    await using db = await pgDatabase({ max: 2 });
    const w = await world(db);
    await using _x = w.x; await using _y = w.y;
    const held = gate(), release = gate();
    const revoked = w.y.repo.write(async tx => { const r = await w.revoke(tx); held.open(); await release.wait; return r; });
    let called: Promise<unknown>, done = false, waitEvent: string | null;
    try {
      await held.wait;
      called = w.call().then(v => ({ ok: true, v }), (e: ApplicationError) => ({ ok: false, code: e.code, session: e.extra.session })).finally(() => { done = true; });
      waitEvent = await blockedOrSettled({ db }, () => done, "the call blocked on the revoking root", "a");
    } finally { release.open(); }
    expect(await revoked).toMatchObject({ status: "ok" });
    expect(await called).toMatchObject({ ok: false, code: "session_ended", session: { id: w.root.id, reason: "revoked" } });
    expect(await live(db.sql)).toEqual([]);
    expect(await accessAudits(w.x.repo, "hosted.grant_attached")).toEqual([]);
    expect(waitEvent).not.toBeNull();
  });
});

// #1691 spec test 8: an actor's revoke from another process races a write on the actor's root. The revoke updates the
// actor row, then ends its roots (store/pg/hosted_port.ts endForActor: each root FOR UPDATE); a write's body locks its
// row and root before it writes (hosted.ts fence). So a write whose body holds the root commits first and the revoke
// ends the root after it, and a write that reaches the root while the revoke holds it reads it ended and writes
// nothing. The revoke runs on a second instance's pool, so the first's write queue can't order the two.
describePg("an actor's revoke races a write on its root (#1691) (Postgres)", () => {
  async function actorWorld(db: PgDatabase) {
    const x = await gateInstance(db.url, { oauth: true });
    const b = await instance(db.url, "b");
    const { access } = await issued(x);
    const p = await x.oauth!.authenticate(new Request(RESOURCE, { headers: { Authorization: `Bearer ${access}`, "X-Grayboard-Actor": "a" } }), ["grayboard:tools"]);
    if (p instanceof Response) throw new Error(`actor auth refused ${p.status}`);
    const c = await open(x, p, "root-a");
    await x.hosted.run(p, c, "board_create", (s, tx) => x.application.call(tx, s, "board_create", { name: "b1", purpose: "race" }));
    const revoke = (tx: Tx) => b.repo.oauth.revokeActor(tx, p.authed.user_id, p.actor!.id, ME, x.clock);
    const posts = async () => (await db.sql`SELECT body FROM posts WHERE board = 'b1' ORDER BY id`).map((r: { body: string }) => r.body);
    return { x, b, p, c, revoke, posts, async [Symbol.asyncDispose]() { await b[Symbol.asyncDispose](); await x[Symbol.asyncDispose](); } };
  }

  // Mutation: fence without store.lock (the revoke commits while the post is held, and the post lands on an ended root).
  test("a write whose body holds the root commits first; the revoke waits for it, then ends the root", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using w = await actorWorld(db);
    w.x.state.toolHold = gate();
    const posted = w.x.hosted.boardPost(w.p, w.c, { board: "b1", body: "before the revoke" });
    await until(() => w.x.state.held === 1, 10_000, "the post's tool body held after its insert");
    let revoked = false;
    const revoke = atSite("other", () => w.b.repo.write(w.revoke)).then(r => { revoked = true; return r; });
    await until(async () => await lockWaiters(db.sql) >= 1, 10_000, "the revoke waiting on the root's row lock");
    expect(revoked).toBe(false);
    w.x.state.toolHold.open();
    const [result, r] = await Promise.all([posted, revoke]);
    expect(result).toMatchObject({ board: "b1", post_id: expect.any(Number) });
    expect(r.status).toBe("ok");
    expect(await w.posts()).toEqual(["before the revoke"]);
    expect(await w.x.repo.hosted.get(w.x.repo.read, w.c.id)).toBeUndefined();
    expect((await db.sql`SELECT end_reason FROM hosted_handles WHERE session_id = ${w.c.id}`)[0]).toEqual({ end_reason: "actor_revoked" });
  });

  // Mutation: isAuthorized without its actor check (oauth.ts actorStands): the root's lock, then its end, refuse it
  // instead (session_ended), still writing nothing.
  test("a write that reaches the root while the revoke holds it is refused and writes nothing", async () => {
    await using db = await pgDatabase({ max: 3 });
    await using w = await actorWorld(db);
    const held = gate(), release = gate();
    const revoke = atSite("other", () => w.b.repo.write(async tx => { const r = await w.revoke(tx); held.open(); await release.wait; return r; }));
    await held.wait;
    let settled = false;
    const posted = w.x.hosted.boardPost(w.p, w.c, { board: "b1", body: "after the revoke" }).finally(() => { settled = true; });
    try { await until(async () => settled || await lockWaiters(db.sql) >= 1, 10_000, "the post waiting on the root's row lock"); }
    finally { release.open(); }
    expect(settled).toBe(false);
    expect((await revoke).status).toBe("ok");
    // Its body's authorization, read after the revoke committed, finds the actor revoked: refused as a grant revoke
    // refuses a body (unauthenticated), before its fence.
    await expect(posted).rejects.toHaveProperty("code", "unauthenticated");
    expect(await w.posts()).toEqual([]);
    // Every later request naming the label is refused before it reaches a body.
    const again = await w.x.oauth!.authenticate(new Request(RESOURCE, { headers: { Authorization: `Bearer ${(await issued(w.x)).access}`, "X-Grayboard-Actor": "a" } }), ["grayboard:tools"]);
    expect(again instanceof Response ? again.status : "admitted").toBe(403);
  });
});

describePg("hosted close (Postgres)", () => {
  // #1612: on Postgres the timer's sweep reads on the pool before it queues anything, so close()'s heartbeat used to
  // commit first and the caller closed the Repo under the read. close() now settles only once that read has. The tick
  // is driven by hand (hosted.test.ts's #807 pattern). Mutation: close() returning only its heartbeat settles while the
  // read is held, and the read then runs on a closed pool, an unhandled Connection closed.
  test("close waits for a timer sweep's pool read in flight; the Repo then closes with no query after it", async () => {
    await using db = await pgDatabase({ max: 2 });
    const blobDir = mkdtempSync(join(tmpdir(), "gb-pg-blobs-"));
    const repo = await makePgRepo(db.url, { blobDir, applicationName: "gb-test-close", max: 4 });
    const application = createApplication(repo);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    let closed = false;
    try {
      const real = setInterval;
      let tick!: () => void;
      const interval = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms !== 250) return real(fn, ms, ...args);
        tick = fn;
        return real(() => {}, 1 << 30);
      }) as unknown as typeof setInterval);
      let hosted: ReturnType<typeof createHostedSessions>;
      try { hosted = createHostedSessions(application, { isAuthorized: () => true }); } finally { interval.mockRestore(); }
      await hosted.ready;

      const expired = repo.hosted.expired.bind(repo.hosted);
      let reached!: () => void, open!: () => void, read = false;
      const atRead = new Promise<void>(r => { reached = r; });
      const held = new Promise<void>(r => { open = r; });
      const gated = spyOn(repo.hosted, "expired").mockImplementation(async (...args: Parameters<typeof expired>) => {
        reached();
        await held;
        try { return await expired(...args); } finally { read = true; }
      });
      try {
        tick();
        await atRead;
        const closedAt = Date.now();
        let settled = false;
        const closing = hosted.close().then(() => { settled = true; });
        // close()'s own heartbeat commits while the sweep's read is held; close() still waits.
        await until(async () => ((await repo.hosted.aliveAt(repo.read)) ?? 0) >= closedAt, 10_000, "close's heartbeat committed");
        expect(settled).toBe(false);
        open();
        await closing;
        expect(read).toBe(true);
      } finally { open(); gated.mockRestore(); }
      await application.stopExpiry();
      await repo.close(); closed = true;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!closed) await repo.close().catch(() => {});
      rmSync(blobDir, { recursive: true, force: true });
    }
  });
});
