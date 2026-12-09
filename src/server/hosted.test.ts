import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { isTx, type Tx } from "./store/tx.ts";
import { callGapTotals, gateCount, idleRebindCount, refusalCount } from "./metrics.ts";
import { until } from "../../tests/support/until.ts";
import { AppSession } from "../../tests/support/app_session.ts";
import { hostedRowCount } from "../../tests/support/hosted_rows.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationError, createApplication } from "./application.ts";
import { openDatabase, USER_BY_ID_SQL } from "./db.ts";
import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { authContext, createHostedSessions, DELIVERY, hostedBoundInstruction, OTHER_USER_NOTE, requestFacts, SESSION_HANDLE } from "./hosted.ts";
import { child, mint, resolved, UNBOUND, type Minted } from "../../tests/support/hosted_mint.ts";
import { cleanFact } from "../core/boards.ts";
import { createOAuthServer, type OAuthPrincipal } from "./oauth.ts";
import { BUILTIN_CLIENT_IDS, OPENCODE_CLIENT } from "./oauth-config.ts";
import { aliasUser, boundInstructions, childCapacity, dropHold } from "../core/bindings.ts";
import { COORDINATION_INSTRUCTIONS, DEFAULT_CHANNEL_SOURCE } from "../core/tools.ts";
import { DEFAULT_AUTH_FAIL_LIMIT, DEFAULT_HELLO_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { issueOAuth } from "../../tests/helpers/oauth.ts";
import { createDelivery } from "./delivery.ts";
import { claim, listClaims } from "../core/claims.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { queueFor, RequestAbortedError } from "./store/queue.ts";
import { sessionEndPort } from "./session_end.ts";
import { seed } from "../../tests/support/seed.ts";
import { liveGrants } from "../../tests/support/grants.ts";
import { NO_MEMBER_AUTHORITY } from "./store/identity.ts";
import { REQUEST_DEADLINE_MS } from "./hosted-types.ts";

let database: ReturnType<typeof openDatabase>;
let application: ReturnType<typeof createApplication>;
let hosted: ReturnType<typeof createHostedSessions>;
let delivery: ReturnType<typeof createDelivery>;
let principal: OAuthPrincipal;
let now: number;
let authorized: boolean;
let blobDir: string;
// A resolved context with the facts a request's `_meta` reports, as the exchange routes them (mcp.ts route).
const withFacts = (p: OAuthPrincipal, context: Minted, meta: Record<string, unknown>) => ({ ...context, ...requestFacts(p, meta) });
beforeEach(async () => {
  blobDir = mkdtempSync(join(tmpdir(), "gb-hosted-"));
  database = openDatabase(scratchDbPath(), { blobDir , sessionEnd: sessionEndPort("team") });
  application = createApplication(database.repo);
  const user = await seed(database.repo, tx => database.repo.users.upsertByEmail(tx, "you@example.com", null));
  principal = { authed: { user_id: user.id, user_email: user.email, kind: "user", session_id: 0 }, clientId: OPENCODE_CLIENT, writable: true, grantId: "G1", accessHash: "test", accessExpiry: Number.MAX_SAFE_INTEGER, scopes: ["tools", "delivery"], actor: null };
  await liveGrants(database.repo, user.id, ["G1", "G2"]);
  now = Date.now(); authorized = true;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
});
afterEach(async () => { delivery.close(); await hosted.close(); await application.stopExpiry(); database.db.close(); rmSync(blobDir, { recursive: true, force: true }); });

test("#807: behind a write backlog longer than a tick, the timer keeps one sweep queued, not one per tick", async () => {
  // The service's timer, driven by hand: each call is one tick, so the test needs no wall clock (#961).
  await hosted.close();
  const real = setInterval;
  let tick!: () => void;
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 250) return real(fn, ms, ...args);
    tick = fn;
    return real(() => {}, 1 << 30);
  }) as unknown as typeof setInterval);
  try { hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); } finally { interval.mockRestore(); }
  await hosted.ready;
  const store = database.repo.hosted;
  const expired = spyOn(store, "expired");
  try {
    let release!: () => void;
    const holder = queueFor(database.db).run(() => new Promise<void>(r => { release = r; }));
    const before = expired.mock.calls.length;
    for (let i = 0; i < 4; i++) tick();
    expect(expired.mock.calls.length).toBe(before);
    release();
    await holder;
    // FIFO: a write queued now runs after every sweep the ticks queued.
    await store.write(() => {});
    expect(expired.mock.calls.length - before).toBe(1);
    // The guard clears once the sweep settles, a few microtasks after its async body commits (#807 P3 A6e2):
    // a macrotask runs only once they drain. Then the next tick queues another.
    await new Promise<void>(resolve => setImmediate(resolve));
    tick();
    await store.write(() => {});
    expect(expired.mock.calls.length - before).toBe(2);
  } finally { expired.mockRestore(); }
});

test("#807 audit: withGate authorizes outside the transaction (the auth cache serves it) and again inside only after waiting in the queue", async () => {
  const inTxn: boolean[] = [];
  const service = createHostedSessions(application, { now: () => now, isAuthorized: () => { inTxn.push(database.db.inTransaction); return true; } }); await service.ready;
  try {
    const root = await mint(service, principal, "auth-peer");
    inTxn.length = 0;
    await service.whoami(principal, root);
    expect(inTxn.length).toBeGreaterThan(0);
    expect(inTxn).not.toContain(true);
    inTxn.length = 0;
    let release!: () => void;
    const holder = queueFor(database.db).run(() => new Promise<void>(r => { release = r; }));
    const call = service.whoami(principal, root);
    await Bun.sleep(0);
    const queuedAt = inTxn.length;
    expect(queuedAt).toBeGreaterThan(0);
    expect(inTxn).not.toContain(true);
    release();
    await holder; await call;
    expect(inTxn[queuedAt]).toBe(true);
  } finally { await service.close(); }
});

test("#998: an access check inside a hosted body reads on that body's Tx, one outside on the pool", async () => {
  const checks: { inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const service = createHostedSessions(application, { now: () => now, isAuthorized: (_p, r) => {
    checks.push({ inTxn: database.db.inTransaction, handle: r === undefined || r === database.repo.read ? "pool" : "tx" });
    return true;
  } });
  await service.ready;
  try {
    const root = await mint(service, principal, "check-peer");
    const sub = await child(service, principal, root, "check-child");
    await service.run(principal, sub, "dm_send", (session, tx) => application.send(tx, session, "check-peer", "checked"));
    // A register under another grant reattaches the root (attach), which checks again after its fence.
    await service.register({ ...principal, grantId: "G2" }, root, "check-child-2");
    // A gate that waited behind another body checks again inside its own.
    let release!: () => void;
    const holder = queueFor(database.db).run(() => new Promise<void>(r => { release = r; }));
    const call = service.whoami(principal, root);
    await Bun.sleep(0);
    const queuedAt = checks.length;
    release();
    await holder; await call;
    expect(checks[queuedAt]).toEqual({ inTxn: true, handle: "tx" });
    expect(checks.filter(c => c.inTxn).length).toBeGreaterThan(2);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { await service.close(); }
});

test("#998 audit: delivery's access check inside the renew, receipt and release bodies reads on that body's Tx", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  let op = "open";
  const service = createDelivery(hosted, { isAuthorized: (_p, r) => {
    checks.push({ op, inTxn: database.db.inTransaction, handle: r === undefined || r === database.repo.read ? "pool" : "tx" });
    return true;
  } });
  try {
    const root = await mint(hosted, principal, "lease-peer");
    const lease = await service.open(principal, root);
    for (const [name, step] of [["renew", () => service.renew(principal, root, lease.capability)],
      ["receipt", () => service.receipt(principal, root, lease.capability, [])],
      ["release", () => service.release(principal, root, lease.capability)]] as const) {
      op = name;
      await step();
    }
    for (const name of ["renew", "receipt", "release"]) expect(checks.filter(c => c.op === name && c.inTxn)).toEqual([{ op: name, inTxn: true, handle: "tx" }]);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { await service.close(); }
});

// #807 P1c-13: the alias reads and writes a hosted body makes (bind's lazy create and cap, alias_held's holder,
// a send's peer, a create:false bind's unknown name, a bare name outside the sender's
// scope, unbind's candidates) run on that body's Tx. access.ts's mention resolver reads aliases on its caller's
// handle (#807 P3 C10d2-a deleted repo.policyNow); the attachment guard moved to its body's handle in #1053.
test("#807 P1c-13: alias reads inside hosted bodies run on that body's Tx", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx"; site: string }[] = [];
  const spies = (["find", "countForScope", "listForScope", "findAllByName", "create", "remove"] as const).map(name => {
    const original = database.repo.aliases[name].bind(database.repo.aliases) as (...a: unknown[]) => unknown;
    return spyOn(database.repo.aliases, name).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      const site = new Error().stack?.split("\n").find(l => l.includes("/src/") && !l.includes("hosted.test.ts")) ?? "";
      checks.push({ op: name, inTxn: database.db.inTransaction, handle: r === database.repo.read ? "pool" : "tx", site });
      return original(r, ...rest);
    }) as never);
  });
  const described: ("pool" | "tx")[] = [];
  const get = database.repo.hosted.get.bind(database.repo.hosted);
  const holder = spyOn(database.repo.hosted, "get").mockImplementation((r, id) => {
    if (new Error().stack?.includes("describeHolder")) described.push(r === database.repo.read ? "pool" : "tx");
    return get(r, id);
  });
  try {
    const root = await mint(hosted, principal, "p13");
    expect(checks.filter(c => c.op === "create" && c.inTxn)).toHaveLength(1);
    expect(checks.some(c => c.op === "countForScope" && c.inTxn)).toBe(true);
    await expect(hosted.bind(principal, UNBOUND, { name: "p13" })).rejects.toHaveProperty("code", "alias_held");
    expect(described).toEqual(["tx"]);
    await mint(hosted, principal, "p13-peer");
    await hosted.run(principal, root, "dm_send", (session, tx) => application.send(tx, session, "p13-peer", "hi"));
    const typo = checks.length;
    await expect(hosted.bind(principal, UNBOUND, { name: "p13-typo", create: false })).rejects.toHaveProperty("code", "identity_unknown");
    expect(checks.slice(typo).filter(c => c.inTxn).map(c => `${c.op}:${c.handle}`)).toEqual(expect.arrayContaining(["find:tx", "listForScope:tx"]));
    const stranger = checks.length;
    await expect(hosted.run(principal, root, "dm_send", (session, tx) => application.send(tx, session, "p13-nobody", "hi"))).rejects.toHaveProperty("code", "not_found");
    expect(checks.slice(stranger).filter(c => c.op === "findAllByName").map(c => c.handle)).toEqual(["tx"]);
    await hosted.unbind(principal, root, { name: "p13" });
    expect(checks.filter(c => c.inTxn).length).toBeGreaterThan(4);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    holder.mockRestore();
  }
});

// #807 P1c-14b: the DM reads a hosted body makes (bind's undelivered notice, a send's parent and its
// undelivered count, dm_history, dm_thread, dm_inbox, dm_ack, a first bind's candidates and their last-seen) run on
// that body's Tx; an unbound root's whoami lists its candidates on the pool, outside any body.
// Every messages read and aliases.seen, recording the handle each was given and whether a body was open.
function spyMessageReads() {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const spy = <S extends object>(store: S, names: readonly (keyof S & string)[]) => names.map(name => {
    const original = (store[name] as (...a: unknown[]) => unknown).bind(store);
    return spyOn(store, name as never).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      checks.push({ op: name, inTxn: database.db.inTransaction, handle: r === database.repo.read ? "pool" : "tx" });
      return original(r, ...rest);
    }) as never);
  });
  const spies = [
    ...spy(database.repo.messages, ["getById", "writerUsers", "delegationIds", "bouncesFrom", "history", "thread", "unreadSince",
      "queuedTo", "undeliveredFrom", "receivedUnacked", "sentPending"] as const),
    ...spy(database.repo.aliases, ["seen"] as const),
  ];
  return { checks, restore: () => { for (const s of spies) s.mockRestore(); } };
}

test("#807 P1c-14b: messages reads inside hosted bodies run on that body's Tx", async () => {
  const { checks, restore } = spyMessageReads();
  const a = await mint(hosted, principal, "p14a"), b = await mint(hosted, principal, "p14b");
  try {
    const sent = await hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, "p14b", "question", { pending: true })) as { message_id: number };
    await hosted.run(principal, b, "dm_send", (session, tx) => application.send(tx, session, "p14a", "answer", { parent_id: sent.message_id }));
    await hosted.run(principal, a, "dm_history", (session, tx) => application.history(tx, session, {}));
    await hosted.run(principal, a, "dm_thread", (session, tx) => application.thread(tx, session, sent.message_id));
    await hosted.run(principal, a, "dm_inbox", (session, tx) => application.inbox(tx, session));
    await hosted.run(principal, a, "dm_ack", (session, tx) => application.acknowledgeDm(tx, session, sent.message_id));
    const late = await hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, "p14b", "never mind")) as { message_id: number };
    const retracted = checks.length;
    await hosted.run(principal, a, "dm_retract", (session, tx) => application.retract(tx, session, late.message_id));
    expect(checks.slice(retracted).map(c => `${c.op}:${c.handle}`)).toEqual(["getById:tx"]);
    await hosted.run(principal, a, "board_create", (session, tx) => application.call(tx, session, "board_create", { name: "p14", purpose: "tests" }));
    await hosted.run(principal, a, "board_post", (session, tx) => application.call(tx, session, "board_post", { board: "p14", body: "x" }));
    const read = checks.length;
    await hosted.run(principal, a, "board_read", (session, tx) => application.call(tx, session, "board_read", { board: "p14" }));
    expect(checks.slice(read).map(c => `${c.op}:${c.handle}`)).toEqual(["writerUsers:tx"]);
    await hosted.bind(principal, a, { name: "p14a-2", create: true });
    await hosted.unbind(principal, a, { name: "p14a-2" });
    await hosted.unbind(principal, a, { name: "p14a" });
    const inBody = new Set(checks.filter(c => c.inTxn).map(c => c.op));
    for (const op of ["getById", "writerUsers", "history", "thread", "queuedTo", "undeliveredFrom", "receivedUnacked", "sentPending", "seen"]) expect(inBody).toContain(op);
    const outside = checks.length;
    await hosted.whoami(principal, a);
    expect(checks.slice(outside).filter(c => c.op === "queuedTo" || c.op === "seen").map(c => `${c.op}:${c.handle}:${c.inTxn}`)).toEqual(["seen:pool:false", "queuedTo:pool:false"]);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { restore(); }
});

// #807 P1c-14b: a lease's pull reads on the pool; its receipt's unread check reads on the receipt body's Tx (the stamp is one set-based `deliver`, #1510, with no per-message read).
test("#807 P1c-14b: a delivery receipt's messages reads run on its body's Tx", async () => {
  const { checks, restore } = spyMessageReads();
  const a = await mint(hosted, principal, "p14r"), b = await mint(hosted, principal, "p14s");
  try {
    const lease = await delivery.open(principal, a);
    await hosted.run(principal, b, "dm_send", (session, tx) => application.send(tx, session, "p14r", "hello"));
    const pulled = checks.length;
    const items = await delivery.pending(principal, a, lease.capability);
    expect(items).toHaveLength(1);
    expect(checks.slice(pulled).filter(c => c.op === "unreadSince").map(c => `${c.handle}:${c.inTxn}`)).toEqual(["pool:false"]);
    const received = checks.length;
    await delivery.receipt(principal, a, lease.capability, items.map(i => i.id));
    const ops = checks.slice(received).map(c => `${c.op}:${c.handle}`);
    expect(ops).toContain("unreadSince:tx");
    expect(ops).not.toContain("getById:tx");
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { restore(); }
});

// #807 P1c-15b: every core helper application.ts reaches goes through `repo.coreOn(handle)`: a body's `Tx` inside one,
// the pool outside. Logged per call with whether a transaction is open, so an in-body call on the pool (or the reverse) shows.
// P3 B5a1: the delivery pull and receipt reach boards through `repo.boards` (pool outside a body, the receipt's `Tx`
// inside); only the receipt's board check is still core's.
test("#807 P1c-15b: core helpers inside hosted bodies run on that body's Tx, outside on the pool", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const log = (op: string, h: unknown) => checks.push({ op, inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
  const original = database.repo.coreOn.bind(database.repo);
  const spy = spyOn(database.repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => { log("coreOn", h); return original(h); }) as never);
  const group = database.repo.boards;
  const boardSpies = (Object.keys(group) as (keyof typeof group)[]).map(name => {
    const own = (group[name] as (...a: unknown[]) => unknown).bind(group);
    return spyOn(group, name as never).mockImplementation(((h: unknown, ...rest: unknown[]) => { log(`boards.${name}`, h); return own(h, ...rest); }) as never);
  });
  const a = await mint(hosted, principal, "p15a"), b = await mint(hosted, principal, "p15b");
  try {
    // P3 B1c/B2: bind reaches core no more (its binding writes are repo.bindings', its claims read repo.claims').
    const bound = checks.length;
    await hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, "p15b", "question", { pending: true }));
    await hosted.run(principal, a, "board_create", (session, tx) => application.call(tx, session, "board_create", { name: "p15", purpose: "tests" }));
    await hosted.run(principal, b, "board_subscribe", (session, tx) => application.call(tx, session, "board_subscribe", { board: "p15", mode: "push" }));
    await hosted.run(principal, b, "board_read", (session, tx) => application.call(tx, session, "board_read", { board: "p15" }));
    // After the read: the pull below must find the post still pending, so the receipt acknowledges it.
    await hosted.run(principal, a, "board_post", (session, tx) => application.call(tx, session, "board_post", { board: "p15", body: "x" }));
    await hosted.run(principal, b, "dm_inbox", (session, tx) => application.inbox(tx, session));
    expect(checks.length).toBeGreaterThan(bound);
    const pull = checks.length;
    const lease = await delivery.open(principal, b);
    const items = await delivery.pending(principal, b, lease.capability);
    expect(items.length).toBeGreaterThan(0);
    await delivery.receipt(principal, b, lease.capability, items.map(i => i.id));
    const pulled = checks.slice(pull);
    // The pull and the receipt read boards through repo.boards alone (B5a2): the receipt's board check is
    // repo.boards.get on its Tx (board_reads visibleBoards), not core.
    expect(pulled.filter(c => c.op === "coreOn")).toEqual([]);
    expect(pulled.some(c => c.op === "boards.get" && c.handle === "tx" && c.inTxn)).toBe(true);
    expect(pulled.some(c => c.op === "boards.pendingPushes" && c.handle === "pool" && !c.inTxn)).toBe(true);
    expect(pulled.some(c => c.op === "boards.acknowledgeMany" && c.handle === "tx" && c.inTxn)).toBe(true);
    // #1214 item 4: the catalog and a snapshot (resources list/read) read boards through repo.boards alone, on the
    // handle they're given (here a body's Tx), and reach coreOn zero times.
    const resources = checks.length;
    await hosted.run(principal, b, "resources_read", async (session, tx) => {
      expect((await application.boardCatalog(tx, session)).boards.map(x => x.name)).toContain("p15");
      expect((await application.boardSnapshot(tx, session, "p15")).posts.map(p => p.body)).toEqual(["x"]);
    });
    const read = checks.slice(resources);
    expect(read.filter(c => c.op === "coreOn")).toEqual([]);
    expect(read.some(c => c.op === "boards.catalogPage" && c.handle === "tx" && c.inTxn)).toBe(true);
    expect(read.some(c => c.op === "boards.snapshotPage" && c.handle === "tx" && c.inTxn)).toBe(true);
    await hosted.whoami(principal, a);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { spy.mockRestore(); for (const s of boardSpies) s.mockRestore(); }
});

// #807 P3 B5b1b1/B5b1b2/B5b2/B5b3c: board_list, peer_list, peer_status, board_create, board_archive, board_subscribe,
// board_read, claim_list, board_post and claim_take/release/watch run on the server's port, never core over `coreOn`, their reads and writes on
// the call's Tx; and every board tool's actor pick reads the board views on that Tx.
test("#807 P3 B5b1b: the ported board tools and the actor pick read and write through the repo on the call's Tx", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const log = (op: string, h: unknown) => checks.push({ op, inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
  const original = database.repo.coreOn.bind(database.repo);
  const spies: { mockRestore(): void }[] = [spyOn(database.repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => { log("coreOn", h); return original(h); }) as never)];
  const groups = {
    boards: [
      "views", "openSummaries", "roster", "get", "post", "create", "setArchived", "setSubscription", "read", "threadRoot", "mute",
      "insertPost", "authorAddresses", "subscribers", "threadFacts", "laneRows", "claimQueuePost", "insertOutbox",
    ],
    bindings: ["viewerIds", "idFacts", "setStatus", "setQueueParticipation"],
    aliases: ["isHuman", "scopesOf", "humansAmong"],
    claims: ["list", "ackQueue", "get", "take", "release", "recentEvents", "watchers", "liveForWatch", "addWatch", "unwatch", "expire", "logEvent", "takeWatchers"],
  } as const;
  for (const [g, names] of Object.entries(groups)) {
    const group = database.repo[g as keyof typeof groups] as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of names) {
      const own = group[name]!.bind(group);
      spies.push(spyOn(group, name as never).mockImplementation(((h: unknown, ...rest: unknown[]) => { log(`${g}.${name}`, h); return own(h, ...rest); }) as never));
    }
  }
  const a = await mint(hosted, principal, "b5b1b1a"), lane = await mint(hosted, principal, "b5b2lane");
  try {
    const ported: typeof checks = [];
    let last: unknown;
    const call = async (tool: string, args: Record<string, unknown>, as = a) => {
      const from = checks.length;
      last = await hosted.run(principal, as, tool, (session, tx) => application.call(tx, session, tool, args));
      const these = checks.slice(from);
      ported.push(...these);
      return these;
    };
    const ops = (cs: typeof checks) => [...new Set(cs.map(c => c.op))].sort();
    const create = await call("board_create", { name: "b5b1b1", purpose: "tests" });
    expect(ops(create)).toEqual(expect.arrayContaining(["boards.create", "boards.get", "boards.setSubscription"]));
    // A repeat (#254) is answered from the row, never a second insert.
    const again = await call("board_create", { name: "b5b1b1", purpose: "tests" });
    expect(ops(again)).toContain("boards.get");
    expect(ops(again)).not.toContain("boards.create");
    const list = await call("board_list", {});
    expect(ops(list)).toEqual(["boards.views"]);
    // A bound session lists no unbound sessions, so asks no ID facts.
    expect(ops(await call("peer_list", {}))).toEqual(["bindings.viewerIds", "boards.roster"]);
    expect(ops(await call("peer_list", { board: "b5b1b1" }))).toEqual(["bindings.viewerIds", "boards.get", "boards.roster"]);
    expect(ops(await call("peer_status", { text: "porting", queue: "off" }))).toEqual(["bindings.setQueueParticipation", "bindings.setStatus"]);
    expect(ops(await call("board_subscribe", { board: "b5b1b1", mode: "digest" }))).toEqual(expect.arrayContaining(["boards.get", "boards.setSubscription"]));
    // board_post (B5b2): a broadcast reads the subscribers, a reply its thread, and every post writes its row and outbox.
    expect(ops(await call("board_post", { board: "b5b1b1", body: "root" }))).toEqual(
      expect.arrayContaining(["boards.views", "boards.get", "aliases.isHuman", "boards.insertPost", "boards.authorAddresses", "boards.subscribers", "boards.insertOutbox"]),
    );
    const root = last as { post_id: number };
    expect(ops(await call("board_post", { board: "b5b1b1", body: "reply @b5b2lane", parent_id: root.post_id }))).toEqual(
      expect.arrayContaining(["boards.post", "boards.threadFacts", "aliases.humansAmong", "boards.insertOutbox", "aliases.scopesOf"]),
    );
    expect(ops(await call("board_subscribe", { board: "b5b1b1", mode: "off", thread: root.post_id }))).toEqual(expect.arrayContaining(["boards.post", "boards.threadRoot", "boards.mute"]));
    // A queue post rotates to the lane, which claims it; the lane's reply acks the claim.
    await call("board_create", { name: "b5b2q", purpose: "tests", kind: "queue" });
    await call("board_subscribe", { board: "b5b2q", mode: "push" }, lane);
    expect(ops(await call("board_post", { board: "b5b2q", body: "work" }))).toEqual(expect.arrayContaining(["boards.laneRows", "boards.claimQueuePost"]));
    const work = last as { post_id: number; notified: string[] };
    expect(work.notified).toEqual(["you@example.com/b5b2lane"]);
    expect(ops(await call("board_post", { board: "b5b2q", body: "done", parent_id: work.post_id }, lane))).toContain("claims.ackQueue");
    expect(ops(await call("claim_list", { prefix: "queue:b5b2q:" }))).toContain("claims.list");
    expect(last).toEqual([]);
    expect(ops(await call("board_read", { board: "b5b1b1" }))).toEqual(expect.arrayContaining(["boards.read", "claims.list"]));
    expect(ops(await call("claim_list", {}))).toContain("claims.list");
    expect(ops(await call("board_archive", { board: "b5b1b1" }))).toEqual(expect.arrayContaining(["aliases.isHuman", "boards.setArchived"]));
    expect(ops(await call("board_archive", { board: "b5b1b1", archived: false }))).toContain("boards.setArchived");
    // B5b3c: claim_take, claim_watch and claim_release run on the server's port too.
    expect(ops(await call("claim_take", { key: "b5b2:x", board: "b5b1b1" }))).toEqual(expect.arrayContaining(["claims.expire", "claims.get", "claims.take", "claims.logEvent", "boards.insertPost"]));
    expect(ops(await call("claim_watch", { key: "b5b2:x" }, lane))).toEqual(expect.arrayContaining(["claims.liveForWatch", "claims.addWatch"]));
    expect(ops(await call("claim_take", { key: "b5b2:x", note: "renew" }))).toEqual(expect.arrayContaining(["claims.take", "claims.watchers"]));
    expect(ops(await call("claim_release", { key: "b5b2:x" }))).toEqual(expect.arrayContaining(["claims.release", "claims.logEvent"]));
    expect(ops(await call("claim_release", { key: "b5b2:x" }))).toEqual(expect.arrayContaining(["claims.recentEvents"]));
    expect(ops(await call("claim_watch", { key: "b5b2:x", off: true }, lane))).toContain("claims.unwatch");
    // None of them reaches core.
    expect(ported.filter(c => c.op === "coreOn")).toEqual([]);
    expect(checks.filter(c => c.handle !== "tx" || !c.inTxn)).toEqual([]);
  } finally { for (const s of spies) s.mockRestore(); }
});

// #807 P3 B4a: a send to an `id:` address asks `repo.sessionEnd.refusal` on the send's Tx (the send side of an end's
// race, D3), not core's check over `coreOn`.
test("#807 P3 B4a: a send to an id: address checks deliverability through repo.sessionEnd on its Tx", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const log = (op: string, h: unknown) => checks.push({ op, inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
  const group = database.repo.sessionEnd;
  const own = group.refusal.bind(group);
  const refusal = spyOn(group, "refusal").mockImplementation(((h: never, id: string) => { log("refusal", h); return own(h, id); }) as never);
  const original = database.repo.coreOn.bind(database.repo);
  const core = spyOn(database.repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => { log("coreOn", h); return original(h); }) as never);
  const a = await mint(hosted, principal, "b4aa"), b = await mint(hosted, principal, "b4ab");
  try {
    const to = await hosted.run(principal, b, "dm_history", session => session.sessionId);
    expect(to.startsWith("id:")).toBe(true);
    const mark = checks.length;
    await hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, to, "to an ID", {}));
    expect(checks.slice(mark).map(c => `${c.op}:${c.handle}:${c.inTxn}`)).toEqual(["refusal:tx:true"]);
  } finally { refusal.mockRestore(); core.mockRestore(); }
});

// #807 P3 B1a: the holds, session-row and presence reads go through `repo.bindings` on the caller's handle: a body's
// `Tx` inside one (bind's checks, the send's last-seen, peer_list's unbound roots, the inbox), the pool outside (an
// unbound session's candidates, read by whoami).
test("#807 P3 B1a: binding reads inside hosted bodies run on that body's Tx, outside on the pool", async () => {
  const checks: { op: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const store = database.repo.bindings;
  const spies = (Object.keys(store) as (keyof typeof store)[]).map(name => {
    const original = (store[name] as (...a: unknown[]) => unknown).bind(store);
    return spyOn(store, name as never).mockImplementation(((r: unknown, ...rest: unknown[]) => {
      checks.push({ op: name, inTxn: database.db.inTransaction, handle: r === database.repo.read ? "pool" : "tx" });
      return original(r, ...rest);
    }) as never);
  });
  // An unbound root: one whose last hold was unbound.
  const a = await mint(hosted, principal, "b1a"), b = await mint(hosted, principal, "b1b"), idle = await mint(hosted, principal, "b1a-idle");
  await hosted.unbind(principal, idle, { name: "b1a-idle" });
  try {
    await hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, "b1b", "question", { pending: true }));
    await hosted.run(principal, b, "dm_inbox", (session, tx) => application.inbox(tx, session));
    await hosted.run(principal, idle, "peer_list", (session, tx) => application.call(tx, session, "peer_list", {}));
    const inBody = new Set(checks.filter(c => c.inTxn).map(c => c.op));
    for (const op of ["holderOf", "userOf", "idRow", "lastSeen", "holdsOfMany", "idStatuses"]) expect(inBody).toContain(op);
    const outside = checks.length;
    await hosted.whoami(principal, idle);
    expect(checks.slice(outside).filter(c => c.op === "holdersOf").map(c => `${c.handle}:${c.inTxn}`)).toEqual(["pool:false"]);
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
  } finally { for (const s of spies) s.mockRestore(); }
});

// #807 P1c-15b-2: the rest of application.ts leaves `db`. A refusal's deferred row is written on the `Tx` of the body
// that flushes it; bind's place, unbind, a request's facts and a receipt's board check run on their body's `Tx`.
test("#807 P1c-15b-2: refusal rows, place, unbind, facts and board checks run on a body's Tx", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const checks: { inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const original = database.repo.coreOn.bind(database.repo);
  const spy = spyOn(database.repo, "coreOn").mockImplementation(((h: Parameters<typeof original>[0]) => {
    checks.push({ inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
    return original(h);
  }) as never);
  // A binding row goes through `repo.bindings` (#807 P3 B1c): its writes are logged beside core's.
  const logs: { inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const log = database.repo.bindings.log.bind(database.repo.bindings);
  const logSpy = spyOn(database.repo.bindings, "log").mockImplementation(((h: Parameters<typeof log>[0], ...rest: unknown[]) => {
    logs.push({ inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
    return (log as (...a: unknown[]) => Promise<void>)(h, ...rest);
  }) as never);
  // Place, unbind and facts went to `repo.bindings` with B1c (#1205): the coreOn spy no longer sees them, so these do.
  const binds: { method: string; inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const bindSpies = (["setPlace", "release", "setIdFacts"] as const).map(method => {
    const fn = (database.repo.bindings[method] as (...a: unknown[]) => unknown).bind(database.repo.bindings);
    return spyOn(database.repo.bindings, method).mockImplementation(((h: unknown, ...rest: unknown[]) => {
      binds.push({ method, inTxn: database.db.inTransaction, handle: h === database.repo.read ? "pool" : "tx" });
      return fn(h, ...rest);
    }) as never);
  });
  try {
    const holder = await mint(hosted, generic, "p15b2", { where: "repo on main" });
    expect(database.db.prepare("SELECT place FROM ids WHERE id = ?").get(holder.id)).toEqual({ place: "repo on main" });
    await delivery.open(generic, holder);
    const other = await mint(hosted, generic, "p15b2-other");
    const refused = () => database.db.prepare("SELECT name FROM binding_events WHERE session_id = ? AND event = 'refused'").all(other.id);
    const before = logs.length;
    await expect(hosted.bind(generic, other, { name: "p15b2" })).rejects.toHaveProperty("code", "alias_held");
    expect(refused()).toEqual([{ name: "you@example.com/p15b2" }]);
    // The refused bind's row is written by flushQueued's own body, on its Tx.
    expect(logs.slice(before)).toEqual([{ inTxn: true, handle: "tx" }]);
    await hosted.update(generic, other, { model: "claude-opus-5-5" });
    expect(database.db.prepare("SELECT model FROM ids WHERE id = ?").get(other.id)).toEqual({ model: "claude-opus-5-5" });
    await hosted.run(generic, holder, "board_create", (session, tx) => application.call(tx, session, "board_create", { name: "p15b2", purpose: "tests" }));
    await hosted.run(generic, holder, "board_subscribe", (session, tx) => application.call(tx, session, "board_subscribe", { board: "p15b2", mode: "push" }));
    await hosted.run(generic, other, "board_post", (session, tx) => application.call(tx, session, "board_post", { board: "p15b2", body: "x" }));
    const lease = await delivery.open(generic, holder);
    const items = await delivery.pending(generic, holder, lease.capability);
    expect(items.some(i => i.event.kind === "board")).toBe(true);
    await delivery.receipt(generic, holder, lease.capability, items.map(i => i.id));
    expect(await hosted.unbind(generic, other, { name: "p15b2-other" })).toMatchObject({ structuredContent: { name: null } });
    expect(checks.filter(c => c.inTxn !== (c.handle === "tx"))).toEqual([]);
    expect([...new Set(binds.map(b => b.method))].sort()).toEqual(["release", "setIdFacts", "setPlace"]);
    expect(binds.filter(b => !b.inTxn || b.handle !== "tx")).toEqual([]);
  } finally { spy.mockRestore(); logSpy.mockRestore(); for (const s of bindSpies) s.mockRestore(); }
});

// #807 P3 A2: an audit row written inside a hosted body goes on that body's Tx, never through `repo.post` (which ran it
// inline before A2, and refuses inside a transaction since A3); the hosted row an audit without a principal reads to name its actor is read on the same Tx.
test("#807 P3 A2: audit rows inside hosted bodies write on that body's Tx, and the row an audit reads is read on it", async () => {
  const posts: { what: string; inTxn: boolean }[] = [];
  const post = database.repo.post.bind(database.repo);
  const postSpy = spyOn(database.repo, "post").mockImplementation(((fn: never, committed?: never, what?: string) => {
    posts.push({ what: what ?? "", inTxn: database.db.inTransaction });
    return post(fn, committed, what);
  }) as never);
  const reads: { inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const get = database.repo.hosted.get.bind(database.repo.hosted);
  const getSpy = spyOn(database.repo.hosted, "get").mockImplementation((r, id) => {
    if (new Error().stack?.split("\n").some(l => /\bat audit \(.*\/hosted\.ts:/.test(l))) reads.push({ inTxn: database.db.inTransaction, handle: r === database.repo.read ? "pool" : "tx" });
    return get(r, id);
  });
  const rows = (action: string) => (database.db.prepare("SELECT COUNT(*) AS n FROM access_log WHERE action = ?").get(action) as { n: number }).n;
  try {
    const a = await mint(hosted, principal, "a2");
    await delivery.open(principal, a);
    // A second hold with the lease open closes it: an audit with no principal, which reads the root's row for its actor.
    await hosted.bind(principal, a, { name: "a2-second", create: true });
    expect(rows("hosted.lease_closed")).toBe(1);
    await hosted.run(principal, a, "board_create", (session, tx) => application.call(tx, session, "board_create", { name: "a2", purpose: "tests" }));
    expect(rows("hosted.write")).toBeGreaterThan(0);
    await expect(hosted.bind(principal, UNBOUND, { name: "a2" })).rejects.toHaveProperty("code", "alias_held");
    await hosted.unbind(principal, a, { name: "a2-second" });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter(r => !(r.inTxn && r.handle === "tx"))).toEqual([]);
    expect(posts.filter(p => p.what.startsWith("audit ") && p.inTxn)).toEqual([]);
  } finally { postSpy.mockRestore(); getSpy.mockRestore(); }
});

test("one reconciliation invalidates listeners once, not once per root", async () => {
  for (let i = 0; i < 4; i++) await mint(hosted, principal, `peer-${i}`);
  const invalidations: (string | null)[] = [];
  const unlisten = hosted.listen(changed => { invalidations.push(changed); });
  try {
    await hosted.reconcile();
    expect(invalidations).toEqual([null]);
    expect((await application.holdsByOwner(database.repo.read)).size).toBe(4);
  } finally { unlisten(); }
});

test("a commit invalidates only the rows it changed; a touch or an empty commit tells nothing (#399)", async () => {
  const roots: Minted[] = [];
  for (let i = 0; i < 4; i++) roots.push(await mint(hosted, principal, `peer-${i}`));
  const target = roots[2]!;
  const invalidations: (string | null)[] = [];
  const unlisten = hosted.listen(changed => { invalidations.push(changed); });
  try {
    await seed(database.repo, tx => tx.savepoint(() => {}));
    await seed(database.repo, tx => tx.savepoint(sp => database.repo.hosted.touch(sp, target.id, now)));
    expect(invalidations).toEqual([]);
    await seed(database.repo, tx => tx.savepoint(sp => database.repo.hosted.end(sp, target.id, "closed", now)));
    expect(invalidations).toEqual([target.id]);
    expect((await application.holdsByOwner(database.repo.read)).size).toBe(3);
  } finally { unlisten(); }
});

test("startup opens no holder session for a root its first sweep ends (#424 item 7)", async () => {
  const root = await mint(hosted, principal, "be");
  await delivery.open(principal, root);
  await hosted.close();
  // The lease lapsed while the server was still up: no credit, and the startup sweep ends the root.
  await seed(database.repo, () => database.db.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE session_id = ?", [now - 1, root.id]));
  now += 5 * 60_000;
  const opened = spyOn(application, "hostedBuild");
  try {
    hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
    expect(await database.repo.hosted.get(database.repo.read, root.id)).toBeUndefined();
    expect(opened).not.toHaveBeenCalled();
  } finally { opened.mockRestore(); }
});

test("hosted source IDs attribute child writes and release only the root alias hold", async () => {
  const root = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  for (const id of [root.id, sub.id]) {
    expect(id).toMatch(/^id:[0-9a-hjkmnp-tv-z]{13}$/);
    expect(database.db.query("SELECT principal, keyed, launcher FROM ids WHERE id=?").get(id)).toEqual({ principal: "you@example.com", keyed: 0, launcher: 0 });
  }
  expect(database.db.query("SELECT address, id FROM alias_holds").all()).toEqual([{ address: "you@example.com/be", id: root.id }]);
  await hosted.run(principal, sub, "dm_send", (session, tx) => application.send(tx, session, "be", "child attribution"));
  expect(database.db.query("SELECT sender_id FROM messages WHERE body='child attribution'").get()).toEqual({ sender_id: sub.id });
  await hosted.end(principal, root);
  expect(database.db.query("SELECT * FROM alias_holds").all()).toEqual([]);
  expect(database.db.query("SELECT id FROM ids WHERE id IN (?, ?)").all(root.id, sub.id)).toHaveLength(2);
});

test("unbound row quota survives service restart, idle cleanup frees rows and gates", async () => {
  await roomy();
  for (let i = 0; i < hosted.limits.context; i++) await mint(hosted, principal, `unbound-${i}`);
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(hosted.limits.context);
  expect(hosted.gateCount).toBe(0);
  const before = database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM hosted_ownerships").get()?.count;
  await expect(mint(hosted, principal, "overflow")).rejects.toHaveProperty("code", "bad_request");
  expect(database.db.query<{ count: number }, []>("SELECT count(*) AS count FROM hosted_ownerships").get()?.count).toBe(before);
  await hosted.close();
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  await expect(mint(hosted, principal, "overflow")).rejects.toHaveProperty("code", "bad_request");
  now += 900_001; await hosted.sweep();
  expect(hostedRowCount(database.db)).toBe(0);
  const overflow = await mint(hosted, principal, "overflow");
  expect(hosted.gateCount).toBe(0);
  await hosted.end(principal, overflow);
  expect(hostedRowCount(database.db)).toBe(0);
});

test("the session cap counts per authContext: another client of the same user has its own share (#1690 §2)", async () => {
  await roomy({ global: 8, perContext: 2 });
  const other: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  for (let i = 0; i < 2; i++) await mint(hosted, principal, `mine-${i}`);
  await expect(mint(hosted, principal, "mine-2")).rejects.toHaveProperty("code", "bad_request");
  for (let i = 0; i < 2; i++) await mint(hosted, other, `other-${i}`);
  await expect(mint(hosted, other, "other-2")).rejects.toHaveProperty("code", "bad_request");
  expect(await database.repo.hosted.counts(database.repo.read, authContext(principal))).toEqual({ total: 4, context: 2 });
});

test("child quota refusal leaves lease and graph unchanged; ending a child frees capacity", async () => {
  const root = await mint(hosted, principal, "be");
  const children: Minted[] = [];
  for (let i = 0; i < hosted.limits.children; i++) children.push(await child(hosted, principal, root, `child-${i}`));
  const lease = await delivery.open(principal, root);
  const counted = refusalCount("hosted_child");
  await expect(hosted.register(principal, root, "overflow")).rejects.toHaveProperty("code", "bad_request");
  expect(refusalCount("hosted_child")).toBe(counted + 1);
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(1 + hosted.limits.children);
  expect(delivery.describe(principal, root, lease.capability, { row: await database.repo.hosted.get(database.repo.read, root.id) }).capability).toBe(lease.capability);
  await hosted.end(principal, children[0]!);
  await hosted.register(principal, root, "overflow");
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(1 + hosted.limits.children);
  expect(hosted.gateCount).toBe(0);
});

test("global quota applies across users transactionally without creating an overflow ownership", async () => {
  const templateRoot = await mint(hosted, principal, "template");
  const template = (await database.repo.hosted.all(database.repo.read))[0]!;
  await hosted.end(principal, templateRoot);
  await seed(database.repo, async tx => {
    for (let userIndex = 0; userIndex < hosted.limits.global / hosted.limits.context; userIndex++) {
      const user = await database.repo.users.upsertByEmail(tx, `user${userIndex}@example.com`, null);
      for (let i = 0; i < hosted.limits.context; i++) {
        const id = `seed-${userIndex}-${i}`;
        const ownership = await database.repo.hosted.start(tx, id, user.id, OPENCODE_CLIENT, now);
        await database.repo.hosted.insert(tx, { ...template, session_id: id, ownership_id: ownership, user_id: user.id });
      }
    }
  });
  await expect(mint(hosted, principal, "overflow")).rejects.toHaveProperty("code", "bad_request");
  expect(await database.repo.hosted.all(database.repo.read)).toHaveLength(hosted.limits.global);
  expect(hosted.gateCount).toBe(0);
});

test("queued readers and writers retain one gate through retirement", async () => {
  const lock = hosted.gate("ordered");
  let release!: () => void, entered = false;
  const held = lock.call(async () => { entered = true; await new Promise<void>(resolve => { release = resolve; }); });
  expect(entered).toBe(true);
  const order: string[] = [];
  const writer = hosted.gate("ordered").bind(async () => { order.push("writer"); });
  const reader = hosted.gate("ordered").call(async () => { order.push("reader"); });
  expect(hosted.gateCount).toBe(1);
  release(); await Promise.all([held, writer, reader]);
  expect(order).toEqual(["writer", "reader"]);
  expect(hosted.gateCount).toBe(0);
  const root = await mint(hosted, principal, "fe");
  await hosted.whoami(principal, root);
  await hosted.whoami(principal, await child(hosted, principal, root, "child"));
  expect(hosted.gateCount).toBe(0);
});

test("the authenticated client selects the harness", async () => {
  const oauth = createOAuthServer(database.repo, { store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: "https://grayboard.example.com", messageRetentionDays: 90, auditRetentionDays: 90, devAuth: false, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES, oauthClients: [
    { clientId: "broker", name: "Broker", redirectUris: ["http://127.0.0.1/callback"], scopes: ["grayboard:tools", "grayboard:delivery"], tokenEndpointAuthMethod: "none", sessionSource: true },
    { clientId: "plain", name: "Plain", redirectUris: ["http://127.0.0.1/callback"], scopes: ["grayboard:tools", "grayboard:delivery"], tokenEndpointAuthMethod: "none" },
  ] });
  try {
    const authenticate = async (clientId: string) => {
      const issued = await issueOAuth(database.repo, oauth.resource, "you@example.com", ["grayboard:tools", "grayboard:delivery"], now, clientId);
      const p = await oauth.authenticate(new Request(oauth.resource, { headers: { Authorization: `Bearer ${issued.token}` } }));
      if (p instanceof Response) throw new Error("fixture authorization failed");
      return p;
    };
    const [broker, opencode, plain, cimd, ...builtins] = await Promise.all(["broker", OPENCODE_CLIENT, "plain", "https://client.example/client.json", ...BUILTIN_CLIENT_IDS].map(authenticate));
    expect([broker, opencode, plain, cimd].map(p => p!.clientId)).toEqual(["broker", OPENCODE_CLIENT, "plain", "https://client.example/client.json"]);
    // Each session carries its client's harness label (#429), its children too; a built-in's is its label, not its client ID.
    const brokerRoot = await mint(hosted, broker!, "broker-run");
    const brokerChild = await child(hosted, broker!, brokerRoot, "broker-child");
    const opencodeRoot = await mint(hosted, opencode!, "oc-run");
    const harness = (id: string) => database.db.query<{ harness: string }, [string]>("SELECT harness FROM ids WHERE id = ?").get(id)?.harness;
    expect([harness(brokerRoot.id), harness(brokerChild.id), harness(opencodeRoot.id)]).toEqual(["broker", "broker", "opencode"]);
    const roots: string[] = [];
    for (const p of builtins) roots.push((await mint(hosted, p, `${p.clientId}-run`)).id);
    expect(new Set(roots).size).toBe(BUILTIN_CLIENT_IDS.length);
    expect(roots.map(harness)).toEqual(["pi", "omp", "claude-code"]);
  } finally { oauth.close(); }
});

test("a declared delivery is parsed strictly (#429, #1690 §3)", () => {
  for (const value of [{ mode: "push", source: "grayboard" }, { mode: "poll", source: "0" + "a:._-".repeat(12) + "abc" }] as const) expect(DELIVERY.parse(value)).toEqual(value);
  for (const value of [null, "push", [], {}, { mode: "push" }, { source: "grayboard" }, { mode: "stream", source: "grayboard" }, { mode: "PUSH", source: "grayboard" },
    { mode: "push", source: "" }, { mode: "push", source: "Grayboard" }, { mode: "push", source: "-grayboard" }, { mode: "push", source: "a".repeat(65) }, { mode: "push", source: "gray board" },
    { mode: "push", source: 'x"y' }, { mode: "push", source: 7 }, { mode: "push", source: "grayboard", extra: true }]) {
    expect(DELIVERY.safeParse(value).success, JSON.stringify(value)).toBe(false);
  }
});

test("a bind result follows the declared delivery: push has no lease note, poll has no channel lines and says to check, absent points at delivery_open", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  // Every session is told what other_user and ungranted mean (security audit F-10): a poll session's reads carry them too (#825).
  const general = (_source: string | null) => () => [OTHER_USER_NOTE];
  // A minting bind's text names its handle first (#1690 §2); a rebind's has none.
  const expected = (name: string, handle: string | undefined, source: string | null, notes: string[]) => [`Bound to "${name}"; the instructions' note that this session has no bus name no longer applies.`, ...(handle ? [`Your session handle is ${handle}; pass it as "session" to every tool.`] : []), ...notes, ...boundInstructions(name, source, true, general(source), [])].join(" ");
  const cases = [
    ["push-run", { mode: "push", source: "grayboard-pi" }, "grayboard-pi", []],
    ["poll-run", { mode: "poll", source: "grayboard-pi" }, null, ["No pushes reach this session; check dm_inbox and board_read yourself."]],
    ["absent-run", undefined, DEFAULT_CHANNEL_SOURCE, [`No delivery lease is open for this session, so DMs to "absent-run" wait until the client opens one (delivery_open).`]],
  ] as const;
  const texts: Record<string, string> = {}, sessions: Record<string, Minted> = {};
  for (const [name, declared, source, notes] of cases) {
    const minted = await hosted.bind(generic, UNBOUND, { name, create: true });
    const handle = minted.structuredContent.session!;
    const ctx = sessions[name] = await resolved(hosted, generic, handle);
    // A delivery is declared after the minting bind (session_update), so a declared root's first hold is bound again.
    let result = minted;
    if (declared) {
      await hosted.update(generic, ctx, { delivery: declared });
      await hosted.unbind(generic, ctx, { name });
      result = await hosted.bind(generic, ctx, { name });
    }
    texts[name] = result.content[0]!.text;
    expect(texts[name]).toBe(expected(name, declared ? undefined : handle, source, [...notes]));
    expect(result.structuredContent.instructions).toEqual(boundInstructions(name, source, true, general(source), []));
  }
  expect(texts["push-run"]).toContain(`<channel source="grayboard-pi" message_id="..."`);
  expect(texts["absent-run"]).toContain(`<channel source="grayboard" message_id="..."`);
  // A poll session's bind result reads as its `initialize` text does: no channel lines.
  for (const line of ["<channel", "Pushes don't survive /clear", "delivery_open"]) expect(texts["poll-run"]).not.toContain(line);
  for (const name of ["push-run", "absent-run", "poll-run"]) expect(texts[name]).toContain(OTHER_USER_NOTE);
  for (const line of COORDINATION_INSTRUCTIONS) expect(texts["poll-run"]).toContain(line);
  // Unbind's result under a remaining name carries the same general lines, the other_user line included.
  for (const [name] of cases) {
    const ctx = sessions[name]!;
    await hosted.bind(generic, ctx, { name: `${name}-2`, create: true });
    const released = await hosted.unbind(generic, ctx, { name });
    const text = (released.structuredContent as { instructions: string[] }).instructions.join(" ");
    expect(text).toContain(OTHER_USER_NOTE);
  }
});

test("unbound context cannot write or implicitly create names", async () => {
  await expect(hosted.run(principal, UNBOUND, "dm_send", () => true)).rejects.toHaveProperty("code", "unbound");
  await expect(hosted.bind(principal, UNBOUND, { name: "fe" })).rejects.toHaveProperty("code", "identity_unknown");
  // A context the exchange refused (an invalid handle) mints nothing, even for a bind.
  await expect(hosted.bind(principal, { missing: "unknown", refusal: new ApplicationError("session_unknown", "unknown session") }, { name: "fe", create: true })).rejects.toHaveProperty("code", "session_unknown");
  expect(hostedRowCount(database.db)).toBe(0);
  expect((await database.repo.aliases.listForScope(database.repo.read, "person", principal.authed.user_email))).toEqual([]);
});

test("two contexts execute tools under distinct bound identities", async () => {
  const one = await mint(hosted, principal, "fe");
  const two = await mint(hosted, principal, "be");
  const identities = await Promise.all([one, two].map(ctx => hosted.run(principal, ctx, "dm_history", session => session.identityFull)));
  expect(identities).toEqual(["you@example.com/fe", "you@example.com/be"]);
});

test("a hosted bind refused for a live holder leaves its refused binding row (the row survives the rolled-back transaction)", async () => {
  const one = await mint(hosted, principal, "fe");
  await delivery.open(principal, one);
  const two = await mint(hosted, principal, "be");
  await expect(hosted.bind(principal, two, { name: "fe" })).rejects.toHaveProperty("code", "alias_held");
  expect(database.db.prepare("SELECT name, event FROM binding_events WHERE session_id = ? AND event = 'refused'").all(two.id)).toEqual([{ name: "you@example.com/fe", event: "refused" }]);
});

test("a second bind adds a hold, keeps ownership, children and the first hold's claims, and fences old delivery", async () => {
  const root = await mint(hosted, principal, "fe");
  const sub = await child(hosted, principal, root, "child");
  const before = await hosted.whoami(principal, root);
  const lease = await delivery.open(principal, root);
  await seed(database.repo, () => claim(database.db, "you@example.com/fe", "ticket:ENG-142"));
  await seed(database.repo, () => {
    database.db.prepare("UPDATE ids SET status = ?, status_at = ? WHERE id = ?").run("reviewing", now, root.id);
    database.db.prepare("UPDATE aliases SET queue_off = 1 WHERE address = ?").run("you@example.com/fe");
  });
  await hosted.bind(principal, root, { name: "be", create: true });
  expect(database.db.prepare("SELECT status, status_at FROM ids WHERE id = ?").get(root.id)).toEqual({ status: "reviewing", status_at: now });
  expect(database.db.prepare("SELECT queue_off FROM aliases WHERE address = ?").get("you@example.com/fe")).toEqual({ queue_off: 1 });
  expect(database.db.prepare("SELECT queue_off FROM aliases WHERE address = ?").get("you@example.com/be")).toEqual({ queue_off: null });
  expect(listClaims(database.db)).toMatchObject([{ key: "ticket:ENG-142", holder: "you@example.com/fe" }]);
  expect(await hosted.whoami(principal, sub)).toMatchObject({ primary: "you@example.com/fe", held: ["you@example.com/fe", "you@example.com/be"], ownership: before.ownership, child: true });
  await expect(delivery.receipt(principal, root, lease.capability, [])).rejects.toHaveProperty("code", "not_found");
  expect(delivery.activeLeaseCount).toBe(0);
});

test("children cannot bind or own delivery, and child end leaves root", async () => {
  const root = await mint(hosted, principal, "fe");
  const sub = await child(hosted, principal, root, "child");
  await expect(hosted.bind(principal, sub, { name: "be", create: true })).rejects.toHaveProperty("code", "child_session");
  await expect(delivery.open(principal, sub)).rejects.toHaveProperty("code", "child_session");
  await hosted.end(principal, sub);
  expect(await hosted.whoami(principal, root)).toHaveProperty("primary", "you@example.com/fe");
  // An ended child's handle never revives (#1690 §4).
  await expect(hosted.whoami(principal, sub)).rejects.toHaveProperty("code", "session_ended");
  await expect(hosted.resolve(principal, sub.session, "whoami")).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: sub.id, reason: "closed" } } });
});

// #523: the root's inbox is its own; a child neither lists nor acks it, while the
// root's dm_inbox, dm_ack and a child's explicit reads go on as before.
test("a child's dm_inbox, dm_ack and board_subscribe are refused child_session; its dm_history and dm_thread aren't", async () => {
  const root = await mint(hosted, principal, "fe");
  const peer = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  const sent = await hosted.run(principal, peer, "dm_send", (s, tx) => application.send(tx, s, "you@example.com/fe", "owed by the root"));
  const message = `${sub.id} is a subagent of you@example.com/fe; its root owns this inbox. dm_thread a thread you wrote to see its replies.`;
  await expect(hosted.run(principal, sub, "dm_inbox", (s, tx) => application.inbox(tx, s))).rejects.toMatchObject({ code: "child_session", message });
  await expect(hosted.run(principal, sub, "dm_ack", (s, tx) => application.acknowledgeDm(tx, s, sent.message_id))).rejects.toMatchObject({ code: "child_session", message });
  await hosted.run(principal, peer, "board_create", (s, tx) => application.call(tx, s, "board_create", { name: "e2e", purpose: "test" }));
  const subs = { code: "child_session", message: `${sub.id} is a subagent of you@example.com/fe; its root owns its board subscriptions and thread mutes. board_read reads a board without marking anything read.` };
  await expect(hosted.run(principal, sub, "board_subscribe", (s, tx) => application.call(tx, s, "board_subscribe", { board: "e2e", mode: "push" }))).rejects.toMatchObject(subs);
  await expect(hosted.run(principal, sub, "board_subscribe", (s, tx) => application.call(tx, s, "board_subscribe", { board: "e2e", mode: "off", thread: 1 }))).rejects.toMatchObject(subs);
  expect(database.db.query("SELECT COUNT(*) AS n FROM subscriptions WHERE board = 'e2e' AND handle = 'you@example.com/fe'").get()).toEqual({ n: 0 });
  expect((await hosted.run(principal, sub, "dm_history", (s, tx) => application.history(tx, s))).map((m) => m.id)).toEqual([sent.message_id]);
  expect((await hosted.run(principal, sub, "dm_thread", (s, tx) => application.thread(tx, s, sent.message_id))).map((m) => m.id)).toEqual([sent.message_id]);
  // The root's inbox still owes it, and the root's own ack settles it.
  expect((await hosted.run(principal, root, "dm_inbox", (s, tx) => application.inbox(tx, s))).unanswered.map((m) => m.id)).toEqual([sent.message_id]);
  await hosted.run(principal, root, "dm_ack", (s, tx) => application.acknowledgeDm(tx, s, sent.message_id));
  expect((await hosted.run(principal, root, "dm_inbox", (s, tx) => application.inbox(tx, s))).unanswered).toEqual([]);
});

// #523 audit 2: under a root with no name (its last one unbound), a child is offered no names to
// bind, and its write is refused naming the root, not with "bind a name first".
test("a child of an unbound root gets no bind candidates, and its write is refused naming its root", async () => {
  const root = await mint(hosted, principal, "fe");
  const sub = await child(hosted, principal, root, "child");
  await hosted.unbind(principal, root, { name: "fe" });
  const who = await hosted.whoami(principal, sub);
  expect(who).toMatchObject({ id: sub.id, root: root.id, child: true, unbound: true });
  expect(who).not.toHaveProperty("candidates");
  expect(await hosted.whoami(principal, root)).toHaveProperty("candidates");
  await expect(hosted.run(principal, sub, "dm_send", (s, tx) => application.send(tx, s, "you@example.com/be", "x")))
    .rejects.toMatchObject({ code: "unbound", message: `unbound; this session is a subagent of ${root.id}, which has no bus name yet. Its writes work once ${root.id} binds one; binding is the root's.` });
  const other = await mint(hosted, principal, "other");
  await hosted.unbind(principal, other, { name: "other" });
  await expect(hosted.run(principal, other, "dm_send", (s, tx) => application.send(tx, s, "you@example.com/be", "x")))
    .rejects.toMatchObject({ code: "unbound", message: "unbound; bind a name first, or have this session's root register it as a child (session_register)" });
});

// #523 audit 6: a child's delegation audit rows name it under `child`, beside the routing `via`; a root's name none.
test("a child's delegate request and refusal are audited naming the child; the root's name none", async () => {
  const root = await mint(hosted, principal, "fe");
  const peer = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  const ask = { persona: "a reviewer", task: "review", to: "be" };
  await expect(hosted.run(principal, sub, "delegate", (s, tx) => application.delegate(tx, s, ask))).rejects.toThrow("isn't a launcher session");
  await expect(hosted.run(principal, root, "delegate", (s, tx) => application.delegate(tx, s, { ...ask, task: "the root's own" }))).rejects.toThrow("isn't a launcher session");
  const rows = (database.db.query("SELECT actor, target, detail FROM access_log WHERE action = 'delegation.refused' ORDER BY rowid").all() as { actor: string; target: string; detail: string }[])
    .map((r) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
  expect(rows.map((r) => [r.actor, r.target, r.detail.to, r.detail.child])).toEqual([
    ["you@example.com", "you@example.com/fe", "be", sub.id],
    ["you@example.com", "you@example.com/fe", "be", undefined],
  ]);
  // be declares itself a launcher and goes live: the child's request lands, audited naming it.
  await hosted.update(principal, peer, { launcher: true });
  await delivery.open(principal, peer);
  const sent = await hosted.run(principal, sub, "delegate", (s, tx) => application.delegate(tx, s, { ...ask, task: "now a launcher" }));
  const requested = database.db.query("SELECT actor, target, detail FROM access_log WHERE action = 'delegation.requested'").all() as { actor: string; target: string; detail: string }[];
  expect(requested.map((r) => ({ ...r, detail: JSON.parse(r.detail) }))).toEqual([
    { actor: "you@example.com", target: "you@example.com/be", detail: { requester: "you@example.com/fe", via: "explicit", message_id: sent.message_id, child: sub.id } },
  ]);
});

test("registration rejects invalid ownership graphs without moving an existing child", async () => {
  const root = await mint(hosted, principal, "fe");
  const sub = await child(hosted, principal, root, "child");
  await expect(hosted.register(principal, sub, "grandchild")).rejects.toHaveProperty("code", "root_is_child");
  await expect(hosted.register(principal, UNBOUND, "grandchild")).rejects.toHaveProperty("code", "unbound");
  // A root must hold a name before it registers a child (#1690 §4).
  const other = await mint(hosted, principal, "be");
  await hosted.unbind(principal, other, { name: "be" });
  await expect(hosted.register(principal, other, "grandchild")).rejects.toHaveProperty("code", "unbound");
  for (const bad of ["", "x".repeat(10_000)]) await expect(hosted.register(principal, root, bad)).rejects.toHaveProperty("code", "invalid_registration");
  await expect(hosted.end(principal, sub, root.id)).rejects.toHaveProperty("code", "child_session");
  expect(await hosted.whoami(principal, sub)).toMatchObject({ primary: "you@example.com/fe", child: true });
  // A handle names its session only to its own authContext: another user's, or another client's, is unknown.
  const foreign = await seed(database.repo, tx => database.repo.users.upsertByEmail(tx, "peer@example.com", null));
  const outsider = { ...principal, authed: { user_id: foreign.id, user_email: foreign.email, kind: "user" as const, session_id: 0 } };
  await expect(hosted.resolve(outsider, root.session, "whoami")).rejects.toHaveProperty("code", "session_unknown");
  await mint(hosted, outsider, "fe");
  expect(await hosted.whoami(principal, root)).toHaveProperty("primary", "you@example.com/fe");
  const wrongClient = { ...principal, clientId: "https://other.example/client.json" };
  await expect(hosted.resolve(wrongClient, root.session, "whoami")).rejects.toHaveProperty("code", "session_unknown");
});

// #1690 §14 test 16 (principle 13): validating a presented live handle is one indexed read, a root's or a child's,
// however many sessions the grant drives; only a handle's first presentation adds its one write.
test("#1690 §2: a call's handle validation is one query", async () => {
  await roomy();
  const root = await mint(hosted, principal, "fe");
  const kid = await child(hosted, principal, root, "kid");
  // One grant driving 200 sessions: the lookup is by the handle's hash, so the fleet's size doesn't enter it.
  const fleet: Minted[] = [];
  for (let i = 0; i < 200; i++) fleet.push(await mint(hosted, principal, `fleet-${i}`));
  const sample = [root, kid, fleet[0]!, fleet[199]!];
  for (const s of sample) await hosted.resolve(principal, s.session, "whoami");
  const sql: string[] = [];
  const query = Database.prototype.query;
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: InstanceType<typeof Database>, text: string) { sql.push(text); return query.call(this, text); } as typeof query);
  try {
    for (const s of sample) {
      sql.length = 0;
      expect(await hosted.resolve(principal, s.session, "whoami")).toMatchObject({ id: s.id });
      expect(sql).toHaveLength(1);
    }
  } finally { spy.mockRestore(); }
});

test("#1690 §2: any call under another writable grant attaches the ownership, audited once per grant pair per window", async () => {
  const root = await mint(hosted, principal, "fe");
  const kid = await child(hosted, principal, root, "kid");
  await delivery.open(principal, root);
  const second = { ...principal, grantId: "G2" };
  const grants = async () => (await database.repo.hosted.all(database.repo.read)).map(r => r.grant_id);
  // A plain call, from the child: the root and its child move together, and the open lease closes.
  await hosted.run(second, kid, "peer_status", () => true);
  expect(await grants()).toEqual(["G2", "G2"]);
  expect(delivery.activeLeaseCount).toBe(0);
  expect(childAudits("hosted.grant_attached")).toEqual([{ target: root.id, from: "G1", to: "G2", client_id: OPENCODE_CLIENT, ownership: (await hosted.readRow(root.id))!.ownership_id }]);
  expect(childAudits("hosted.lease_closed").map(a => a.reason)).toEqual(["reattached"]);
  // Back and forth inside the window: each pair is audited once, every move still lands.
  await hosted.run(principal, root, "peer_status", () => true);
  await hosted.run(second, root, "peer_status", () => true);
  await hosted.run(principal, root, "peer_status", () => true);
  expect(await grants()).toEqual(["G1", "G1"]);
  expect(childAudits("hosted.grant_attached").map(a => `${a.from}>${a.to}`)).toEqual(["G1>G2", "G2>G1"]);
  // Past the window the next move is audited again.
  now += 10_001;
  await hosted.run(second, root, "peer_status", () => true);
  expect(childAudits("hosted.grant_attached").map(a => `${a.from}>${a.to}`)).toEqual(["G1>G2", "G2>G1", "G1>G2"]);
  // The gate attaches with its touch, before the tool runs: a refused tool leaves the attach in place.
  await expect(hosted.bind(principal, root, { name: "missing" })).rejects.toHaveProperty("code", "identity_unknown");
  expect(await grants()).toEqual(["G1", "G1"]);
});

test("durable lease deadline expires once without a contender", async () => {
  const root = await mint(hosted, principal, "fe");
  await hosted.register(principal, root, "child");
  await delivery.open(principal, root);
  now += 30_001;
  await hosted.sweep(); await hosted.sweep();
  expect(delivery.activeLeaseCount).toBe(0);
  expect(hostedRowCount(database.db)).toBe(0);
});

async function paused<T>(point: string, start: () => Promise<T>, overlap: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "gb-hosted-pause-"));
  const file = join(dir, "release");
  const oldPoint = process.env.BUS_TEST_PAUSE, oldFile = process.env.BUS_TEST_PAUSE_FILE;
  let hit!: () => void;
  const reached = new Promise<void>(resolve => { hit = resolve; });
  const log = spyOn(console, "error").mockImplementation((message: unknown) => {
    if (message === `[grayboard] test pause hit: ${point}`) hit();
  });
  process.env.BUS_TEST_PAUSE = point; process.env.BUS_TEST_PAUSE_FILE = file;
  const operation = start();
  try {
    await reached;
    await overlap();
    writeFileSync(file, "release");
    return await operation;
  } finally {
    writeFileSync(file, "release");
    await operation.catch(() => {});
    if (oldPoint === undefined) delete process.env.BUS_TEST_PAUSE; else process.env.BUS_TEST_PAUSE = oldPoint;
    if (oldFile === undefined) delete process.env.BUS_TEST_PAUSE_FILE; else process.env.BUS_TEST_PAUSE_FILE = oldFile;
    log.mockRestore(); rmSync(dir, { recursive: true, force: true });
  }
}

test("pending holds the reader gate while rebind waits; stale receipt cannot move the old cursor", async () => {
  const root = await mint(hosted, principal, "fe");
  const lease = await delivery.open(principal, root);
  const sender = new AppSession(application, database.repo, principal.authed, "sender", { push: false });
  await sender.connect();
  await sender.send("you@example.com/fe", "old mailbox");
  let binding!: ReturnType<typeof hosted.bind>, finished = false;
  const issued = await paused("hosted:pending:in-gate", () => delivery.pending(principal, root, lease.capability), async () => {
    binding = hosted.bind(principal, root, { name: "be", create: true }).then(value => { finished = true; return value; });
    await Promise.resolve(); await Promise.resolve();
    expect(finished).toBe(false);
    // The sender holds its own name now that no session is tools-only (#1690 §3); the root's are fe's alone.
    expect((await application.holdsByOwner(database.repo.read)).get(root.id)).toEqual(["you@example.com/fe"]);
  });
  await binding;
  expect(issued).toHaveLength(1);
  await expect(delivery.receipt(principal, root, lease.capability, issued.map(item => item.id))).rejects.toHaveProperty("code", "not_found");
  expect(await database.repo.cursors.directFor(database.repo.read, "you@example.com/fe")).toBe(0);
  await expect(delivery.renew(principal, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
  await expect(delivery.release(principal, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
});

// #1473: a lease that pulled an item before its root unbound the item's name can neither pull again nor receipt it, so
// a stale lease never credits or repushes a name it lost; the item stays undelivered for whoever holds the name next.
test("after an unbind, the old lease's pull and its receipt of the pulled item are both refused; the cursor stays (#1473)", async () => {
  const root = await mint(hosted, principal, "fe");
  await hosted.bind(principal, root, { name: "be", create: true });
  const lease = await delivery.open(principal, root);
  const sender = new AppSession(application, database.repo, principal.authed, "sender", { push: false });
  await sender.connect();
  await sender.send("you@example.com/fe", "to fe");
  const issued = await delivery.pending(principal, root, lease.capability);
  expect(issued).toHaveLength(1);
  await hosted.unbind(principal, root, { name: "fe" });
  await expect(delivery.pending(principal, root, lease.capability)).rejects.toHaveProperty("code", "not_found");
  await expect(delivery.receipt(principal, root, lease.capability, issued.map(item => item.id))).rejects.toHaveProperty("code", "not_found");
  expect(await database.repo.cursors.directFor(database.repo.read, "you@example.com/fe")).toBe(0);
});

test("tool reader gate excludes rebind and revoke during its pause prevents the write", async () => {
  const root = await mint(hosted, principal, "fe");
  let wrote = false;
  const operation = paused("hosted:tool:in-gate", () => hosted.run(principal, root, "dm_send", () => { wrote = true; }), async () => { authorized = false; });
  await expect(operation).rejects.toHaveProperty("code", "unauthenticated");
  expect(wrote).toBe(false);
});

// #1535: a request-entry body whose request aborts while it waits in the write queue is skipped. The tool call is held
// past its gate (`hosted:tool:in-gate`), the queue is then held, and the request aborts once the tool body queues:
// the call rejects RequestAbortedError before the holder releases, the tool never ran and wrote no `hosted.write` row,
// and the end-of-call touch, which the aborted request queues after, still commits.
test("an aborted tool call's queued body is skipped; its end-of-call touch still runs (#1535)", async () => {
  const root = await mint(hosted, principal, "fe");
  const id = root.id;
  const q = queueFor(database.db);
  const writes = () => (database.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.write'").get() as { n: number }).n;
  const before = writes();
  const ac = new AbortController();
  let wrote = false, release!: () => void, holder!: Promise<void>, rejectedWhileHeld = false;
  const call = paused("hosted:tool:in-gate", () => hosted.run(principal, root, "dm_send", () => { wrote = true; }, undefined, undefined, ac.signal), async () => {
    holder = q.run(() => new Promise<void>(r => { release = r; }));
    // Past the touch window, so the end-of-call touch writes.
    now += 10_000;
    void until(() => q.waitingAt("tool") === 1, 5000, "the tool body to queue behind the holder").then(async () => {
      ac.abort();
      // The tool body's caller rejects on the abort, while the holder still holds: the gate's finally then queues the
      // end-of-call touch behind the holder, and the skipped body leaves the queue.
      await until(() => q.waitingAt("touch") > 0, 5000, "the end-of-call touch to queue behind the holder");
      rejectedWhileHeld = q.held && q.waitingAt("tool") === 0;
      release();
    });
  });
  await expect(call).rejects.toBeInstanceOf(RequestAbortedError);
  await holder;
  expect(rejectedWhileHeld).toBe(true);
  expect(wrote).toBe(false);
  expect(writes()).toBe(before);
  await until(async () => (await database.repo.hosted.get(database.repo.read, id))?.last_seen_at === now, 5000, "the end-of-call touch to commit");
});

// A minting bind's body, behind a held queue: skipped, so a new session's row is never created.
test("an aborted minting bind's queued body is skipped and creates no row (#1535)", async () => {
  const q = queueFor(database.db);
  let release!: () => void;
  const holder = q.run(() => new Promise<void>(r => { release = r; }));
  const rows = hostedRowCount(database.db);
  const ac = new AbortController();
  const call = hosted.bind(principal, UNBOUND, { name: "fresh", create: true }, ac.signal);
  const failed = call.catch(e => e);
  await until(() => q.waitingAt("owning") === 1, 5000, "the minting body to queue behind the holder");
  ac.abort();
  expect(await failed).toBeInstanceOf(RequestAbortedError);
  release();
  await holder;
  await database.repo.write(() => {});
  expect(hostedRowCount(database.db)).toBe(rows);
  // Without a signal the same bind creates its row.
  await mint(hosted, principal, "fresh");
  expect(hostedRowCount(database.db)).toBe(rows + 1);
});

// Bind and unbind (`owning`'s body, site "owning"), held past their gate at `hosted:owning:before-txn`, then queued
// behind a holder and aborted: each rejects RequestAbortedError and leaves the holds as they were. Mutation: owning's
// write without its signal (the bind holds, the unbind releases).
for (const op of ["bind", "unbind"] as const) test(`an aborted ${op}'s queued body is skipped and leaves the holds as they were (#1535)`, async () => {
  const root = await mint(hosted, principal, "fe");
  const q = queueFor(database.db);
  const ac = new AbortController();
  let release!: () => void, holder!: Promise<void>;
  const start = () => op === "bind"
    ? hosted.bind(principal, root, { name: "skipme", create: true }, ac.signal)
    : hosted.unbind(principal, root, { name: "fe" }, ac.signal);
  const call = paused("hosted:owning:before-txn", start, async () => {
    holder = q.run(() => new Promise<void>(r => { release = r; }));
    void until(() => q.waitingAt("owning") === 1, 5000, `the ${op} body to queue behind the holder`).then(() => ac.abort());
  });
  const failed = await call.then(() => undefined, (e: unknown) => e);
  release();
  await holder;
  expect(failed).toBeInstanceOf(RequestAbortedError);
  await database.repo.write(() => {});
  expect(await application.aliasHolderId(application.repo.read, "you@example.com/skipme")).toBeNull();
  expect(await application.aliasHolderId(application.repo.read, "you@example.com/fe")).not.toBeNull();
});

// A root that ends between session_register's gate and its body's root lock (`hosted:register:before-txn`) refuses
// the registration session_ended with the end's reason, not unbound: only bind and session_register mint a session
// (#1690 §2). Mutation: attach's missing-root refusal back to unbound.
test("a root ended between session_register's gate and its root lock refuses it session_ended (#1690 §2)", async () => {
  const root = await mint(hosted, principal, "fe");
  const call = paused("hosted:register:before-txn", () => hosted.register(principal, root, "kid"), async () => {
    await seed(database.repo, tx => tx.savepoint(sp => database.repo.hosted.end(sp, root.id, "closed", Date.now())));
  });
  await expect(call).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: root.id, reason: "closed" } } });
  expect(hostedRowCount(database.db)).toBe(0);
});

// A tool call reusing its exchange's verdict (`prior`): its keyed touch queued behind a holder and aborted rejects
// RequestAbortedError, without falling back to the full gate, and the tool never runs. Mutation: withPrior's write
// without its signal (the touch runs and the tool after it).
test("an aborted call's queued prior touch is skipped, with no fallback to the gate (#1535)", async () => {
  const root = await mint(hosted, principal, "fe");
  const verdict = (await hosted.snapshot(principal, root, false)).verdict;
  expect(verdict).toBeDefined();
  now += 10_000;
  const q = queueFor(database.db);
  let release!: () => void;
  const holder = q.run(() => new Promise<void>(r => { release = r; }));
  const ac = new AbortController();
  let ran = false;
  const call = hosted.run(principal, root, "whoami", () => { ran = true; }, undefined, verdict, ac.signal).then(() => undefined, (e: unknown) => e);
  try {
    await until(() => q.waitingAt("prior") === 1, 5000, "the prior touch to queue behind the holder");
    ac.abort();
    expect(await call).toBeInstanceOf(RequestAbortedError);
    expect(q.waitingAt("gate")).toBe(0);
  } finally { release(); }
  await holder;
  await database.repo.write(() => {});
  expect(ran).toBe(false);
});

test("bind publishes its new hold before the after-commit pause and the first hold's mail still reaches the root", async () => {
  const root = await mint(hosted, principal, "fe");
  const sender = new AppSession(application, database.repo, principal.authed, "sender", { push: false });
  await sender.connect();
  await paused("hosted:bind:after-commit", () => hosted.bind(principal, root, { name: "be", create: true }), async () => {
    await sender.send("you@example.com/fe", "not for be");
    expect(await application.aliasHolderId(application.repo.read, "you@example.com/fe")).not.toBeNull();
    expect(await application.aliasHolderId(application.repo.read, "you@example.com/be")).toBe(await application.aliasHolderId(application.repo.read, "you@example.com/fe"));
  });
  const lease = await delivery.open(principal, root);
  expect(await delivery.pending(principal, root, lease.capability)).toHaveLength(1);
});

// #1690 change note 13: a bind from the holder's own authContext takes its name `unconfirmed` only while the holder is
// unpresented and younger than a request deadline, the window a lost bind answer's retry lands in. Past it, the holder
// may be another agent of the same grant mid-turn: its name, claims and mail stay its own. Mutation: dropping the age
// bound takes the name in the second test.
const takeovers = () => database.db.prepare("SELECT target, detail FROM access_log WHERE action = 'hosted.name_taken'").all() as { target: string; detail: string }[];
const holderOf = (name: string) => application.aliasHolderId(application.repo.read, `you@example.com/${name}`);
test("#1690 note 13: a retried bind within the request deadline takes an unpresented holder's name unconfirmed", async () => {
  const lost = (await hosted.bind(principal, UNBOUND, { name: "fe", create: true })).structuredContent;
  now += REQUEST_DEADLINE_MS - 1;
  const retry = await mint(hosted, principal, "fe", { create: false });
  expect(await holderOf("fe")).toBe(retry.id);
  expect(takeovers().map(r => ({ target: r.target, ...JSON.parse(r.detail) }))).toEqual([{ target: retry.id, name: "you@example.com/fe", from: lost.id, to: retry.id, reason: "unconfirmed", client_id: OPENCODE_CLIENT }]);
  await expect(hosted.resolve(principal, lost.session!, "whoami")).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: lost.id, reason: "unconfirmed" } } });
});

test("#1690 note 13: a second agent's bind once the unpresented holder is a request deadline old is alias_held, and ends nothing", async () => {
  const first = (await hosted.bind(principal, UNBOUND, { name: "fe", create: true })).structuredContent;
  now += REQUEST_DEADLINE_MS;
  await expect(hosted.bind(principal, UNBOUND, { name: "fe" })).rejects.toHaveProperty("code", "alias_held");
  expect(await holderOf("fe")).toBe(first.id!);
  expect(takeovers()).toEqual([]);
  // The holder's first call, however late, finds its session and its name.
  expect(await resolved(hosted, principal, first.session!)).toMatchObject({ id: first.id });
});

test("#1690 note 13: a presented holder's name is alias_held to its own authContext at any age", async () => {
  const held = await mint(hosted, principal, "fe");
  for (const age of [0, REQUEST_DEADLINE_MS]) {
    now += age;
    await expect(hosted.bind(principal, UNBOUND, { name: "fe" })).rejects.toHaveProperty("code", "alias_held");
  }
  expect(await holderOf("fe")).toBe(held.id);
  expect(takeovers()).toEqual([]);
});

test("a hosted contender releases a never-leased hosted owner only after the idle window", async () => {
  // Rehomed from a WSS contender (#282): hello's idle-window release was removed with the socket; hosted.bind keeps it between two hosted roots.
  const root = await mint(hosted, principal, "fe");
  await expect(hosted.bind(principal, UNBOUND, { name: "fe" })).rejects.toHaveProperty("code", "alias_held");
  now += 900_001;
  const contender = await mint(hosted, principal, "fe", { create: false });
  expect((await database.repo.hosted.all(database.repo.read)).map(row => row.session_id)).toEqual([contender.id]);
});

test("a hosted root holds several names: bind adds, unbind releases one and promotes the oldest, the last leaves it owning but unbound (#451)", async () => {
  const at = (name: string) => `you@example.com/${name}`;
  const root = await mint(hosted, principal, "fe");
  for (const name of ["be", "ce"]) await hosted.bind(principal, root, { name, create: true });
  const first = await hosted.whoami(principal, root);
  expect(first).toMatchObject({ held: [at("fe"), at("be"), at("ce")], primary: at("fe") });
  // A repeated bind of a held name adds nothing and doesn't bump the generation.
  expect(await hosted.bind(principal, root, { name: "be" })).toMatchObject({ content: [{ text: 'already bound to "be"' }] });
  const gen = (await database.repo.hosted.get(database.repo.read, root.id))!.bind_gen;
  await hosted.bind(principal, root, { name: "be", where: "laptop" });
  expect(await database.repo.hosted.get(database.repo.read, root.id)).toMatchObject({ place: "laptop", bind_gen: gen });
  const released = await hosted.unbind(principal, root, { name: "fe" });
  expect(released.content[0]!.text).toContain('Released "fe"');
  expect(released.content[0]!.text).toContain('You now send as "be"');
  expect(await hosted.whoami(principal, root)).toMatchObject({ held: [at("be"), at("ce")], primary: at("be"), ownership: first.ownership });
  expect(await hosted.unbind(principal, root, { name: "fe" })).toMatchObject({ content: [{ text: 'not holding "fe"' }] });
  await hosted.unbind(principal, root, { name: "be" });
  await hosted.unbind(principal, root, { name: "ce" });
  expect((await application.holdsByOwner(database.repo.read)).size).toBe(0);
  const unbound = await hosted.whoami(principal, root);
  expect(unbound).toMatchObject({ held: [], ownership: first.ownership });
  await expect(hosted.run(principal, root, "dm_send", () => true)).rejects.toHaveProperty("code", "unbound");
  // The released names' mail still queues for their next holder.
  expect(await database.repo.aliases.find(database.repo.read, at("fe"))).toBeDefined();
});

const at = (name: string) => `you@example.com/${name}`;
test("ending a hosted root releases every hold in one transaction and audits each release (#451)", async () => {
  const root = await mint(hosted, principal, "fe");
  await hosted.bind(principal, root, { name: "be", create: true });
  expect((await application.holdsByOwner(database.repo.read)).size).toBe(1);
  await hosted.end(principal, root);
  expect((await application.holdsByOwner(database.repo.read)).size).toBe(0);
  expect(hostedRowCount(database.db)).toBe(0);
  expect(database.db.query("SELECT count(*) AS n FROM alias_holds").get()).toEqual({ n: 0 });
  // Another session can take either name at once.
  const other = await mint(hosted, principal, "be", { create: false });
  expect(await hosted.whoami(principal, other)).toMatchObject({ primary: at("be") });
});

test("a rate-limited hosted bind keeps its bind.rate_limited row after the transaction rolls back, and the streak's end is written once (#467)", async () => {
  const limited = createApplication(database.repo, { helloLimit: { burst: 1, perSec: 0.01 }, now: () => now });
  const service = createHostedSessions(limited, { now: () => now, isAuthorized: () => true }); await service.ready;
  const rows = (action: string) => (database.db.query("SELECT count(*) AS n FROM access_log WHERE action = ?").get(action) as { n: number }).n;
  try {
    const root = await mint(service, principal, "fe");
    await expect(service.bind(principal, root, { name: "be", create: true })).rejects.toHaveProperty("code", "rate_limited");
    expect(rows("bind.rate_limited")).toBe(1);
    // The bucket refills; the bind that ends the streak commits, so its row is written there and not again.
    now += 200_000;
    await mint(service, principal, "ops");
    expect(rows("bind.rate_limit_ended")).toBe(1);
    expect(service.refusalRowsLost).toBe(0);
  } finally { await service.close(); await limited.stopExpiry(); }
});

test("a refusal row whose write after the rollback fails is counted, and the refusal is still what the caller sees (#467)", async () => {
  const root = await mint(hosted, principal, "fe");
  const log = database.repo.bindings.log.bind(database.repo.bindings);
  const write = spyOn(database.repo.bindings, "log").mockImplementation(((h: Parameters<typeof log>[0], ...rest: unknown[]) => {
    if (rest[2] === "refused") throw new Error("disk full");
    return (log as (...a: unknown[]) => Promise<void>)(h, ...rest);
  }) as never);
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The reserved name, a policy refusal whose binding row is written after the rollback.
    await expect(hosted.bind(principal, root, { name: "human", create: true })).rejects.toHaveProperty("code", "forbidden");
    expect(hosted.refusalRowsLost).toBe(1);
    expect(quiet.mock.calls.some(([line]) => String(line).includes('"operation":"hosted.refusal_row"'))).toBe(true);
  } finally { write.mockRestore(); quiet.mockRestore(); }
});

test("refusal rows whose queued write fails as a whole are all counted lost, once (#961)", async () => {
  const store = database.repo.hosted;
  const { write } = store;
  let rows = 0;
  // flushQueued's body runs in a real transaction: each row fails on its own, then the whole write is refused, so a
  // row counted both ways would count twice.
  const writes = spyOn(store, "write").mockImplementation(((fn: (tx: unknown) => unknown, ...rest: unknown[]) => {
    if (!new Error().stack?.includes("flushQueued")) return (write as (...a: unknown[]) => unknown).call(store, fn, ...rest);
    return (write as (...a: unknown[]) => unknown).call(store, async (tx: Tx) => {
      // Each row's savepoint fails: flushQueued calls nothing else on its Tx.
      const failing = Object.create(tx, { savepoint: { value: async () => { rows++; throw new Error("row refused"); } } });
      await fn(failing);
      throw new Error("commit refused");
    });
  }) as typeof write);
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The reserved name, a policy refusal of a minting bind: its binding row, its decision row and its
    // hosted.bind_refused row (#1690 §2), three rows in one flush.
    await expect(hosted.bind(principal, UNBOUND, { name: "human", create: true })).rejects.toHaveProperty("code", "forbidden");
    expect(rows).toBe(3);
    expect(hosted.refusalRowsLost).toBe(3);
    expect(database.db.query("SELECT event FROM binding_events WHERE event = 'refused'").all()).toHaveLength(0);
    // One diagnostic per failed row, and one for the refused write.
    expect(quiet.mock.calls.filter(([line]) => String(line).includes('"operation":"hosted.refusal_row"'))).toHaveLength(4);
  } finally { writes.mockRestore(); quiet.mockRestore(); }
});

// #807 P3 B1b: mcp.ts bindingLive judges whether a root holds a name from its stamp, read with its generation, so
// every change to a hosted root's holds must move bind_gen (or end the row). Bind and unbind here; the revoke and the
// contender's end are pinned by the tests below and above ("revoking one hosted hold", "a hosted contender").
test("#807 P3 B1b: each hosted bind or unbind that changes a root's holds moves its generation; a no-op bind doesn't", async () => {
  const root = await mint(hosted, principal, "fe");
  const gen = async () => (await database.repo.hosted.get(database.repo.read, root.id))!.bind_gen;
  const g0 = await gen();
  await hosted.bind(principal, root, { name: "be", create: true });
  const g1 = await gen();
  expect(g1).toBeGreaterThan(g0);
  await hosted.bind(principal, root, { name: "be" });
  expect(await gen()).toBe(g1);
  await hosted.unbind(principal, root, { name: "be" });
  const g2 = await gen();
  expect(g2).toBeGreaterThan(g1);
  await hosted.unbind(principal, root, { name: "fe" });
  expect(await gen()).toBeGreaterThan(g2);
});

test("revoking one hosted hold releases only it, bumps the generation and closes the lease; the next whoami shows what is left (#451)", async () => {
  const team = await seed(database.repo, async (tx) => {
    const t = await database.repo.teams.create(tx, "ops", principal.authed.user_id);
    await database.repo.teams.addMember(tx, t.id, principal.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const root = await mint(hosted, principal, "fe");
  await hosted.bind(principal, root, { name: "ops/lead", create: true });
  const lease = await delivery.open(principal, root);
  const before = (await database.repo.hosted.get(database.repo.read, root.id))!;
  await seed(database.repo, (tx) => database.repo.teams.removeMember(tx, team.id, principal.authed.user_id, NO_MEMBER_AUTHORITY));
  await application.accessChanged(database.repo.read, principal.authed.user_email, "admin@example.com");
  const after = (await database.repo.hosted.get(database.repo.read, before.session_id))!;
  expect(after.bind_gen).toBeGreaterThan(before.bind_gen);
  expect(after.ownership_id).toBe(before.ownership_id);
  expect(delivery.activeLeaseCount).toBe(0); // closed by the revocation itself, before any hosted request could notice
  expect(await hosted.whoami(principal, root)).toMatchObject({ held: ["you@example.com/fe"], primary: "you@example.com/fe", ownership: before.ownership_id });
  expect(database.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'alias.revoked'").get()).toEqual({ n: 1 });
  await expect(delivery.receipt(principal, root, lease.capability, [])).rejects.toHaveProperty("code", "not_found");
});

test("an alias revoke issued while another body holds the write queue waits behind it, then revokes and closes the lease (#807 P1b-4b)", async () => {
  const team = await seed(database.repo, async (tx) => {
    const t = await database.repo.teams.create(tx, "ops", principal.authed.user_id);
    await database.repo.teams.addMember(tx, t.id, principal.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const root = await mint(hosted, principal, "ops/lead");
  await delivery.open(principal, root);
  const before = (await database.repo.hosted.get(database.repo.read, root.id))!;
  await seed(database.repo, (tx) => database.repo.teams.removeMember(tx, team.id, principal.authed.user_id, NO_MEMBER_AUTHORITY));
  let release!: () => void;
  const holder = queueFor(database.db).run(() => new Promise<void>(r => { release = r; }));
  const revoking = application.accessChanged(database.repo.read, principal.authed.user_email, "admin@example.com");
  expect((await database.repo.hosted.get(database.repo.read, before.session_id))!.bind_gen).toBe(before.bind_gen);
  expect(delivery.activeLeaseCount).toBe(1);
  release();
  await holder;
  await revoking;
  expect((await database.repo.hosted.get(database.repo.read, before.session_id))!.bind_gen).toBeGreaterThan(before.bind_gen);
  expect(delivery.activeLeaseCount).toBe(0);
  expect(database.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'alias.revoked'").get()).toEqual({ n: 1 });
});

test("one alias revoke that throws rolls back alone, audited alias.revoke_failed; the recheck's other revokes land (#807 P1b-4b)", async () => {
  const team = await seed(database.repo, async (tx) => {
    const t = await database.repo.teams.create(tx, "ops", principal.authed.user_id);
    await database.repo.teams.addMember(tx, t.id, principal.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const root = await mint(hosted, principal, "ops/lead");
  const other = await mint(hosted, principal, "ops/dev");
  const ids = [root.id, other.id];
  const before = await Promise.all(ids.map(async id => (await database.repo.hosted.get(database.repo.read, id))!.bind_gen));
  await seed(database.repo, (tx) => database.repo.teams.removeMember(tx, team.id, principal.authed.user_id, NO_MEMBER_AUTHORITY));
  const lose = database.repo.hosted.lose.bind(database.repo.hosted);
  let calls = 0;
  const spy = spyOn(database.repo.hosted, "lose").mockImplementation((...args) => { if (calls++ === 0) throw new Error("bad row"); return lose(...args); });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try { await application.accessChanged(database.repo.read, principal.authed.user_email, "admin@example.com"); }
  finally { spy.mockRestore(); error.mockRestore(); }
  const audits = (action: string) => database.db.query("SELECT target FROM access_log WHERE action = ?").all(action) as { target: string }[];
  expect(audits("alias.revoked")).toHaveLength(1);
  expect(audits("alias.revoke_failed")).toHaveLength(1);
  const bumped = await Promise.all(ids.map(async (id, i) => (await database.repo.hosted.get(database.repo.read, id))!.bind_gen > before[i]!));
  expect(bumped.filter(Boolean)).toHaveLength(1);
  // The failed use rolled back whole: its root still holds the alias it was to lose.
  const failedTarget = audits("alias.revoke_failed")[0]!.target;
  expect(aliasUser(database.db, failedTarget)).toBe(ids[bumped.indexOf(false)]!);
});

test("a hosted root holding two names sends as either with as:, its ID too, and is refused any other address (#454)", async () => {
  const root = await mint(hosted, principal, "fe");
  await hosted.bind(principal, root, { name: "be", create: true });
  const peer = await mint(hosted, principal, "peer");
  const id = root.id;
  const send = (as: string | undefined, body: string) => hosted.run(principal, root, "dm_send", (s, tx) => application.send(tx, s, "peer", body, as === undefined ? {} : { as }));
  await send(undefined, "primary");
  await send("be", "second");
  await send("you@example.com/fe", "full");
  await send(id, "by id");
  const senders = database.db.query("SELECT body, sender FROM messages WHERE body IN ('primary', 'second', 'full', 'by id') ORDER BY id").all();
  expect(senders).toEqual([
    { body: "primary", sender: "you@example.com/fe" },
    { body: "second", sender: "you@example.com/be" },
    { body: "full", sender: "you@example.com/fe" },
    { body: "by id", sender: id },
  ]);
  for (const other of ["peer", "you@example.com/qa"]) {
    await expect(send(other, "refused")).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("isn't one of this session's addresses") });
  }
  expect(database.db.query("SELECT count(*) AS n FROM messages WHERE body = 'refused'").get()).toEqual({ n: 0 });
});

test("a root whose last hold is revoked or unbound has no lease, so the sweep leaves it owning instead of expiring it (#451)", async () => {
  const team = await seed(database.repo, async (tx) => {
    const t = await database.repo.teams.create(tx, "ops", principal.authed.user_id);
    await database.repo.teams.addMember(tx, t.id, principal.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const revoked = await mint(hosted, principal, "ops/lead");
  await delivery.open(principal, revoked);
  const unbound = await mint(hosted, principal, "fe");
  await delivery.open(principal, unbound);
  await hosted.unbind(principal, unbound, { name: "fe" });
  await seed(database.repo, (tx) => database.repo.teams.removeMember(tx, team.id, principal.authed.user_id, NO_MEMBER_AUTHORITY));
  await application.accessChanged(database.repo.read, principal.authed.user_email, "admin@example.com");
  expect(delivery.activeLeaseCount).toBe(0);
  for (const c of [revoked, unbound]) expect(await rowOf(c)).toMatchObject({ lease_deadline: null });
  now += 300_000; // past any lease, short of the idle window
  await hosted.sweep();
  for (const c of [revoked, unbound]) expect(await rowOf(c)).toBeDefined();
});

test("session_update's model and effort are the session's latest: updated on a change, never cleared by absence, audited (#364, #1690 §3)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const root = await mint(hosted, generic, "facts");
  const facts = (id = root.id) => database.db.prepare("SELECT model, effort FROM ids WHERE id = ?").get(id);
  const changes = () => database.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action = 'id.facts_changed'").all().map(r => JSON.parse(r.detail));
  expect(facts()).toEqual({ model: null, effort: null });
  expect(await hosted.update(generic, root, { model: "claude-opus-5-5", effort: "high" })).toEqual({ ok: true });
  expect(facts()).toEqual({ model: "claude-opus-5-5", effort: "high" });
  // No facts, or one of them: the other keeps its value.
  await hosted.update(generic, root, {});
  await hosted.update(generic, root, { model: "claude-sonnet-5-5" });
  expect(facts()).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
  // An unchanged value writes nothing to audit; a change records before and after.
  await hosted.update(generic, root, { model: "claude-sonnet-5-5" });
  expect(changes()).toMatchObject([
    { before: { model: null, effort: null }, after: { model: "claude-opus-5-5", effort: "high" }, why: "update" },
    { before: { model: "claude-opus-5-5", effort: "high" }, after: { model: "claude-sonnet-5-5", effort: "high" }, why: "update" },
  ]);
  // A child reports its own (#1690 §3: model and effort aren't root-only).
  const sub = await child(hosted, generic, root, "facts-child");
  await hosted.update(generic, sub, { model: "claude-haiku-5" });
  expect(facts(sub.id)).toEqual({ model: "claude-haiku-5", effort: null });
  expect(facts()).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
  // A new session reports its own: an ID never recurs (#1690 §2), so the last one's facts are never its.
  await hosted.end(generic, root);
  const next = await mint(hosted, generic, "facts");
  expect(facts(next.id)).toEqual({ model: null, effort: null });
  expect(changes()).toHaveLength(3);
  // session_update names its session: without one it is refused unbound.
  await expect(hosted.update(generic, UNBOUND, { model: "m" })).rejects.toHaveProperty("code", "unbound");
});

test("an empty model or effort clears the stored one, audited once; an absent key keeps it (#558)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const root = await mint(hosted, generic, "facts-clear");
  const facts = (id = root.id) => database.db.prepare("SELECT model, effort FROM ids WHERE id = ?").get(id);
  const audit = (action: string) => database.db.query<{ detail: string }, [string, string]>("SELECT detail FROM access_log WHERE action = ? AND target = ?").all(action, root.id).map(r => JSON.parse(r.detail));
  // The minting bind registers no facts.
  expect(audit("id.registered")).toEqual([{ harness: expect.any(String) }]);
  // An empty effort beside a model stores none for it.
  await hosted.update(generic, root, { model: "claude-opus-5-5", effort: "" });
  expect(facts()).toEqual({ model: "claude-opus-5-5", effort: null });
  await hosted.update(generic, root, { effort: "high" });
  // Absent keeps it; empty clears it, once.
  await hosted.update(generic, root, {});
  expect(facts()).toEqual({ model: "claude-opus-5-5", effort: "high" });
  await hosted.update(generic, root, { effort: "" });
  expect(facts()).toEqual({ model: "claude-opus-5-5", effort: null });
  await hosted.update(generic, root, { effort: "" });
  expect(audit("id.facts_changed")).toEqual([
    { before: { model: null, effort: null }, after: { model: "claude-opus-5-5", effort: null }, why: "update" },
    { before: { model: "claude-opus-5-5", effort: null }, after: { model: "claude-opus-5-5", effort: "high" }, why: "update" },
    { before: { model: "claude-opus-5-5", effort: "high" }, after: { model: "claude-opus-5-5", effort: null }, why: "update" },
  ]);
});

test("a model's format characters and length are cut when stored (#364)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const root = await mint(hosted, generic, "facts-bad");
  await hosted.update(generic, root, { model: `a‮b⁦c‎​\n${"x".repeat(190)}` });
  const stored = (database.db.prepare("SELECT model FROM ids WHERE id = ?").get(root.id) as { model: string }).model;
  expect(stored).toMatch(/^abc x+$/);
  expect(stored.length).toBe(64);
});

test("cleanFact drops format characters before folding the line, and stores NFC, so match compares what a reader sees (#364)", () => {
  expect(cleanFact("a ‮ b")).toBe("a b");
  expect(cleanFact("x‏y؜﻿")).toBe("xy");
  expect(cleanFact("é")).toBe("é");
  expect(cleanFact("​")).toBeNull();
});

test("a subscriber whoami's suggested name is offered first among an unbound root's candidates while free, and only on that call (#443, #1690 §3)", async () => {
  const other = await mint(hosted, principal, "older");
  await hosted.unbind(principal, other, { name: "older" });
  const root = await mint(hosted, principal, "fe");
  await hosted.unbind(principal, root, { name: "fe" });
  const first = await hosted.whoami(principal, root, undefined, "grayboard-gb-aux");
  expect(first.candidates![0]).toEqual({ name: "grayboard-gb-aux", queued: 0, claims: 0, where: null, fresh: true, create: true, suggested: true });
  expect(first.candidates!.find(c => c.name === "older")).not.toHaveProperty("create");
  // Nothing is stored: a call without the suggestion offers none.
  expect((await hosted.whoami(principal, root)).candidates?.map(c => c.name)).not.toContain("grayboard-gb-aux");
  // While another session holds it, it isn't offered.
  await mint(hosted, principal, "grayboard-gb-aux");
  expect((await hosted.whoami(principal, root, undefined, "grayboard-gb-aux")).candidates?.map(c => c.name)).not.toContain("grayboard-gb-aux");
  // A child is offered no names, whatever it suggests: a child never binds.
  const bound = await mint(hosted, principal, "plain");
  const sub = await child(hosted, principal, bound, "suggest-child");
  expect(await hosted.whoami(principal, sub, undefined, "kid")).not.toHaveProperty("candidates");
});

test("session_update's launcher declaration is the ownership's: set by any root call and audited once, cleared and audited at its end, refused on a child and for a client that can't launch (#473, #520, #532, #1690 §3)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const flag = (id: string) => (database.db.prepare("SELECT launcher FROM ids WHERE id = ?").get(id) as { launcher: number }).launcher;
  const audited = () => database.db.query<{ target: string; detail: string }, []>("SELECT target, detail FROM access_log WHERE action = 'handle.launcher_set' ORDER BY id").all();
  const trail = () => audited().map(a => (JSON.parse(a.detail) as { on: boolean }).on);
  const root = await mint(hosted, generic, "lead");
  expect(flag(root.id)).toBe(0);
  await hosted.update(generic, root, { launcher: true });
  expect(flag(root.id)).toBe(1);
  expect(audited().map(a => ({ target: a.target, ...JSON.parse(a.detail) }))).toEqual([{ target: root.id, on: true, ownership: expect.any(Number), client_id: "grayboard-pi" }]);
  // The ownership's end clears it, audited `on: false` under the session with the user as actor (#532).
  await hosted.end(generic, root);
  expect(flag(root.id)).toBe(0);
  const cleared = database.db.query<{ actor: string; target: string; detail: string }, []>("SELECT actor, target, detail FROM access_log WHERE action = 'handle.launcher_set' ORDER BY rowid DESC LIMIT 1").get()!;
  expect({ actor: cleared.actor, target: cleared.target, ...JSON.parse(cleared.detail) }).toEqual({ actor: principal.authed.user_email, target: root.id, on: false, ownership: expect.any(Number), reason: "closed", client_id: "grayboard-pi" });
  // A session that declares nothing isn't one, and ends with no row.
  const plain = await mint(hosted, generic, "plain");
  expect(flag(plain.id)).toBe(0);
  await hosted.end(generic, plain);
  expect(trail()).toEqual([true, false]);
  // A later call turns it on, audited once; a repeat, `launcher: false` or a call that declares nothing changes nothing.
  const later = await mint(hosted, generic, "later");
  await hosted.update(generic, later, { launcher: false });
  expect(flag(later.id)).toBe(0);
  await hosted.update(generic, later, { launcher: true });
  await hosted.update(generic, later, { launcher: true });
  await hosted.update(generic, later, { model: "m" });
  expect(flag(later.id)).toBe(1);
  expect(trail()).toEqual([true, false, true]);
  // A child's declaration is refused: the root launches, not its subagent.
  const sub = await child(hosted, generic, later, "launcher-child");
  await expect(hosted.update(generic, sub, { launcher: true })).rejects.toHaveProperty("code", "child_session");
  expect(flag(sub.id)).toBe(0);
  // A third-party client's session can't declare one: a launcher attracts its principal's delegation requests.
  const thirdParty: OAuthPrincipal = { ...principal, clientId: "third-party" };
  const foreign = await mint(hosted, thirdParty, "tp");
  await expect(hosted.update(thirdParty, foreign, { launcher: true })).rejects.toHaveProperty("code", "forbidden");
  expect(flag(foreign.id)).toBe(0);
  expect(audited()).toHaveLength(3);
});

test("session_update's delivery is the root's: stored, audited only on a change, refused on a child, and it words the root's text (#429, #1690 §3)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const root = await mint(hosted, generic, "deliv");
  const stored = async () => { const r = (await rowOf(root))!; return { mode: r.delivery_mode, source: r.delivery_source }; };
  const declared = () => database.db.query<{ target: string; detail: string }, []>("SELECT target, detail FROM access_log WHERE action = 'hosted.delivery_declared' ORDER BY id").all().map(r => ({ target: r.target, ...JSON.parse(r.detail) }));
  expect(await stored()).toEqual({ mode: null, source: null });
  await hosted.update(generic, root, { delivery: { mode: "push", source: "grayboard-pi" } });
  expect(await stored()).toEqual({ mode: "push", source: "grayboard-pi" });
  // The same declaration again writes nothing; a change records before and after.
  await hosted.update(generic, root, { delivery: { mode: "push", source: "grayboard-pi" } });
  await hosted.update(generic, root, { delivery: { mode: "poll", source: "grayboard-pi" } });
  expect(declared()).toEqual([
    { target: root.id, ownership: expect.any(Number), client_id: "grayboard-pi", before: null, after: { mode: "push", source: "grayboard-pi" } },
    { target: root.id, ownership: expect.any(Number), client_id: "grayboard-pi", before: { mode: "push", source: "grayboard-pi" }, after: { mode: "poll", source: "grayboard-pi" } },
  ]);
  // The root's own text (whoami with a session) follows the stored delivery: a poll root gets no channel lines.
  const text = async () => (await hosted.whoami(generic, root, () => {})).instructions!;
  expect(await text()).toContain("No pushes reach this session");
  expect(await text()).not.toContain("<channel");
  await hosted.update(generic, root, { delivery: { mode: "push", source: "grayboard-pi" } });
  expect(await text()).toContain(`<channel source="grayboard-pi"`);
  // A child's declaration is refused, and its facts call with one writes nothing.
  const sub = await child(hosted, generic, root, "deliv-child");
  await expect(hosted.update(generic, sub, { model: "m", delivery: { mode: "poll", source: "x" } })).rejects.toHaveProperty("code", "child_session");
  expect(database.db.prepare("SELECT model FROM ids WHERE id = ?").get(sub.id)).toEqual({ model: null });
  expect(await stored()).toEqual({ mode: "push", source: "grayboard-pi" });
  expect(declared()).toHaveLength(3);
});

test("a declared launcher is a delegation target, and only its own session's text carries the launcher instruction (#473)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const lead = await mint(hosted, generic, "lead"), plainRoot = await mint(hosted, generic, "plain");
  await hosted.update(generic, lead, { launcher: true });
  // A launcher is a target while its delivery is live.
  await delivery.open(generic, lead);
  await delivery.open(generic, plainRoot);
  const instructions = (r: { structuredContent?: unknown }) => ((r.structuredContent as { instructions: string[] }).instructions).join(" ");
  // The session's own text (whoami with a session) follows the stored flag.
  expect((await hosted.whoami(generic, lead, () => {})).instructions).toContain("You're a launcher session");
  expect((await hosted.whoami(generic, plainRoot, () => {})).instructions).not.toContain("You're a launcher session");
  const info = { identity_full: "you@example.com/lead", teams: [], human: { linked: false } } as never;
  expect(hostedBoundInstruction(info, undefined, true, true)).toContain("You're a launcher session");
  expect(hostedBoundInstruction(info)).not.toContain("You're a launcher session");
  // A service's launcher names its own service's handles, not "your own user's" (#1327); a person's keeps its text.
  expect(hostedBoundInstruction(info, undefined, true, true, true)).toContain("from one of your own service's handles (never its owner's or an invoker's)");
  expect(hostedBoundInstruction(info, undefined, true, true, true)).not.toContain("your own user's handle");
  expect(hostedBoundInstruction(info, undefined, true, true)).toContain("from your own user's handle");
  // The requester is a third session of the same user: the declared launcher takes the request, the other is not a target.
  const req = await mint(hosted, generic, "req");
  const result = await hosted.run(generic, req, "delegate", (session, tx) => application.delegate(tx, session, { persona: "researcher", task: "inspect it" }));
  expect(result).toMatchObject({ to: "you@example.com/lead" });
  await expect(hosted.run(generic, req, "delegate", (session, tx) => application.delegate(tx, session, { persona: "researcher", task: "inspect it", to: "plain" }))).rejects.toThrow("isn't a launcher session");
  // A later bind's text follows the stored flag.
  const later = await hosted.bind(generic, lead, { name: "lead2", create: true });
  expect(instructions(later)).toContain("You're a launcher session");
  // Unbind's text follows the same flag (#521 item 7): the launcher keeps the sentence under its remaining name, the plain session never gets it.
  expect(instructions(await hosted.unbind(generic, lead, { name: "lead" }))).toContain("You're a launcher session");
  const plain2 = await hosted.bind(generic, plainRoot, { name: "plain2", create: true });
  expect(instructions(plain2)).not.toContain("You're a launcher session");
  const plainUnbound = await hosted.unbind(generic, plainRoot, { name: "plain" });
  expect(instructions(plainUnbound)).toContain('"plain2"');
  expect(instructions(plainUnbound)).not.toContain("You're a launcher session");
});

// #521 4 / #532 4: a declared launcher counts only while its delivery is live. Declared but with no lease (an
// unenrolled or polling root), it's neither auto-picked nor accepted by name; once its delivery opens, it is.
test("a declared launcher with no live delivery is no delegation target until its delivery opens (#521 4)", async () => {
  const generic: OAuthPrincipal = { ...principal, clientId: "grayboard-pi" };
  const lead = await mint(hosted, generic, "idle-lead");
  await hosted.update(generic, lead, { launcher: true });
  const req = await mint(hosted, generic, "idle-req");
  const delegate = (to?: string) => hosted.run(generic, req, "delegate", (session, tx) => application.delegate(tx, session, { persona: "researcher", task: `t ${to ?? "auto"}`, ...(to ? { to } : {}) }));
  await expect(delegate("idle-lead")).rejects.toThrow('"you@example.com/idle-lead" is a launcher but offline');
  await expect(delegate()).rejects.toThrow("no live launcher session");
  await delivery.open(generic, lead);
  expect(await delegate("idle-lead")).toMatchObject({ to: "you@example.com/idle-lead" });
  expect(await delegate()).toMatchObject({ to: "you@example.com/idle-lead" });
  // A launcher declared poll is told nothing about launching: its text carries no launcher lines.
  const polled = await mint(hosted, generic, "poll-lead");
  await hosted.update(generic, polled, { launcher: true, delivery: { mode: "poll", source: "x" } });
  expect((await hosted.whoami(generic, polled, () => {})).instructions).not.toContain("You're a launcher session");
  const bound = await hosted.bind(generic, polled, { name: "poll-lead2", create: true });
  expect((bound.structuredContent as { instructions: string[] }).instructions.join(" ")).not.toContain("You're a launcher session");
});

test("a bound session with no delivery declaration (OpenCode) gets initialize text that follows its lease, as bind's does; a declaration still decides (#531)", () => {
  const info = { identity_full: "you@example.com/fe", teams: [], human: { linked: false } } as never;
  const channel = `<channel source="${DEFAULT_CHANNEL_SOURCE}"`;
  const note = `No delivery lease is open for this session, so DMs to "you@example.com/fe" wait until the client opens one (delivery_open).`;
  // Lease open: pushed, with the default source, and no poll or lease note.
  const leased = hostedBoundInstruction(info, undefined, false, true);
  expect(leased).toContain(channel);
  expect(leased).toContain(OTHER_USER_NOTE);
  for (const line of ["Poll dm_inbox", "delivery_open", "You're a launcher session"]) expect(leased).not.toContain(line);
  // No lease: it polls, and says why nothing is pushed yet.
  const unleased = hostedBoundInstruction(info);
  expect(unleased).toContain("Poll dm_inbox");
  expect(unleased).toContain(note);
  expect(unleased).not.toContain("<channel");
  expect(unleased).toContain(OTHER_USER_NOTE);
  // The launcher lines ride only a pushed session, and only with the flag: a polling launcher is never a
  // delegation target (#521 4).
  expect(hostedBoundInstruction(info, undefined, true, true)).toContain("You're a launcher session");
  expect(hostedBoundInstruction(info, { mode: "push", source: "pi" }, true, false)).toContain("You're a launcher session");
  expect(hostedBoundInstruction(info, undefined, true, false)).not.toContain("You're a launcher session");
  expect(hostedBoundInstruction(info, { mode: "poll", source: "x" }, true, true)).not.toContain("You're a launcher session");
  // A declaration outranks the lease.
  const poll = hostedBoundInstruction(info, { mode: "poll", source: "x" }, false, true);
  expect(poll).not.toContain("<channel");
  expect(poll).not.toContain("delivery_open");
  expect(hostedBoundInstruction(info, { mode: "push", source: "pi" }, false, false)).toContain(`<channel source="pi"`);
});

// #566: hosted child rows are parked once idle past the window, so a long-lived root's finished subagents stop
// counting against its child capacity, and a parked child's next request makes it active under the same root.
const childAudits = (action: string) => database.db.query<{ target: string; detail: string }, [string]>("SELECT target, detail FROM access_log WHERE action = ? ORDER BY id").all(action).map(r => ({ target: r.target, ...JSON.parse(r.detail) }));
const rowOf = (c: { id: string }) => database.repo.hosted.get(database.repo.read, c.id);

test("the sweep parks children idle past the window, audited; parked children free the root's capacity (#566)", async () => {
  const root = await mint(hosted, principal, "be");
  for (let i = 0; i < hosted.limits.children; i++) await child(hosted, principal, root, `child-${i}`);
  await expect(hosted.register(principal, root, "overflow")).rejects.toHaveProperty("code", "bad_request");
  now += 900_001; await keepLive(root); await hosted.sweep();
  const parked = childAudits("hosted.child_parked");
  expect(parked).toHaveLength(hosted.limits.children);
  expect(parked.every(a => a.target === root.id && a.idle_ms > 900_000)).toBe(true);
  expect((await database.repo.hosted.all(database.repo.read)).filter(r => r.root_session_id)).toHaveLength(0);
  expect(await database.repo.hosted.children(database.repo.read, root.id)).toHaveLength(hosted.limits.children);
  const overflow = await child(hosted, principal, root, "overflow");
  expect((await rowOf(overflow))?.parked_at).toBeNull();
  expect(await hosted.whoami(principal, root)).toHaveProperty("primary", "you@example.com/be");
});

test("a parked child's next call runs as its root's child under the same ownership, audited (#566)", async () => {
  const root = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  const ownerships = () => database.db.query<{ n: number }, []>("SELECT count(*) AS n FROM hosted_ownerships").get()!.n;
  const before = ownerships();
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect((await rowOf(sub))?.parked_at).not.toBeNull();
  await hosted.run(principal, sub, "dm_send", (session, tx) => application.send(tx, session, "be", "after parking"));
  expect(database.db.query("SELECT sender_id FROM messages WHERE body='after parking'").get()).toEqual({ sender_id: sub.id });
  expect(await rowOf(sub)).toMatchObject({ parked_at: null, root_session_id: root.id, last_seen_at: now });
  expect(ownerships()).toBe(before);
  expect(childAudits("hosted.child_unparked")).toEqual([expect.objectContaining({ target: root.id, child: sub.id, parked_ms: 0 })]);
  expect(await hosted.whoami(principal, sub)).toHaveProperty("child", true);
});

// #1690 §4: a handle is returned once, so a repeat registration can't answer "already registered": it replaces.
test("a repeat register of a child source ends the earlier child, replaced and audited, and mints a new ID and handle; a parked one's too", async () => {
  const root = await mint(hosted, principal, "be");
  const first = await hosted.register(principal, root, "child");
  expect(first).toEqual({ message: "registered", child: expect.any(String), root: root.id, session: expect.stringMatching(SESSION_HANDLE), instructions: expect.any(String) });
  expect(await rowOf({ id: first.child })).toMatchObject({ root_session_id: root.id, source_session_id: "child" });
  now += 600_000;
  const second = await hosted.register(principal, root, "child");
  expect(second).toMatchObject({ message: "registered", root: root.id });
  expect(second.child).not.toBe(first.child);
  expect(second.session).not.toBe(first.session);
  expect(await rowOf({ id: first.child })).toBeUndefined();
  expect(await rowOf({ id: second.child })).toMatchObject({ root_session_id: root.id, source_session_id: "child", last_seen_at: now, parked_at: null });
  await expect(hosted.resolve(principal, first.session, "whoami")).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: first.child, reason: "replaced" } } });
  expect(childAudits("hosted.child_replaced")).toEqual([expect.objectContaining({ target: root.id, child: first.child, source_session_id: "child" })]);
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect((await rowOf({ id: second.child }))?.parked_at).not.toBeNull();
  const third = await hosted.register(principal, root, "child");
  expect(await rowOf({ id: second.child })).toBeUndefined();
  expect(await rowOf({ id: third.child })).toMatchObject({ parked_at: null, last_seen_at: now });
  expect(childAudits("hosted.child_replaced").map(a => a.child)).toEqual([first.child, second.child]);
  expect(await database.repo.hosted.children(database.repo.read, root.id)).toHaveLength(1);
});

test("an unpark at full child capacity is refused and leaves the child parked; its session_end still ends it (#566)", async () => {
  const root = await mint(hosted, principal, "be");
  const sleeper = await child(hosted, principal, root, "sleeper");
  now += 900_001; await keepLive(root); await hosted.sweep();
  for (let i = 0; i < hosted.limits.children; i++) await hosted.register(principal, root, `child-${i}`);
  await expect(hosted.whoami(principal, sleeper)).rejects.toHaveProperty("code", "bad_request");
  expect((await rowOf(sleeper))?.parked_at).not.toBeNull();
  expect(childAudits("hosted.child_unparked")).toHaveLength(0);
  expect(await hosted.end(principal, sleeper)).toEqual({ ended: true });
  expect(await rowOf(sleeper)).toBeUndefined();
  expect(await database.repo.hosted.children(database.repo.read, root.id)).toHaveLength(hosted.limits.children);
});

test("a parked child goes with its root's ownership; its handle and an ended child's answer session_ended (#566, #1690 §4)", async () => {
  const root = await mint(hosted, principal, "be");
  const parked = await child(hosted, principal, root, "parked");
  const ended = await child(hosted, principal, root, "ended");
  await hosted.end(principal, ended);
  now += 900_001; await keepLive(root); await hosted.sweep();
  await hosted.end(principal, root);
  expect(await rowOf(parked)).toBeUndefined();
  for (const c of [parked, ended]) {
    await expect(hosted.whoami(principal, c)).rejects.toHaveProperty("code", "session_ended");
    await expect(hosted.resolve(principal, c.session, "whoami")).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: c.id, reason: "closed" } } });
  }
});

test("after an outage past the window the startup sweep parks children; each returning one unparks once (#566 audit 2)", async () => {
  const root = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  await hosted.close();
  now += 900_001;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect((await rowOf(sub))?.parked_at).toBe(now);
  expect(childAudits("hosted.child_parked")).toHaveLength(1);
  expect(await hosted.whoami(principal, sub)).toHaveProperty("child", true);
  expect(await hosted.whoami(principal, sub)).toHaveProperty("child", true);
  expect(childAudits("hosted.child_unparked")).toHaveLength(1);
  expect(await hosted.whoami(principal, root)).toHaveProperty("primary", "you@example.com/be");
});

// #584: the parked ceiling, one child-capacity refusal text, and no idle end or park while a call runs.
test("past the parked ceiling the sweep evicts a root's oldest parked children, audited; an evicted one's handle answers session_ended (#584)", async () => {
  hosted.limits.parked = 2;
  const root = await mint(hosted, principal, "be");
  const kids: Minted[] = [];
  for (const raw of ["first", "second"]) { kids.push(await child(hosted, principal, root, raw)); now += 1000; }
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect((await database.repo.hosted.children(database.repo.read, root.id)).filter(r => r.parked_at !== null)).toHaveLength(2);
  kids.push(await child(hosted, principal, root, "third"));
  const [first, second, third] = kids as [Minted, Minted, Minted];
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect(await rowOf(first)).toBeUndefined();
  expect((await database.repo.hosted.children(database.repo.read, root.id)).map(r => r.session_id).sort()).toEqual([second.id, third.id].sort());
  expect(childAudits("hosted.child_parked").map(a => a.child)).toEqual([first.id, second.id, third.id]);
  expect(childAudits("hosted.child_released")).toEqual([expect.objectContaining({ target: root.id, child: first.id, reason: "evicted" })]);
  await expect(hosted.resolve(principal, first.session, "whoami")).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: first.id, reason: "evicted" } } });
});

test("children parked in one sweep past the ceiling are evicted by last activity, then ID (#584)", async () => {
  hosted.limits.parked = 1;
  const root = await mint(hosted, principal, "be");
  const c = await child(hosted, principal, root, "c"), a = await child(hosted, principal, root, "a"), b = await child(hosted, principal, root, "b");
  // Past the touch window (5 s, #912): activity inside it doesn't move last_seen_at.
  now += 10_000; await hosted.whoami(principal, c);
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect((await database.repo.hosted.children(database.repo.read, root.id)).map(r => r.session_id)).toEqual([c.id]);
  const evicted = childAudits("hosted.child_released").map(a => a.child);
  expect(evicted).toEqual([a.id, b.id].sort());
  // Parked and evicted in one sweep: both audits.
  expect(childAudits("hosted.child_parked").map(a => a.child).sort()).toEqual([a.id, b.id, c.id].sort());
});

test("a refused unpark and a refused new register each say local mode's child-capacity text (#584)", async () => {
  const root = await mint(hosted, principal, "be");
  const sleeper = await child(hosted, principal, root, "sleeper");
  now += 900_001; await keepLive(root); await hosted.sweep();
  for (let i = 0; i < hosted.limits.children; i++) await hosted.register(principal, root, `child-${i}`);
  const text = childCapacity(root.id);
  await expect(hosted.whoami(principal, sleeper)).rejects.toMatchObject({ code: "bad_request", message: text });
  await expect(hosted.register(principal, root, "overflow")).rejects.toMatchObject({ code: "bad_request", message: text });
});

// A service whose bind limiter admits the many mints a capacity test makes; `caps`, its session caps.
async function roomy(caps?: { global: number; perContext: number }) {
  delivery.close(); await hosted.close(); await application.stopExpiry();
  application = createApplication(database.repo, { helloLimit: { burst: 10_000, perSec: 10_000 } });
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized, ...(caps ? { caps } : {}) }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
}

test("a child's call past the idle window neither parks it nor ends its root; the window restarts at the call's end (#584)", async () => {
  const root = await mint(hosted, principal, "fe");
  const kid = await child(hosted, principal, root, "kid");
  // Held in its gate, before its tool body: the call is in flight while the sweep runs.
  let during: unknown;
  await paused("hosted:tool:in-gate", () => hosted.run(principal, kid, "whoami", () => null).catch(() => null), async () => {
    now += 900_001; await hosted.sweep();
    during = { kid: (await rowOf(kid))?.parked_at, root: await rowOf(root) !== undefined };
  });
  expect(during).toEqual({ kid: null, root: true });
  expect((await rowOf(kid))?.last_seen_at).toBe(now);
  expect((await rowOf(root))?.last_seen_at).toBe(now);
  now += 600_000; await hosted.sweep();
  expect((await rowOf(kid))?.parked_at).toBeNull();
  expect(childAudits("hosted.child_parked")).toHaveLength(0);
  expect(hosted.inflightCount).toBe(0);
});

test("a root's own call past the idle window doesn't end it (#584)", async () => {
  const root = await mint(hosted, principal, "fe");
  const alive = await hosted.control(principal, root, false, async () => { now += 900_001; await hosted.sweep(); return await rowOf(root) !== undefined; });
  expect(alive).toBe(true);
  expect((await rowOf(root))?.last_seen_at).toBe(now);
});

test("a bind of a name whose holder is mid-call past the idle window doesn't end the holder (#584)", async () => {
  const root = await mint(hosted, principal, "be");
  const taken = await hosted.transfer(principal, root, async () => {
    now += 900_001;
    return hosted.bind(principal, UNBOUND, { name: "be", create: false }).then(() => "bound", (e: { code?: string }) => e.code ?? "error");
  });
  expect(taken).not.toBe("bound");
  expect(await rowOf(root)).toBeDefined();
  expect(database.db.query("SELECT id FROM alias_holds WHERE address = 'you@example.com/be'").get()).toEqual({ id: root.id });
});

test("a call whose root's ownership ended, and whose name a new session took, before it returns keeps its result and leaves the new ownership as it is (#584)", async () => {
  const root = await mint(hosted, principal, "be");
  const before = (await rowOf(root))!.ownership_id;
  let next!: Minted;
  const value = await hosted.control(principal, root, false, async () => {
    await seed(database.repo, () => database.db.run("UPDATE users SET disabled_at = ? WHERE id = ?", [now, principal.authed.user_id]));
    await hosted.sweep();
    await seed(database.repo, () => database.db.run("UPDATE users SET disabled_at = NULL WHERE id = ?", [principal.authed.user_id]));
    now += 1000;
    next = await mint(hosted, principal, "be", { create: false });
    return "done";
  });
  expect(value).toBe("done");
  expect(await rowOf(root)).toBeUndefined();
  const after = (await rowOf(next))!;
  expect(after.ownership_id).toBeGreaterThan(before);
  expect(database.db.query("SELECT ended_at FROM hosted_ownerships WHERE id = ?").get(after.ownership_id)).toEqual({ ended_at: null });
  expect(hosted.inflightCount).toBe(0);
});

// #424 items 2-4: the restart credit and the liveness heartbeat's untested branches.
const creditRows = () => database.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action='hosted.lease_restart_credit'").all().map(row => JSON.parse(row.detail));
const lastStart = () => JSON.parse(database.db.query<{ detail: string }, []>("SELECT detail FROM access_log WHERE action='server.started' ORDER BY id DESC LIMIT 1").get()!.detail);

test("the restart credit is what keeps an unbound idle root alive across a long outage", async () => {
  const root = await mint(hosted, principal, "idle-root");
  const seen = (await database.repo.hosted.get(database.repo.read, root.id))!.last_seen_at;
  await hosted.close();
  // 20 minutes down: without the credit, the unbound root is past the 15-minute idle window at startup.
  now += 20 * 60_000;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.last_seen_at).toBe(now);
  expect(creditRows()).toEqual([expect.objectContaining({ field: "last_seen_at", before: seen, after: now, downtime_ms: 20 * 60_000 })]);
  expect(lastStart()).toMatchObject({ credited: 1 });
});

test("the 4.0.0 cutover: at start a root with no handle (an older release's) ends upgrade with its children, its name binds afresh, and no ids row keeps a writes_as (#1690 §10)", async () => {
  const old = await mint(hosted, principal, "be");
  const kid = await child(hosted, principal, old, "kid");
  const kept = await mint(hosted, principal, "fe");
  await hosted.close();
  // As a 3.x server left it: no handle rows for the root and its child, and a tools-only root's writes_as on an ID row.
  await seed(database.repo, () => {
    database.db.run("DELETE FROM hosted_handles WHERE session_id IN (?, ?)", [old.id, kid.id]);
    database.db.run("UPDATE ids SET writes_as = 'you@example.com/tools' WHERE id = ?", [kept.id]);
  });
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect(await rowOf(old)).toBeUndefined();
  expect(await rowOf(kid)).toBeUndefined();
  expect(await rowOf(kept)).toBeDefined();
  expect(database.db.query("SELECT 1 FROM ids WHERE writes_as IS NOT NULL").all()).toEqual([]);
  const audits = (action: string) => database.db.query<{ target: string | null; detail: string }, [string]>("SELECT target, detail FROM access_log WHERE action = ? ORDER BY id").all(action).map(a => ({ target: a.target, ...JSON.parse(a.detail) }));
  expect(audits("hosted.session_ended").filter(a => a.target === old.id).map(a => a.reason)).toEqual(["upgrade"]);
  expect(audits("hosted.upgrade_cutover")).toEqual([{ target: null, ended: 1, writes_as_cleared: 1 }]);
  const again = await mint(hosted, principal, "be", { create: false });
  expect(database.db.query("SELECT id FROM alias_holds WHERE address = 'you@example.com/be'").get()).toEqual({ id: again.id });
  // A second start finds nothing to cut over, and writes no row for it.
  await hosted.close();
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect(audits("hosted.upgrade_cutover")).toHaveLength(1);
});

test("a disabled user's root earns no restart credit", async () => {
  const root = await mint(hosted, principal, "be");
  await delivery.open(principal, root);
  expect((await database.repo.hosted.get(database.repo.read, root.id))?.lease_deadline).not.toBeNull();
  await hosted.close();
  await seed(database.repo, () => database.db.run("UPDATE users SET disabled_at = ? WHERE id = ?", [now, principal.authed.user_id]));
  now += 5 * 60_000;
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect(creditRows()).toEqual([]);
  expect(lastStart()).toMatchObject({ downtime_ms: 5 * 60_000, credited: 0 });
  expect(await database.repo.hosted.get(database.repo.read, root.id)).toBeUndefined();
});

test("the heartbeat follows a clock that steps backwards", async () => {
  now += 5_000;
  await until(async () => await database.repo.hosted.aliveAt(database.repo.read) === now, 5_000);
  // Less than a heartbeat interval behind the last beat: only the t < beat branch writes it.
  now -= 500;
  await until(async () => await database.repo.hosted.aliveAt(database.repo.read) === now, 5_000);
});

test("a failed heartbeat write is reported and retried on the next tick", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const write = spyOn(database.repo.hosted, "heartbeat").mockImplementation(() => { throw new Error("disk full"); });
  try {
    const before = await database.repo.hosted.aliveAt(database.repo.read);
    now += 5_000;
    await until(() => errors.mock.calls.some(call => String(call[0]).includes('"operation":"hosted.heartbeat"')), 5_000);
    expect(await database.repo.hosted.aliveAt(database.repo.read)).toBe(before);
    write.mockRestore();
    // The fake clock stands still: a failure that had advanced the beat would never write again.
    await until(async () => await database.repo.hosted.aliveAt(database.repo.read) === now, 5_000);
  } finally { write.mockRestore(); errors.mockRestore(); }
});

// #475 item 1: a released child's ID ends with the release's own reason, so every session holding an alias has an
// unended row (revocation, deletion and retention all filter on ended_at IS NULL).
const idEnd = (id: string) => database.db.query<{ ended_at: number | null }, [string]>("SELECT ended_at FROM ids WHERE id = ?").get(id)?.ended_at ?? null;
const endedWhy = (id: string) => childAudits("id.ended").filter(a => a.target === id).map(a => a.why);
test("a released child's ID ends with the release's reason, not at the next start (#475 item 1)", async () => {
  hosted.limits.parked = 1;
  const root = await mint(hosted, principal, "be");
  const kids: Minted[] = [];
  for (const raw of ["closed", "evicted", "kept"]) { kids.push(await child(hosted, principal, root, raw)); now += 1000; }
  const [closed, evicted, kept] = kids as [Minted, Minted, Minted];
  await hosted.end(principal, closed);
  expect(idEnd(closed.id)).toBe(now);
  expect(endedWhy(closed.id)).toEqual(["closed"]);
  now += 900_001; await keepLive(root); await hosted.sweep();
  expect(await rowOf(evicted)).toBeUndefined();
  expect(endedWhy(evicted.id)).toEqual(["evicted"]);
  // A root's end takes its children with it, each ended with the root's reason.
  await hosted.end(principal, root);
  expect(endedWhy(kept.id)).toEqual(["closed"]);
  expect(idEnd(root.id)).toBeNull();
  // Nothing is left for the startup sweep to label a WSS leftover.
  await hosted.close(); await application.stopExpiry();
  application = createApplication(database.repo);
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  expect(childAudits("id.ended").filter(a => a.why === "wss_removed")).toEqual([]);
});

// #399: a request's hosted bookkeeping reads O(its own rows), not O(the fleet). The row lists the store hands back
// during one call are counted with 3 and with 40 unrelated bound roots; the totals must match.
async function rowsReadDuring(call: () => Promise<unknown>) {
  const store = database.repo.hosted;
  const listing = ["all", "expired", "idle", "disabled", "children"] as const;
  let read = 0;
  const spies = listing.map(name => spyOn(store, name).mockImplementation(((original: (...a: unknown[]) => Promise<unknown[]>) => async (...a: unknown[]) => {
    const rows = await original(...a); read += rows.length; return rows;
  })((store[name] as (...a: unknown[]) => Promise<unknown[]>).bind(store)) as never));
  try { await call(); }
  finally { for (const spy of spies) spy.mockRestore(); }
  return read;
}
async function withOthers(others: number, tag: string, measure: () => Promise<number>) {
  const sessions: Minted[] = [];
  for (let i = 0; i < others; i++) sessions.push(await mint(hosted, principal, `${tag}-${others}-${i}`));
  const read = await measure();
  for (const session of sessions) await hosted.end(principal, session);
  return read;
}
test("one hosted call reads the same rows however many other sessions exist (#399)", async () => {
  async function rowsRead(others: number) {
    return withOthers(others, "other", async () => {
      const caller = await mint(hosted, principal, `caller-${others}`);
      const read = await rowsReadDuring(() => hosted.run(principal, caller, "dm_history", session => session.identityFull));
      await hosted.end(principal, caller);
      return read;
    });
  }
  const few = await rowsRead(3), many = await rowsRead(40);
  expect(many).toBe(few);
});

// #805: admitting a new session counts the user's and the server's rows rather than listing them.
test("admitting a new session reads the same rows however many other sessions exist (#805)", async () => {
  async function rowsRead(others: number) {
    return withOthers(others, "admit", async () => {
      let caller!: Minted;
      const read = await rowsReadDuring(async () => { caller = await mint(hosted, principal, `fresh-${others}`); });
      expect(await rowOf(caller)).toBeDefined();
      await hosted.end(principal, caller);
      return read;
    });
  }
  const few = await rowsRead(3), many = await rowsRead(40);
  expect(many).toBe(few);
});

// #399: the timer, not the request, ends idle rows; a request refused at capacity sweeps first (at most once a
// tick) and is admitted when the sweep freed a row.
test("a user at capacity with idle rows is admitted after the refusal's re-sweep, at most once per tick (#399)", async () => {
  await roomy();
  for (let i = 0; i < hosted.limits.context; i++) await mint(hosted, principal, `unbound-${i}`);
  const idle = spyOn(database.repo.hosted, "idle");
  try {
    now += 1_000;
    const counted = refusalCount("hosted_session");
    await expect(mint(hosted, principal, "refused-1")).rejects.toHaveProperty("code", "bad_request");
    expect(refusalCount("hosted_session")).toBe(counted + 1);
    const swept = idle.mock.calls.length;
    expect(swept).toBeGreaterThan(0);
    await expect(mint(hosted, principal, "refused-2")).rejects.toHaveProperty("code", "bad_request");
    expect(idle.mock.calls.length).toBe(swept);
    now += 900_001;
    const admitted = await mint(hosted, principal, "admitted");
    expect(idle.mock.calls.length).toBeGreaterThan(swept);
    expect(await rowOf(admitted)).toBeDefined();
  } finally { idle.mockRestore(); }
});

test("a configured per-context session cap admits past the default and refuses at its size (#805 F-06)", async () => {
  await roomy({ global: 4096, perContext: 300 });
  expect(hosted.limits).toMatchObject({ context: 300, global: 4096 });
  for (let i = 0; i < 300; i++) await mint(hosted, principal, `bound-${i}`);
  expect(hostedRowCount(database.db)).toBe(300);
  await expect(mint(hosted, principal, "overflow")).rejects.toHaveProperty("code", "bad_request");
});

test("#881: a request reads its row once and skips its own user's disabled read; the sweep's settle still ends a disabled user's root", async () => {
  const { Database } = await import("bun:sqlite");
  const root = await mint(hosted, principal, "be");
  const query = spyOn(Database.prototype, "query");
  try {
    const count = (sql: string) => query.mock.calls.filter(([s]) => String(s) === sql).length;
    const rowReads = () => count("SELECT * FROM hosted_sessions WHERE session_id = ?"), userReads = () => count(USER_BY_ID_SQL);
    query.mockClear();
    await hosted.whoami(principal, root);
    // withGate's before-gate read and settle's (rowFor reuses it); the call ends inside the touch window, so its end
    // opens no transaction (#998). Before #881, four and one user read; before #998, three.
    expect(rowReads()).toBe(2);
    expect(userReads()).toBe(0);
    // Positive case: settle with no authorized user (the sweep's and mcp authorize's) still reads, and ends.
    await seed(database.repo, () => database.db.run("UPDATE users SET disabled_at = ? WHERE id = ?", [now, principal.authed.user_id]));
    query.mockClear();
    await seed(database.repo, tx => hosted.settle(tx, root.id));
    expect(userReads()).toBe(1);
    expect(await database.repo.hosted.get(database.repo.read, root.id)).toBeUndefined();
  } finally { query.mockRestore(); }
});

test("#881: a settle that ends a lapsed root stands when the same request is then refused", async () => {
  const lapsed = await mint(hosted, principal, "be");
  await delivery.open(principal, lapsed);
  await mint(hosted, principal, "other");
  delivery.close(); await hosted.close();
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
  await seed(database.repo, () => database.db.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE session_id = ?", [now - 1, lapsed.id]));
  // settle ends the lapsed root; the request then finds no row, and its handle answers session_ended.
  await expect(hosted.whoami(principal, lapsed)).rejects.toMatchObject({ code: "session_ended", extra: { session: { id: lapsed.id, reason: "expired" } } });
  expect(await database.repo.hosted.get(database.repo.read, lapsed.id)).toBeUndefined();
  expect(hostedRowCount(database.db)).toBe(1);
});

test("#902: a bound native call reads its root's holds once, for the bound check and its session alike", async () => {
  const { Database } = await import("bun:sqlite");
  const root = await mint(hosted, principal, "be");
  // `prepare(sql)` hands out the connection's cached statement through `query` (#912).
  const prepare = spyOn(Database.prototype, "query");
  try {
    await hosted.run(principal, root, "dm_send", (session, tx) => application.send(tx, session, "be", "held once"));
    // Before #902, named() and snapshot() each read them: two.
    expect(prepare.mock.calls.filter(([s]) => String(s) === "SELECT address FROM alias_holds WHERE id = ? ORDER BY bound_at, address").length).toBe(1);
  } finally { prepare.mockRestore(); }
});

// #907: a native tool call's gate reuses its exchange's verdict (`run`'s `prior`) only while the rows still read as
// the exchange left them. Each change in the window between the two gates ends as it does with no verdict at all:
// the same refusal, recovery, unpark and sender.
const windows: [string, (m: { root: Minted; child: Minted; other: Minted; name: string }) => Promise<void> | void][] = [
  ["nothing", () => {}],
  // The child alone goes idle: the root stays live (touched, its lease renewed), so a miss here is the child's.
  ["the child parked", async ({ root, child }) => { now += 900_001; await keepLive(root); await hosted.sweep(); const row = await rowOf(child); expect(row).toBeDefined(); expect(row!.parked_at).not.toBeNull(); }],
  ["the root's lease lapsed", async ({ root }) => { await seed(database.repo, () => database.db.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE session_id = ?", [now - 1, root.id])); }],
  ["the root's generation moved", async ({ root }) => { await seed(database.repo, async tx => { const r = (await database.repo.hosted.get(tx, root.id))!; return database.repo.hosted.update(tx, r.session_id, { bind_gen: r.bind_gen + 1 }); }); }],
  ["the root ended", async ({ root }) => { await hosted.end(principal, root); }],
  ["the child ended", async ({ root, child }) => { await hosted.end(principal, root, child.id); }],
  ["the child's idle window passed", async ({ root, child }) => { now += 900_001; await keepLive(root); expect(await rowOf(child)).toBeDefined(); }],
];
function keepLive(root: Minted) {
  return seed(database.repo, async tx => {
    await database.repo.hosted.touch(tx, root.id, now);
    database.db.run("UPDATE hosted_sessions SET lease_deadline = ? WHERE session_id = ? AND lease_deadline IS NOT NULL", [now + 30_000, root.id]);
  });
}
for (const [change, apply] of windows) for (const caller of ["root", "child"] as const) {
  test(`#907: a ${caller}'s call with its exchange's verdict ends as one without it when, between the gates, ${change}`, async () => {
    const outcome = async (mode: "prior" | "full", parkedFirst: boolean) => {
      const tag = `${mode}-${parkedFirst ? "p" : "a"}`;
      const name = `be-${tag}`;
      const root = await mint(hosted, principal, name), other = await mint(hosted, principal, `${name}-other`);
      // A lease would lapse over the parking's idle window and end the root with it.
      if (!parkedFirst) await delivery.open(principal, root);
      const m = { root, other, child: await child(hosted, principal, root, `child-${tag}`), name };
      const self = caller === "root" ? m.root : m.child;
      if (parkedFirst) { now += 900_001; await keepLive(root); await hosted.sweep(); }
      const { verdict } = await hosted.snapshot(principal, self, false);
      await apply(m);
      const body = `${mode} ${change} ${caller} ${parkedFirst}`;
      // Row reads, locked or not (#807 P3 C8a: settle and fence read with `lock`).
      const get = spyOn(database.repo.hosted, "get"), lock = spyOn(database.repo.hosted, "lock");
      const result = await hosted.run(principal, self, "dm_send", (session, tx) => application.send(tx, session, m.name, body), undefined, mode === "prior" ? verdict : undefined)
        .then(() => "ok", (e: { code?: string }) => e.code ?? "error").finally(() => { reads.push(get.mock.calls.length + lock.mock.calls.length); get.mockRestore(); lock.mockRestore(); });
      const sent = database.db.query<{ sender_id: string }, [string]>("SELECT sender_id FROM messages WHERE body = ?").get(body)?.sender_id;
      const row = await rowOf(self);
      return { result, sender: sent === undefined ? null : sent === self.id, parked: row?.parked_at ?? null, root: row?.root_session_id === null ? "self" : row?.root_session_id === m.root.id ? "root" : row?.root_session_id === m.other.id ? "other" : "none", inflight: hosted.inflightCount };
    };
    const reads: number[] = [];
    for (const parkedFirst of caller === "child" ? [false, true] : [false]) {
      reads.length = 0;
      const full = await outcome("full", parkedFirst);
      expect(await outcome("prior", parkedFirst)).toEqual(full);
      // With nothing changed, the verdict stands in for the full gate's settle and rowFor: fewer row reads.
      if (change === "nothing" && !parkedFirst) expect(reads[1]).toBeLessThan(reads[0]);
    }
  });
}

// #1537 C5, C7: the subscriber's renew, receipt and pending (`control`) and its delivery open and bind (`owning`) take
// the exchange's verdict too (withPrior; on SQLite its body is exclusive, counted `skipped`). Each change between the
// selection and the call ends as it does with no verdict: the same answer, lease count, rows and audits. A child's
// call is refused as the root's alone either way. Mutation: withPrior's bind_gen comparison dropped (the generation
// window's renew answers ok with a verdict); its MISS fallback replaced by the call.
for (const [change, apply] of windows) for (const caller of ["root", "child"] as const) for (const op of ["renew", "receipt", "pending", "open", "bind"] as const) {
  test(`#1537: a ${caller}'s ${op} with its exchange's verdict ends as one without it when, between the selection and the call, ${change}`, async () => {
    const outcome = async (mode: "prior" | "full") => {
      const name = `be-${mode}`;
      const root = await mint(hosted, principal, name), other = await mint(hosted, principal, `${name}-other`);
      const lease = await delivery.open(principal, root);
      delivery.accept(lease);
      await hosted.run(principal, other, "dm_send", (session, tx) => application.send(tx, session, name, `${mode} ${change}`));
      const items = await delivery.pending(principal, root, lease.capability);
      const m = { root, other, child: await child(hosted, principal, root, `child-${mode}`), name };
      const self = caller === "root" ? m.root : m.child;
      const { verdict } = await hosted.snapshot(principal, self);
      await apply(m);
      const prior = mode === "prior" ? verdict : undefined;
      const mark = database.db.query<{ n: number }, []>("SELECT coalesce(max(id), 0) AS n FROM access_log").get()!.n;
      const leases = delivery.activeLeaseCount, at = { gate: gateCount("gate", "skipped", op), prior: gateCount("prior", "skipped", op) };
      const c = self;
      const call = op === "renew" ? delivery.renew(principal, c, lease.capability, undefined, prior)
        : op === "receipt" ? delivery.receipt(principal, c, lease.capability, items.map(i => i.id), prior)
        : op === "pending" ? delivery.pending(principal, c, lease.capability, 100, prior)
        : op === "open" ? delivery.open(principal, c, {}, {}, prior)
        : hosted.bind(principal, c, { name: `qa-${mode}`, create: true }, undefined, prior);
      const result = await call.then(() => "ok", (e: { code?: string }) => e.code ?? "error");
      const counts = { gate: gateCount("gate", "skipped", op) - at.gate, prior: gateCount("prior", "skipped", op) - at.prior };
      const names = new Map([[m.root.id, "root"], [m.child.id, "child"], [m.other.id, "other"]]);
      const audits = database.db.query<{ action: string; target: string | null }, [number]>("SELECT action, target FROM access_log WHERE id > ? ORDER BY id").all(mark).map(r => `${r.action}@${names.get(r.target ?? "") ?? r.target?.replace(`-${mode}`, "-<mode>")}`);
      const row = await rowOf(self);
      const rootRow = await rowOf(m.root);
      // Its lease finished either way before the next arm, so lease counts compare as a change.
      for (const r of [m.root, m.child, m.other]) await hosted.end(principal, r).catch(() => {});
      return { result, audits, leases: delivery.activeLeaseCount - leases, parked: row?.parked_at ?? null, gen: rootRow?.bind_gen ?? null, ownership: rootRow ? "kept" : "none", counts, lost: hosted.refusalRowsLost };
    };
    const full = await outcome("full"), got = await outcome("prior");
    // The full arm runs the gate (twice where a lapsed root retries it), the prior arm the prior, then on a miss the
    // same full gate; with nothing changed for a root, no gate body at all.
    expect(full.counts.prior).toBe(0);
    expect(got.counts.prior).toBe(1);
    expect(got.counts.gate).toBe(change === "nothing" && caller === "root" ? 0 : got.counts.gate && full.counts.gate);
    expect({ ...got, counts: undefined }).toEqual({ ...full, counts: undefined });
  });
}

test("a call within the touch window leaves last_seen_at; one past it moves it, and the window shrinks to a tenth of a short idle (#912)", async () => {
  const root = await mint(hosted, principal, "be");
  const seen = async (c: { id: string }) => (await rowOf(c))!.last_seen_at;
  const touches = spyOn(database.repo.hosted, "touch");
  const start = await seen(root);
  now += 4_999; await hosted.whoami(principal, root);
  expect(await seen(root)).toBe(start);
  expect(touches).not.toHaveBeenCalled();
  now += 1; await hosted.whoami(principal, root);
  expect(await seen(root)).toBe(now);
  touches.mockRestore();

  await hosted.close();
  hosted = createHostedSessions(application, { now: () => now, idleSeconds: 2, isAuthorized: () => authorized }); await hosted.ready;
  const before = await seen(root);
  now += 199; await hosted.whoami(principal, root);
  expect(await seen(root)).toBe(before);
  now += 1; await hosted.whoami(principal, root);
  expect(await seen(root)).toBe(before + 200);
});

test("a call's end touches a child whose own last_seen_at left the touch window while its root's hadn't, under either gate (#998)", async () => {
  const root = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  const seen = async (c: { id: string }) => (await rowOf(c))!.last_seen_at;
  for (const mode of ["full", "prior"] as const) {
    now += 60_000;
    // The child last acted 4 s ago, its root just now: the call's start touches neither, and its end must touch the child.
    await seed(database.repo, () => {
      database.db.run("UPDATE hosted_sessions SET last_seen_at = ? WHERE session_id = ?", [now - 4_000, sub.id]);
      database.db.run("UPDATE hosted_sessions SET last_seen_at = ? WHERE session_id = ?", [now, root.id]);
    });
    const verdict = mode === "prior" ? (await hosted.snapshot(principal, sub, false)).verdict : undefined;
    const start = now;
    await hosted.run(principal, sub, "dm_send", (session, tx) => { now += 2_000; return application.send(tx, session, "be", `${mode} end`); }, undefined, verdict);
    expect([mode, await seen(sub), await seen(root)]).toEqual([mode, now, start]);
  }
});

test("a child's native tool call under its exchange's verdict coalesces its touches and its root's (#912)", async () => {
  const root = await mint(hosted, principal, "be");
  const sub = await child(hosted, principal, root, "child");
  const seen = async (c: { id: string }) => (await rowOf(c))!.last_seen_at;
  const call = async () => {
    const { verdict } = await hosted.snapshot(principal, sub, false);
    const touches = spyOn(database.repo.hosted, "touch");
    try { await hosted.run(principal, sub, "dm_send", (session, tx) => application.send(tx, session, "be", `at ${now}`), undefined, verdict); return touches.mock.calls.map(c => c[1]); }
    finally { touches.mockRestore(); }
  };
  const start = [await seen(root), await seen(sub)];
  now += 4_999;
  // The exchange's selection is past the window's start, so this call's own touches are the gate's only writes.
  expect(await call()).toEqual([]);
  expect([await seen(root), await seen(sub)]).toEqual(start);
  now += 5_000;
  const { verdict } = await hosted.snapshot(principal, sub, false);
  now += 5_000;
  const touches = spyOn(database.repo.hosted, "touch");
  await hosted.run(principal, sub, "dm_send", (session, tx) => application.send(tx, session, "be", "late"), undefined, verdict);
  const touched = touches.mock.calls.map(c => c[1]).sort();
  touches.mockRestore();
  expect(touched).toEqual([sub.id, root.id].sort());
  expect([await seen(root), await seen(sub)]).toEqual([now, now]);
});

// #807 P3 A7d2b: the hosted and delivery checks await. A check the test holds: after arm(n), the nth call waits for
// release(), and the test changes state while it waits.
function heldAuth() {
  let target = 0, calls = 0, hit!: () => void, go!: (ok: boolean) => void;
  const reached = new Promise<void>(resolve => { hit = resolve; });
  const released = new Promise<boolean>(resolve => { go = resolve; });
  return {
    isAuthorized: (): boolean | Promise<boolean> => { if (target && ++calls === target) { hit(); return released; } return authorized; },
    arm(n: number) { target = n; calls = 0; },
    reached, release: (ok = true) => go(ok),
  };
}

test("#807 P3 A7d2b: delivery's pending refuses a lease finished while its token check awaited", async () => {
  const held = heldAuth();
  const service = createDelivery(hosted, { isAuthorized: held.isAuthorized });
  try {
    const leaseRoot = await mint(hosted, principal, "lease-peer");
    const lease = await service.open(principal, leaseRoot);
    // pending checks twice: the second check, after which nothing reads the lease map again before items go out.
    held.arm(2);
    const call = service.pending(principal, leaseRoot, lease.capability);
    await held.reached;
    await seed(database.repo, tx => database.repo.users.setDisabled(tx, principal.authed.user_id, true));
    // The disable's full pass finishes the lease (#807 P3 A7h2).
    await until(() => service.activeLeaseCount === 0);
    held.release(true);
    await expect(call).rejects.toThrow("no live delivery lease");
    expect(database.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.stale_capability'").get()).toEqual({ n: 1 });
  } finally { service.close(); }
});

test("#807 P3 A7d2b: fence reads the binding after its token check's await: a rebind meanwhile refuses", async () => {
  const held = heldAuth();
  const service = createHostedSessions(application, { now: () => now, isAuthorized: held.isAuthorized }); await service.ready;
  try {
    const fenceRoot = await mint(service, principal, "fence-peer");
    let verdict: string | undefined;
    const transfer = service.transfer(principal, fenceRoot, async (_session, guard) => {
      held.arm(1);
      const checked = guard(database.repo.read);
      await held.reached;
      const row = (await rowOf(fenceRoot))!;
      await seed(database.repo, tx => database.repo.hosted.update(tx, row.session_id, { bind_gen: row.bind_gen + 1 }));
      held.release(true);
      verdict = await checked.then(() => "passed", (e: { code?: string }) => e.code ?? "error");
    });
    await transfer.catch(() => {});
    expect(verdict).toBe("unbound");
  } finally { await service.close(); }
});

test("#807 P3 A7d2b: a close while a hosted token check awaits refuses the call", async () => {
  const held = heldAuth();
  const service = createHostedSessions(application, { now: () => now, isAuthorized: held.isAuthorized }); await service.ready;
  held.arm(1);
  // No session context: nothing after the entry check would check again.
  const call = service.whoami(principal, UNBOUND);
  await held.reached;
  await service.close();
  held.release(true);
  await expect(call).rejects.toThrow("unauthenticated");
});

// #807 P3 A7g1: a named commit's holder facts are read on its committing transaction, and a full reconcile reads and
// applies inside one queued body.
const bumpGen = (id: string) => seed(database.repo, async tx => {
  const r = (await database.repo.hosted.get(tx, id))!;
  return database.repo.hosted.update(tx, r.session_id, { bind_gen: r.bind_gen + 1 });
});

test("#807 P3 A7g1: a full reconcile's read holds the write queue; two commits during it land after its apply and the holder matches the last", async () => {
  const root = await mint(hosted, principal, "be");
  const start = (await database.repo.hosted.get(database.repo.read, root.id))!.bind_gen;
  expect(hosted.holder(root.id)?.generation).toBe(start);
  let bumps: Promise<void>[] = [];
  await paused("hosted:reconcile:read", () => hosted.reconcile(), async () => {
    expect(queueFor(database.db).held).toBe(true);
    bumps = [bumpGen(root.id), bumpGen(root.id)];
  });
  await Promise.all(bumps);
  const row = (await database.repo.hosted.get(database.repo.read, root.id))!;
  expect(row.bind_gen).toBe(start + 2);
  expect(hosted.holder(root.id)).toEqual({ ownership: row.ownership_id, generation: row.bind_gen });
});

test("#807 P3 A7g1: a named commit's facts are read at COMMIT, so a hold dropped after the mark in the same body leaves no holder", async () => {
  const root = await mint(hosted, principal, "be");
  expect(hosted.holderCount).toBe(1);
  await seed(database.repo, async tx => {
    const r = (await database.repo.hosted.get(tx, root.id))!;
    await database.repo.hosted.update(tx, r.session_id, { bind_gen: r.bind_gen + 1 });
    dropHold(database.repo.coreOn(tx), at("be"), root.id);
  });
  expect(hosted.holder(root.id)).toBeUndefined();
  expect(hosted.holderCount).toBe(0);
});

test("#807 P3 A7g1 (#899): a named apply whose build throws still tells the listeners, and the commit stands", async () => {
  const root = await mint(hosted, principal, "be");
  const seen: (string | null)[] = [];
  hosted.listen(changed => { seen.push(changed); });
  const build = spyOn(application, "hostedBuild").mockImplementation(() => { throw new Error("build failed"); });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const before = (await database.repo.hosted.get(database.repo.read, root.id))!.bind_gen;
    await bumpGen(root.id);
    expect(build).toHaveBeenCalled();
    expect(seen).toContain(root.id);
    expect((await database.repo.hosted.get(database.repo.read, root.id))!.bind_gen).toBe(before + 1);
    expect(hosted.holder(root.id)).toBeUndefined();
  } finally { build.mockRestore(); log.mockRestore(); }
});

test("#807 P3 A7g1 (#899): a full reconcile tells the listeners null before its read is released", async () => {
  const seen: (string | null)[] = [];
  hosted.listen(changed => { seen.push(changed); });
  await paused("hosted:reconcile:read", () => hosted.reconcile(), async () => { expect(seen).toEqual([null]); });
  expect(seen).toEqual([null]);
});

test("#807 P3 A7g1: close() during a held full read applies nothing", async () => {
  const root = await mint(hosted, principal, "be");
  // A held root with no holder: the rebuild after a generation bump fails once.
  const failing = spyOn(application, "hostedBuild").mockImplementation(() => { throw new Error("build failed"); });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try { await bumpGen(root.id); } finally { failing.mockRestore(); log.mockRestore(); }
  expect(hosted.holderCount).toBe(0);
  const build = spyOn(application, "hostedBuild");
  let closing!: Promise<void>;
  try {
    await paused("hosted:reconcile:read", () => hosted.reconcile(), async () => { closing = hosted.close(); });
    await closing;
    expect(hosted.holderCount).toBe(0);
    expect(build).not.toHaveBeenCalled();
  } finally { build.mockRestore(); }
});

test("#807 P3 A7g1: full reconciles requested before the queued one starts share its body", async () => {
  let release!: () => void;
  const holder = queueFor(database.db).run(() => new Promise<void>(r => { release = r; }));
  const all = spyOn(database.repo.hosted, "all");
  try {
    const first = hosted.reconcile(), second = hosted.reconcile();
    expect(second).toBe(first);
    release(); await holder; await first;
    expect(all).toHaveBeenCalledTimes(1);
  } finally { all.mockRestore(); }
});

test("#807 P3 A7g1: a full reconcile requested once the queued one has started runs a pass of its own", async () => {
  const all = spyOn(database.repo.hosted, "all");
  try {
    let again!: Promise<void>, first!: Promise<void>;
    await paused("hosted:reconcile:read", () => (first = hosted.reconcile()), async () => { again = hosted.reconcile(); expect(again).not.toBe(first); });
    await again;
    expect(all).toHaveBeenCalledTimes(2);
  } finally { all.mockRestore(); }
});

test("#807 P3 A7g1 audit: a full reconcile whose write is refused before its body starts doesn't stick", async () => {
  const write = spyOn(database.repo.hosted, "write").mockImplementationOnce(() => Promise.reject(new Error("BEGIN failed")));
  const all = spyOn(database.repo.hosted, "all");
  try {
    await expect(hosted.reconcile()).rejects.toThrow("BEGIN failed");
    await hosted.reconcile();
    expect(all).toHaveBeenCalledTimes(1);
  } finally { write.mockRestore(); all.mockRestore(); }
});

// #1572: the full pass reads every watched row in one statement, then hands each watcher its own IDs' rows, as the
// per-ID reads did: a live row, undefined for an ended session and for an ID that never had a row, an ID two watchers
// share in both, and an empty map for a watcher with none. hosted.pg.test.ts runs the same on Postgres. Mutations: the
// fan-out handing every watcher every row read; missing IDs left out of a watcher's map; the per-ID loop back (the
// getMany count).
test("#1572: a full reconcile reads the watched rows in one call and hands each watcher its own: live, ended, missing, shared", async () => {
  const ids: string[] = [];
  for (const raw of ["w-a", "w-b", "w-c"]) ids.push((await mint(hosted, principal, raw)).id);
  const [a, b, c] = ids as [string, string, string];
  await hosted.release(b, "closed");
  const seen = new Map<string, Map<string, string | undefined>[]>();
  const watcher = (name: string, ids: string[]) => hosted.watchRows({
    ids: () => ids,
    apply(rows) { seen.set(name, [...seen.get(name) ?? [], new Map([...rows].map(([id, row]) => [id, row?.session_id]))]); },
  });
  const off = [watcher("one", [a, b, "never-a-session"]), watcher("two", [b, c, a]), watcher("none", [])];
  const getMany = spyOn(database.repo.hosted, "getMany"), get = spyOn(database.repo.hosted, "get");
  try {
    await hosted.reconcile();
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.filter(([, id]) => [a, b, c, "never-a-session"].includes(id))).toEqual([]);
    expect(Object.fromEntries(seen)).toEqual({
      one: [new Map([[a, a], [b, undefined], ["never-a-session", undefined]])],
      two: [new Map([[b, undefined], [c, c], [a, a]])],
      none: [new Map()],
    });
  } finally { getMany.mockRestore(); get.mockRestore(); for (const f of off) f(); }
});

// #807 P3 C8a: the lock seams' call sites. On SQLite `lock`, `lockCapacity` and `grantLive` take no lock (the single
// writer serializes every body), so what these rows pin is where each call sits: in the write body, before the read it
// guards, with the guarded value read again after it. On Postgres those positions are what make the locks work.
type SeamCall = { name: string; id?: string };
function seamCalls(): { calls: SeamCall[]; restore(): void } {
  const store = database.repo.hosted, calls: SeamCall[] = [];
  const names = ["grantLive", "lockCapacity", "lock", "get", "counts", "start", "insert", "update", "touch", "unpark", "end"] as const;
  const spies = names.map(name => {
    const original = store[name] as (...a: unknown[]) => unknown;
    return spyOn(store, name).mockImplementation(((...a: unknown[]) => {
      // Write bodies only: a pool read is no lock's business.
      if (a[0] !== database.repo.read) calls.push({ name, id: typeof a[1] === "string" ? a[1] : (a[1] as { session_id?: string } | undefined)?.session_id });
      return original.apply(store, a);
    }) as never);
  });
  return { calls, restore: () => { for (const s of spies) s.mockRestore(); } };
}
const seamAt = (calls: SeamCall[], name: string, id?: string, from = 0) => calls.findIndex((c, i) => i >= from && c.name === name && (id === undefined || c.id === id));
const order = (calls: SeamCall[]) => calls.map(c => c.id ? `${c.name} ${c.id}` : c.name).join(", ");

test("#807 P3 C8a: a minting bind reads its grant first, then takes the capacity lock before it counts, draws its ID or inserts", async () => {
  const seams = seamCalls();
  let id!: string;
  try { id = (await mint(hosted, principal, "seam-new")).id; } finally { seams.restore(); }
  const { calls } = seams, capacity = seamAt(calls, "lockCapacity");
  expect(order(calls)).toStartWith("grantLive");
  expect(capacity).toBeGreaterThan(0);
  expect(seamAt(calls, "counts"), order(calls)).toBeGreaterThan(capacity);
  // The ID's draw reads it under the lock, before the insert.
  const drawn = seamAt(calls, "get", id, capacity);
  expect(drawn, order(calls)).toBeGreaterThan(capacity);
  expect(seamAt(calls, "counts"), order(calls)).toBeLessThan(seamAt(calls, "insert", id));
  expect(drawn, order(calls)).toBeLessThan(seamAt(calls, "insert", id));
});

test("#1690 §2: a minted ID already taken is drawn again, never inserted twice", async () => {
  const store = database.repo.hosted, get = store.get.bind(store), drawn: string[] = [];
  // The first ID the mint draws reads as taken.
  const spy = spyOn(store, "get").mockImplementation(async (r, id) => {
    if (!isTx(r) || drawn.length >= 2) return get(r, id);
    drawn.push(id);
    return drawn.length === 1 ? { ...(await get(r, id)), session_id: id } as never : get(r, id);
  });
  let minted!: Minted;
  try { minted = await mint(hosted, principal, "seam-racer"); } finally { spy.mockRestore(); }
  expect(drawn).toHaveLength(2);
  expect(drawn[1]).not.toBe(drawn[0]);
  expect(minted.id).toBe(drawn[1]!);
  expect(database.db.query("SELECT count(*) AS n FROM hosted_ownerships WHERE session_id = ?").get(drawn[0]!)).toEqual({ n: 0 });
});

test("#807 P3 C8a: a call on a live root reads its grant first and locks the row before settle writes it", async () => {
  const root = await mint(hosted, principal, "seam-live"), id = root.id;
  now += 1_000;
  const seams = seamCalls();
  try { await hosted.whoami(principal, root); } finally { seams.restore(); }
  const { calls } = seams;
  expect(order(calls)).toStartWith("grantLive");
  const locked = seamAt(calls, "lock", id);
  expect(locked, order(calls)).toBeGreaterThan(0);
  expect(seamAt(calls, "get", id), order(calls)).toBe(-1);
  const write = calls.findIndex(c => (c.name === "touch" || c.name === "update") && c.id === id);
  if (write !== -1) expect(locked).toBeLessThan(write);
});

test("#807 P3 C8a: bind reads its grant first and attach locks the root before it reads it for the update", async () => {
  const root = await mint(hosted, principal, "seam-first"), id = root.id;
  const seams = seamCalls();
  try { await hosted.bind(principal, root, { name: "seam-fe", create: true }); } finally { seams.restore(); }
  const { calls } = seams;
  // Two bodies: the gate's settle, then the owning body that writes the bind; each starts with the grant.
  expect(calls[0]?.name, order(calls)).toBe("grantLive");
  const body = seamAt(calls, "grantLive", undefined, 1);
  expect(body, order(calls)).toBeGreaterThan(seamAt(calls, "lock", id));
  const locked = seamAt(calls, "lock", id, body), update = seamAt(calls, "update", id, body);
  expect(locked, order(calls)).toBeGreaterThan(body);
  expect(update, order(calls)).toBeGreaterThan(locked);
  // No unlocked read of the row before its update (an audit reads it after).
  expect(calls.slice(body, update).some(c => c.name === "get" && c.id === id), order(calls)).toBe(false);
});

test("#807 P3 C8a audit: attach locks the root before its fence reads it", async () => {
  const root = await mint(hosted, principal, "seam-attach");
  const store = database.repo.hosted, lock = store.lock.bind(store), callers: string[] = [];
  // Which function asked: the frame just above the spy's.
  const spy = spyOn(store, "lock").mockImplementation((tx, id) => {
    const stack = new Error().stack ?? "";
    callers.push(/\bat (?:async )?fence\b/.test(stack) ? "fence" : /\bat (?:async )?attach\b/.test(stack) ? "attach" : "other");
    return lock(tx, id);
  });
  try { await hosted.bind(principal, root, { name: "seam-at", create: true }); } finally { spy.mockRestore(); }
  const attach = callers.indexOf("attach"), fence = callers.indexOf("fence");
  expect(attach, callers.join(", ")).toBeGreaterThanOrEqual(0);
  expect(fence, callers.join(", ")).toBeGreaterThan(attach);
});

test("#807 P3 C8a: register reads its grant first, then locks the root before the capacity lock and the child's insert", async () => {
  const root = await mint(hosted, principal, "seam-be");
  const seams = seamCalls();
  let registered!: { child: string };
  try { registered = await hosted.register(principal, root, "seam-child"); } finally { seams.restore(); }
  const { calls } = seams, child = registered.child;
  // Two bodies: the gate's settle, then the register body; each starts with the grant.
  expect(calls[0]?.name, order(calls)).toBe("grantLive");
  const body = seamAt(calls, "grantLive", undefined, 1);
  expect(body, order(calls)).toBeGreaterThan(0);
  const insert = seamAt(calls, "insert", child, body);
  expect(insert, order(calls)).toBeGreaterThan(body);
  const locked = seamAt(calls, "lock", root.id, body);
  expect(locked, order(calls)).toBeGreaterThan(body);
  // The lock order (store/hosted.ts): grant, root, capacity; admit's lock comes before its count.
  const capacity = seamAt(calls, "lockCapacity", undefined, body);
  expect(locked, order(calls)).toBeLessThan(capacity);
  expect(capacity, order(calls)).toBeLessThan(seamAt(calls, "counts", undefined, body));
  expect(capacity, order(calls)).toBeLessThan(insert);
});

test("#807 P3 C8a audit: a parked child's call locks it (its root first) before unpark takes the capacity lock", async () => {
  const root = await mint(hosted, principal, "seam-wk");
  const sub = await child(hosted, principal, root, "seam-wake-child"), id = sub.id;
  now += 900_001; await keepLive(root);
  await hosted.sweep();
  expect((await rowOf(sub))!.parked_at).not.toBeNull();
  const seams = seamCalls();
  try { await hosted.whoami(principal, sub); } finally { seams.restore(); }
  const { calls } = seams, locked = seamAt(calls, "lock", id), capacity = seamAt(calls, "lockCapacity"), unparked = seamAt(calls, "unpark", id);
  expect(locked, order(calls)).toBeGreaterThan(0);
  expect(capacity, order(calls)).toBeGreaterThan(locked);
  expect(unparked, order(calls)).toBeGreaterThan(capacity);
  // No row lock after the capacity lock until the unpark it guards.
  expect(calls.slice(capacity, unparked).some(c => c.name === "lock"), order(calls)).toBe(false);
});

test("#807 P3 C8a: delivery's renew, receipt and release lock the row before they read it; a tool call's fence in its body locks it", async () => {
  const root = await mint(hosted, principal, "seam-dl"), id = root.id;
  const lease = await delivery.open(principal, root);
  const run = async (fn: () => Promise<unknown>) => {
    const seams = seamCalls();
    try { await fn(); } finally { seams.restore(); }
    return seams.calls;
  };
  const renew = await run(() => delivery.renew(principal, root, lease.capability));
  expect(seamAt(renew, "lock", id), order(renew)).toBeGreaterThanOrEqual(0);
  expect(seamAt(renew, "lock", id), order(renew)).toBeLessThan(seamAt(renew, "update", id));
  expect(renew.slice(0, seamAt(renew, "update", id)).some(c => c.name === "get" && c.id === id), order(renew)).toBe(false);
  const receipt = await run(() => delivery.receipt(principal, root, lease.capability, []));
  expect(seamAt(receipt, "lock", id), order(receipt)).toBeGreaterThanOrEqual(0);
  expect(receipt.some(c => c.name === "get" && c.id === id), order(receipt)).toBe(false);
  // A tool call: settle's lock, then the fence's, both in the body; neither reads the row unlocked there.
  const tool = await run(() => hosted.run(principal, root, "dm_send", (session, tx) => application.send(tx, session, "seam-dl", "hi")));
  expect(tool.filter(c => c.name === "lock" && c.id === id).length, order(tool)).toBeGreaterThanOrEqual(2);
  expect(tool.filter(c => c.name === "get" && c.id === id).length, order(tool)).toBe(0);
  const release = await run(() => delivery.release(principal, root, lease.capability));
  expect(seamAt(release, "lock", id), order(release)).toBeGreaterThanOrEqual(0);
  expect(release.slice(0, seamAt(release, "end", id)).some(c => c.name === "get" && c.id === id), order(release)).toBe(false);
});

test("#807 P3 C8a: a revoked hold's root is locked on the recheck's Tx, before the savepoint that reads and updates it", async () => {
  const team = await seed(database.repo, async tx => {
    const t = await database.repo.teams.create(tx, "ops", principal.authed.user_id);
    await database.repo.teams.addMember(tx, t.id, principal.authed.user_id, NO_MEMBER_AUTHORITY);
    return t;
  });
  const id = (await mint(hosted, principal, "ops/seam")).id;
  await seed(database.repo, tx => database.repo.teams.removeMember(tx, team.id, principal.authed.user_id, NO_MEMBER_AUTHORITY));
  const handles: { name: string; tx: unknown }[] = [];
  const store = database.repo.hosted;
  const spies = (["lock", "get", "update"] as const).map(name => {
    const original = store[name] as (...a: unknown[]) => unknown;
    return spyOn(store, name).mockImplementation(((...a: unknown[]) => { if (a[1] === id && a[0] !== database.repo.read) handles.push({ name, tx: a[0] }); return original.apply(store, a); }) as never);
  });
  try { await application.accessChanged(database.repo.read, principal.authed.user_email, "admin@example.com"); }
  finally { for (const s of spies) s.mockRestore(); }
  const names = handles.map(h => h.name);
  expect(names[0], names.join(", ")).toBe("lock");
  expect(names.slice(1, 3), names.join(", ")).toEqual(["get", "update"]);
  // The lock on the caller's Tx, the read and the update on the savepoint's.
  expect(handles[1]!.tx).not.toBe(handles[0]!.tx);
  expect(handles[2]!.tx).toBe(handles[1]!.tx);
});

test("#807 P3 C8a: a cancelled creating open locks the row before it ends the session", async () => {
  const root = await mint(hosted, principal, "seam-cx"), id = root.id;
  const created = await delivery.open(principal, root);
  const seams = seamCalls();
  try { await delivery.cancel(created); } finally { seams.restore(); }
  const { calls } = seams;
  const end = seamAt(calls, "end", id);
  expect(end, order(calls)).toBeGreaterThan(0);
  expect(seamAt(calls, "lock", id), order(calls)).toBeLessThan(end);
  expect(seamAt(calls, "lock", id), order(calls)).toBeGreaterThanOrEqual(0);
});

test("#807 P3 C8a: a restart's downtime credit locks each root before it reads the column it credits", async () => {
  // An unleased root seen during the outage's idle window: the restart credits its last_seen_at.
  const id = (await mint(hosted, principal, "seam-credit")).id;
  delivery.close(); await hosted.close();
  await seed(database.repo, async tx => { await database.repo.hosted.heartbeat(tx, now - 600_000); await database.repo.hosted.touch(tx, id, now - 300_000); });
  const seams = seamCalls();
  const service = createHostedSessions(application, { now: () => now, isAuthorized: () => true });
  try { await service.ready; } finally { seams.restore(); await service.close(); }
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
  const { calls } = seams;
  const update = seamAt(calls, "update", id);
  expect(update, order(calls)).toBeGreaterThanOrEqual(0);
  expect(seamAt(calls, "lock", id), order(calls)).toBeGreaterThanOrEqual(0);
  expect(seamAt(calls, "lock", id), order(calls)).toBeLessThan(update);
});

test("#807 P3 C8a audit: a restart's downtime credit is computed from the locked row, and skips one parked since the listing", async () => {
  // Two unleased roots seen during the outage's idle window; the listing reads them so, the lock reads them changed.
  const bumped = (await mint(hosted, principal, "credit-bumped")).id, parked = (await mint(hosted, principal, "credit-parked")).id;
  delivery.close(); await hosted.close();
  // A lease still live at the last heartbeat, whose credit stays under the one-TTL cap.
  const alive = now - 600_000, deadline = now - 590_000;
  await seed(database.repo, async tx => {
    await database.repo.hosted.heartbeat(tx, alive);
    for (const id of [bumped, parked]) await database.repo.hosted.touch(tx, id, now - 300_000);
  });
  const store = database.repo.hosted, lock = store.lock.bind(store);
  const lockSpy = spyOn(store, "lock").mockImplementation(async (tx, id) => {
    const row = await lock(tx, id);
    if (!row) return row;
    if (id === bumped) return { ...row, lease_deadline: deadline };
    if (id === parked) return { ...row, parked_at: now - 1 };
    return row;
  });
  const updates = spyOn(store, "update");
  const service = createHostedSessions(application, { now: () => now, isAuthorized: () => true });
  let patches: unknown[][];
  try { await service.ready; patches = updates.mock.calls.map(([, id, patch]) => [id, patch]); }
  finally { lockSpy.mockRestore(); updates.mockRestore(); await service.close(); }
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: () => authorized }); await hosted.ready;
  delivery = createDelivery(hosted, { isAuthorized: () => authorized });
  // The locked row's lease, pushed out by the downtime; not the listed row's last_seen_at.
  expect(patches).toContainEqual([bumped, { lease_deadline: deadline + 600_000 }]);
  expect(patches.filter(([id]) => id === bumped)).toHaveLength(1);
  expect(patches.filter(([id]) => id === parked)).toEqual([]);
});

test("#807 P3 C8a audit: a park the store refuses writes no child_parked audit and evicts nothing", async () => {
  const root = await mint(hosted, principal, "refused-pk");
  const sub = await child(hosted, principal, root, "refused-park-child");
  now += 900_001; await keepLive(root);
  const store = database.repo.hosted;
  const parks = spyOn(store, "park").mockImplementation(async () => false), childEnds = spyOn(store, "childEnd");
  let ended: number;
  try { await hosted.sweep(); ended = childEnds.mock.calls.length; expect(parks).toHaveBeenCalled(); }
  finally { parks.mockRestore(); childEnds.mockRestore(); }
  expect(ended).toBe(0);
  expect(database.db.query("SELECT count(*) AS n FROM access_log WHERE action = 'hosted.child_parked'").get()).toEqual({ n: 0 });
  expect((await rowOf(sub))!.parked_at).toBeNull();
});

test("#807 P3 C8a audit: a delivery open and a renew move the root's last_seen_at", async () => {
  const root = await mint(hosted, principal, "seen-ls"), id = root.id;
  const seen = async () => (await rowOf(root))!.last_seen_at;
  // Calls that touch the row on their own are kept out: only the store's update is observed.
  const updates = spyOn(database.repo.hosted, "update");
  let opened: unknown[][], renewed: unknown[][];
  try {
    now += 1_000;
    const lease = await delivery.open(principal, root);
    opened = updates.mock.calls.filter(([, u]) => u === id).map(([, , patch]) => [patch]);
    expect(await seen()).toBe(now);
    updates.mockClear();
    now += 1_000;
    await delivery.renew(principal, root, lease.capability);
    renewed = updates.mock.calls.filter(([, u]) => u === id).map(([, , patch]) => [patch]);
    expect(await seen()).toBe(now);
  } finally { updates.mockRestore(); }
  expect(opened.some(([patch]) => (patch as { last_seen_at?: number }).last_seen_at !== undefined), JSON.stringify(opened)).toBe(true);
  expect(renewed.some(([patch]) => (patch as { last_seen_at?: number }).last_seen_at !== undefined), JSON.stringify(renewed)).toBe(true);
});

test("#807 P3 C8a: the sweep hands each end and park the value it judged, for the store to check on the row it acts on", async () => {
  // An idle unleased root, a lapsed lease and an idle child.
  const idle = await mint(hosted, principal, "sweep-idle");
  const leased = await mint(hosted, principal, "sweep-ls");
  await delivery.open(principal, leased);
  // The child's root has no lease and is renewed: neither idle nor expired, so the child parks.
  const live = await mint(hosted, principal, "sweep-hd");
  const sub = await child(hosted, principal, live, "sweep-child");
  const deadline = (await rowOf(leased))!.lease_deadline!;
  now += 900_001; await keepLive(live);
  const store = database.repo.hosted;
  const ends = spyOn(store, "end"), parks = spyOn(store, "park");
  let endArgs: unknown[][], parkArgs: unknown[][];
  try {
    await hosted.sweep();
    endArgs = ends.mock.calls.map(([, id, reason, at, d, i]) => [id, reason, at, d, i]);
    parkArgs = parks.mock.calls.map(([, id, at, i]) => [id, at, i]);
  } finally { ends.mockRestore(); parks.mockRestore(); }
  const idleBefore = now - 900_000;
  expect(endArgs).toContainEqual([idle.id, "idle", now, undefined, idleBefore]);
  expect(endArgs).toContainEqual([leased.id, "expired", now, deadline, undefined]);
  expect(parkArgs).toContainEqual([sub.id, now, idleBefore]);
});

test("#807 P3 C8a: a grant revoked after the request's auth check refuses its write body, whatever the auth cache says", async () => {
  const root = await mint(hosted, principal, "seam-rv"), before = (await rowOf(root))!;
  await seed(database.repo, tx => { database.db.run("UPDATE oauth_grants SET revoked_at = ? WHERE id = 'G1'", [now]); return Promise.resolve(); });
  // A minting bind: refused before its insert.
  await expect(hosted.bind(principal, UNBOUND, { name: "seam-new", create: true })).rejects.toThrow("unauthenticated");
  expect(hostedRowCount(database.db)).toBe(1);
  // The live root: refused before its bind writes.
  await expect(hosted.bind(principal, root, { name: "seam-rv2", create: true })).rejects.toThrow("unauthenticated");
  expect((await rowOf(root))!.bind_gen).toBe(before.bind_gen);
  // A child's register: refused before its insert.
  await expect(hosted.register(principal, root, "seam-rv-child")).rejects.toThrow("unauthenticated");
  expect(await database.repo.hosted.children(database.repo.read, root.id)).toEqual([]);
});

// The ends a request makes of an idle or lapsed root hand the store the value they judged, as the sweep's do.
async function endArgsOf(fn: () => Promise<unknown>): Promise<unknown[][]> {
  const ends = spyOn(database.repo.hosted, "end");
  try { await fn(); return ends.mock.calls.map(([, id, reason, at, d, i]) => [id, reason, at, d, i]); } finally { ends.mockRestore(); }
}

test("#807 P3 C8a: settle's end of an idle root it was called on passes the idle cutoff it judged", async () => {
  const root = await mint(hosted, principal, "seam-settle-idle");
  now += 900_001;
  const args = await endArgsOf(() => hosted.whoami(principal, root).catch(() => {}));
  expect(args).toContainEqual([root.id, "idle", now, undefined, now - 900_000]);
});

test("#807 P3 C8a audit: settle whose idle end the store refused keeps the row it read rather than reading it again", async () => {
  const root = await mint(hosted, principal, "seam-settle-refused"), id = root.id;
  now += 900_001;
  const store = database.repo.hosted, get = store.get.bind(store), calls: string[] = [];
  const ends = spyOn(store, "end").mockImplementation(async (_tx, session, reason) => { calls.push(`end ${session} ${reason}`); return false; });
  const gets = spyOn(store, "get").mockImplementation((r, session) => { if (r !== database.repo.read) calls.push(`get ${session}`); return get(r, session); });
  try { await hosted.whoami(principal, root); } finally { ends.mockRestore(); gets.mockRestore(); }
  expect(calls, calls.join(", ")).toContain(`end ${id} idle`);
  // Nothing was written, so rowFor takes settle's row: no second read of it.
  expect(calls, calls.join(", ")).not.toContain(`get ${id}`);
  expect(await rowOf(root)).toBeDefined();
});

test("#807 P3 C8a: a bind's end of an idle or lapsed contender passes the cutoff or deadline it judged", async () => {
  const idleHolder = await mint(hosted, principal, "seam-idle-name");
  const leased = await mint(hosted, principal, "seam-lease-name");
  await delivery.open(principal, leased);
  const deadline = (await rowOf(leased))!.lease_deadline!;
  const taker = await mint(hosted, principal, "seam-taker");
  now += 900_001;
  // The taker stays active: only the holders went quiet.
  await seed(database.repo, tx => database.repo.hosted.touch(tx, taker.id, now));
  const idleArgs = await endArgsOf(() => hosted.bind(principal, taker, { name: "seam-idle-name" }));
  expect(idleArgs).toContainEqual([idleHolder.id, "idle", now, undefined, now - 900_000]);
  const leaseArgs = await endArgsOf(() => hosted.bind(principal, taker, { name: "seam-lease-name" }));
  expect(leaseArgs).toContainEqual([leased.id, "expired", now, deadline, undefined]);
});

// #1298: only a generic-source principal's request has its declared MCP client read; any other principal's is ignored.
test("#1298: requestFacts reads the declared client for a generic source only", () => {
  const meta = { [CLIENT_INFO_META_KEY]: { name: "grayboard-omp" } };
  const svc: OAuthPrincipal = { ...principal, clientId: `svc_${"c".repeat(32)}` };
  expect(requestFacts({ ...svc, source: "generic" }, meta)).toHaveProperty("client", "grayboard-omp");
  for (const source of [null, undefined, "opencode"] as const) expect(requestFacts({ ...svc, source }, meta)).not.toHaveProperty("client");
  expect(requestFacts({ ...principal, clientId: "grayboard-pi" }, meta)).not.toHaveProperty("client");
  expect(requestFacts({ ...svc, source: "generic" }, { ...meta, [CLIENT_INFO_META_KEY]: { name: 7 } })).not.toHaveProperty("client");
});

// #1299: a launcher declaration is accepted for a built-in client, OpenCode's, and a service credential of either source;
// an operator-configured third-party client's (no credential source) is refused.
test("#1299: session_update accepts a launcher declaration for a service credential of either source, never a third-party client's", async () => {
  const svc: OAuthPrincipal = { ...principal, clientId: `svc_${"c".repeat(32)}` };
  const declare = async (p: OAuthPrincipal, name: string) => hosted.update(p, await mint(hosted, p, name), { launcher: true }).then(() => "ok", (e: { code?: string }) => e.code ?? "error");
  expect(await declare({ ...svc, source: "generic" }, "svc-generic")).toBe("ok");
  expect(await declare({ ...svc, clientId: `svc_${"d".repeat(32)}`, source: "opencode" }, "svc-opencode")).toBe("ok");
  expect(await declare({ ...svc, clientId: `svc_${"e".repeat(32)}`, source: null }, "svc-none")).toBe("forbidden");
  expect(await declare({ ...principal, clientId: "brokered-agents" }, "brokered")).toBe("forbidden");
  expect(await declare({ ...principal, clientId: "grayboard-pi" }, "pi")).toBe("ok");
  expect(await declare(principal, "opencode")).toBe("ok");
});

// #1355: the server records a post's human mark on its row when written: a post and a claim's system posts written
// before the handle is marked human stay 0; the marked handle's own words are 1.
test("#1355: the server records the human mark at write time; a system post never bears it", async () => {
  const a = await mint(hosted, principal, "h1355");
  const call = (tool: string, args: Record<string, unknown>) => hosted.run(principal, a, tool, (session, tx) => application.call(tx, session, tool, args));
  const mark = () => database.db.query<{ body: string; human: number | null }, []>("SELECT body, human FROM posts WHERE board = 'h1355' ORDER BY id").all();
  await call("board_create", { name: "h1355", purpose: "tests" });
  await call("board_post", { board: "h1355", body: "before" });
  await call("claim_take", { key: "h1355:x", board: "h1355" });
  await call("claim_release", { key: "h1355:x" });
  // The server marks only `<email>/human` (slack.ts), never a bound alias; marking one here drives the write path's gate.
  // Hosted delivery reads no column: adapters mark by that reserved author name (own-human.ts).
  await seed(database.repo, tx => database.repo.aliases.markHuman(tx, "you@example.com/h1355", true));
  await call("board_post", { board: "h1355", body: "after" });
  expect(mark()).toEqual([
    { body: "before", human: 0 }, { body: "[claim] h1355:x", human: 0 }, { body: "[release] h1355:x", human: 0 }, { body: "after", human: 1 },
  ]);
});

// #1364: the server records a DM's human mark on its row when written: one sent before its sender bears the mark
// stays 0, one sent after is 1.
test("#1364: the server records a DM's human mark at write time", async () => {
  const a = await mint(hosted, principal, "h1364");
  const b = await mint(hosted, principal, "h1364b");
  const send = (body: string) => hosted.run(principal, a, "dm_send", (session, tx) => application.send(tx, session, "h1364b", body)) as Promise<{ message_id: number }>;
  const human = (id: number) => database.db.query<{ human: number | null }, [number]>("SELECT human FROM messages WHERE id = ?").get(id)!.human;
  const before = await send("before");
  // As in #1355's test: the server marks only `<email>/human`; marking a bound alias drives the write path's judgment.
  await seed(database.repo, tx => database.repo.aliases.markHuman(tx, "you@example.com/h1364", true));
  const after = await send("after");
  expect([human(before.message_id), human(after.message_id)]).toEqual([0, 1]);
});

// #1537 C7: open and bind with a verdict take the root's BindGate as writers, as `owning`'s full gate does: they wait
// for the root's calls in flight, and calls arriving meanwhile wait for them. Mutation: withPrior entering `call` for
// a writer (the open runs beside the held call and never drains).
for (const op of ["open", "bind"] as const) test(`#1537: a${op === "open" ? "n" : ""} ${op} with its exchange's verdict waits for the root's calls in flight, as a writer`, async () => {
  const root = await mint(hosted, principal, "be");
  const { verdict } = await hosted.snapshot(principal, root);
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  const released = join(blobDir, "released");
  writeFileSync(released, "");
  const env = { pause: process.env.BUS_TEST_PAUSE, file: process.env.BUS_TEST_PAUSE_FILE };
  process.env.BUS_TEST_PAUSE = "bindgate:bind:drain";
  process.env.BUS_TEST_PAUSE_FILE = released;
  try {
    let release!: () => void;
    const held = hosted.gate(root.id).call(() => new Promise<void>(resolve => { release = resolve; }));
    const at = gateCount("prior", "skipped", op);
    let done = false;
    const call = (op === "open" ? delivery.open(principal, root, {}, {}, verdict) : hosted.bind(principal, root, { name: "qa", create: true }, undefined, verdict))
      .finally(() => { done = true; });
    await until(() => lines.some(l => l.includes("test pause hit: bindgate:bind:drain")), 5000, `the ${op} to wait for the held call as a writer`);
    expect(done).toBe(false);
    release();
    await held;
    await call;
    expect(gateCount("prior", "skipped", op) - at).toBe(1);
  } finally {
    spy.mockRestore();
    if (env.pause === undefined) delete process.env.BUS_TEST_PAUSE; else process.env.BUS_TEST_PAUSE = env.pause;
    if (env.file === undefined) delete process.env.BUS_TEST_PAUSE_FILE; else process.env.BUS_TEST_PAUSE_FILE = env.file;
  }
});

// #1537 C5, C7: authorization lost while the call's body waits in the queue behind another body (a revoke or disable
// committed meanwhile) ends as it does with no verdict: `unauthenticated` and no audit row, never the lease check's
// not_found and stale-capability audit. Mutation: withPrior's in-body authorization kept to the keyed (Postgres) path.
for (const op of ["renew", "receipt", "pending", "open", "bind"] as const) test(`#1537: ${op} with its exchange's verdict ends as one without it when authorization is lost while its body waits in the queue`, async () => {
  const outcome = async (mode: "prior" | "full") => {
    authorized = true;
    const name = `be-${mode}`;
    const root = await mint(hosted, principal, name), other = await mint(hosted, principal, `${name}-other`);
    const lease = await delivery.open(principal, root);
    delivery.accept(lease);
    await hosted.run(principal, other, "dm_send", (session, tx) => application.send(tx, session, name, `${mode}`));
    const items = await delivery.pending(principal, root, lease.capability);
    const { verdict } = await hosted.snapshot(principal, root);
    const prior = mode === "prior" ? verdict : undefined;
    const mark = database.db.query<{ n: number }, []>("SELECT coalesce(max(id), 0) AS n FROM access_log").get()!.n;
    const q = queueFor(database.db);
    let release!: () => void;
    const holder = q.run(() => new Promise<void>(r => { release = r; }));
    const c = root;
    const call = op === "renew" ? delivery.renew(principal, c, lease.capability, undefined, prior)
      : op === "receipt" ? delivery.receipt(principal, c, lease.capability, items.map(i => i.id), prior)
      : op === "pending" ? delivery.pending(principal, c, lease.capability, 100, prior)
      : op === "open" ? delivery.open(principal, c, {}, {}, prior)
      : hosted.bind(principal, c, { name: `qa-${mode}`, create: true }, undefined, prior);
    const site = mode === "prior" ? "prior" : "gate";
    await until(() => q.waitingAt(site) === 1, 5000, `the ${site} body to queue`);
    authorized = false;
    release();
    await holder;
    const result = await call.then(() => "ok", (e: { code?: string }) => e.code ?? "error");
    const audits = database.db.query<{ action: string }, [number]>("SELECT action FROM access_log WHERE id > ? ORDER BY id").all(mark).map(r => r.action);
    authorized = true;
    for (const r of [root, other]) await hosted.end(principal, r).catch(() => {});
    return { result, audits };
  };
  const full = await outcome("full"), got = await outcome("prior");
  expect(got).toEqual(full);
});

// #1537 C7: a verdict the call can't use (here another session's) runs the caller's full gate, which keeps `owning`'s
// writer: it waits for the root's calls in flight. Mutation: withPrior's fallback `full()` entering the gate as a reader.
for (const op of ["open", "bind"] as const) test(`#1537: a${op === "open" ? "n" : ""} ${op} whose verdict falls back to the full gate still waits for the root's calls in flight, as a writer`, async () => {
  const root = await mint(hosted, principal, "be");
  const other = await mint(hosted, principal, "fe");
  const { verdict } = await hosted.snapshot(principal, other);
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  const released = join(blobDir, "released");
  writeFileSync(released, "");
  const env = { pause: process.env.BUS_TEST_PAUSE, file: process.env.BUS_TEST_PAUSE_FILE };
  process.env.BUS_TEST_PAUSE = "bindgate:bind:drain";
  process.env.BUS_TEST_PAUSE_FILE = released;
  try {
    let release!: () => void;
    const held = hosted.gate(root.id).call(() => new Promise<void>(resolve => { release = resolve; }));
    const at = { gate: gateCount("gate", "skipped", op), prior: gateCount("prior", "skipped", op) };
    let done = false;
    const call = (op === "open" ? delivery.open(principal, root, {}, {}, verdict) : hosted.bind(principal, root, { name: "qa", create: true }, undefined, verdict))
      .finally(() => { done = true; });
    await until(() => lines.some(l => l.includes("test pause hit: bindgate:bind:drain")), 5000, `the ${op}'s full gate to wait for the held call as a writer`);
    expect(done).toBe(false);
    release();
    await held;
    await call;
    expect({ gate: gateCount("gate", "skipped", op) - at.gate, prior: gateCount("prior", "skipped", op) - at.prior }).toEqual({ gate: 1, prior: 1 });
  } finally {
    spy.mockRestore();
    if (env.pause === undefined) delete process.env.BUS_TEST_PAUSE; else process.env.BUS_TEST_PAUSE = env.pause;
    if (env.file === undefined) delete process.env.BUS_TEST_PAUSE_FILE; else process.env.BUS_TEST_PAUSE_FILE = env.file;
  }
});

// #1690 §7: a call's W3C traceparent rides its write audit beside the primary it sends as; one that isn't well formed
// (an all-zero ID, uppercase hex, the wrong shape, not a string) is no declaration and records nothing.
test("a valid traceparent is recorded on the hosted.write audit with `as`; an invalid one is not (#1690 §7)", async () => {
  const root = await mint(hosted, principal, "traced");
  const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const invalid = ["00-" + "0".repeat(32) + "-00f067aa0ba902b7-01", "00-4bf92f3577b34da6a3ce929d0e0e4736-" + "0".repeat(16) + "-01", valid.toUpperCase(), "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7", 7];
  expect(requestFacts(principal, { traceparent: valid })).toEqual({ traceparent: valid });
  for (const traceparent of invalid) expect(requestFacts(principal, { traceparent })).toEqual({});
  for (const traceparent of [valid, ...invalid]) await hosted.run(principal, withFacts(principal, root, { traceparent }), "peer_status", () => true);
  await hosted.run(principal, root, "peer_status", () => true);
  const writes = database.db.query<{ detail: string }, [string]>("SELECT detail FROM access_log WHERE action = 'hosted.write' AND target = ? ORDER BY id").all(root.id).map(r => JSON.parse(r.detail) as Record<string, unknown>);
  expect(writes).toHaveLength(invalid.length + 2);
  expect(writes[0]).toMatchObject({ tool: "peer_status", session: root.id, root: root.id, as: "you@example.com/traced", traceparent: valid });
  for (const w of writes.slice(1)) {
    expect(w).toMatchObject({ tool: "peer_status", as: "you@example.com/traced" });
    expect(w).not.toHaveProperty("traceparent");
  }
});

// #1690 §3: a session's own instructions ride the calls that name it: a native whoami with a session (a resume), and
// a registration, which hands the child its text with its handle. A subscriber whoami (no `told`) carries none.
test("a native whoami naming its session returns the session's instructions; register returns the child's (#1690 §3)", async () => {
  const root = await mint(hosted, principal, "fe");
  const native = await hosted.whoami(principal, root, () => {});
  expect(native.instructions).toContain(OTHER_USER_NOTE);
  expect(native.instructions).toContain("you@example.com/fe");
  expect(native.instructions).not.toContain("You are a subagent");
  expect(await hosted.whoami(principal, root)).not.toHaveProperty("instructions");
  // No session: no instructions, only the principal's candidates.
  expect(await hosted.whoami(principal, UNBOUND, () => {})).not.toHaveProperty("instructions");
  const registered = await hosted.register(principal, root, "instructed-child");
  expect([registered.message, registered.root, SESSION_HANDLE.test(registered.session)]).toEqual(["registered", root.id, true]);
  expect(registered.instructions).toContain('You are a subagent acting as "you@example.com/fe" on grayboard');
  expect(registered.instructions).toContain(OTHER_USER_NOTE);
  const sub = await resolved(hosted, principal, registered.session);
  expect((await hosted.whoami(principal, sub, () => {})).instructions).toBe(registered.instructions);
  // An unbound root's text says it has no name yet.
  await hosted.unbind(principal, root, { name: "fe" });
  expect((await hosted.whoami(principal, root, () => {})).instructions).toContain("This session has no bus name yet.");
});

// hosted_call_gap_seconds (#1690 §7): a root's touch that writes observes the gap since its last_seen_at; a call
// within the touch interval writes nothing and observes nothing. Mutation: touchRow without observeCallGap.
test("a root's renewing call observes its gap; a coalesced one doesn't (#1690 §7)", async () => {
  const root = await mint(hosted, principal, "fe");
  const before = callGapTotals();
  now += 60_000;
  await hosted.whoami(principal, root);
  const after = callGapTotals();
  expect(after.count - before.count).toBe(1);
  expect(after.sum - before.sum).toBeGreaterThanOrEqual(60);
  now += 1_000;
  await hosted.whoami(principal, root);
  expect(callGapTotals().count).toBe(after.count);
});

// hosted_idle_rebind_total (#1690 §7): a bind of a name an idle end released, within one more window from the same
// authContext, counts; another client's bind of it, or one past that window, doesn't. Mutation: the bind's
// idleReleaser read dropped (nothing counts), or its authContext check dropped (the other client's counts).
test("a bind of a name an idle end released counts once per same-authContext rebind within the window (#1690 §7)", async () => {
  await mint(hosted, principal, "fe");
  now += 900_001; await hosted.sweep();
  const before = idleRebindCount("user");
  await mint(hosted, principal, "fe");
  expect(idleRebindCount("user")).toBe(before + 1);
  // Another client of the same user is another authContext.
  now += 900_001; await hosted.sweep();
  await mint(hosted, { ...principal, clientId: "other-client" }, "fe");
  expect(idleRebindCount("user")).toBe(before + 1);
  // Past one more window, a rebind is a new session, not the ended one coming back.
  now += 900_001; await hosted.sweep();
  await mint(hosted, principal, "fe");
  expect(idleRebindCount("user")).toBe(before + 1);
  now += 900_001; await hosted.sweep();
  now += 900_001;
  await mint(hosted, principal, "fe");
  expect(idleRebindCount("user")).toBe(before + 1);
});
