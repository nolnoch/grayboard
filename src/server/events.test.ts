// The events view's poll read (docs/server-events.md §1-§4) over a SQLite store: sources, the cursor, paging,
// truncation, the read rule and that a read consumes nothing. The wire (events/*, frames, both stores) is
// tests/integration/events.test.ts's.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication, type ApplicationSession } from "./application.ts";
import { openDatabase } from "./db.ts";
import { EVENT_ERRORS, EventsRefusal, POLL_MAX_EVENTS, POLL_SCAN_ROWS, decodeCursor, encodeCursor, pageOptions, parseSource, readPage, type EventDeps } from "./events.ts";
import { inboxAddressUri } from "../shared/source_uri.ts";
import { openAccess, setAccess } from "../core/boards.ts";
import type { AuthedUser } from "./auth.ts";
import { AppSession } from "../../tests/support/app_session.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";
import { NO_MEMBER_AUTHORITY } from "./store/identity.ts";

let store: ReturnType<typeof openDatabase>;
let application: ReturnType<typeof createApplication>;
let dir: string;
let alice: AuthedUser;
let bob: AuthedUser;
let carol: AuthedUser;
let clock: number;

const DAY = 86_400_000;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gb-events-"));
  store = openDatabase(scratchDbPath(), { blobDir: dir });
  setAccess(store.db, openAccess(store.db));
  clock = Date.now();
  application = createApplication(store.repo, { retentionDays: 30 });
  const user = async (email: string): Promise<AuthedUser> => {
    const u = await seed(store.repo, tx => store.repo.users.upsertByEmail(tx, email, null));
    return { user_id: u.id, user_email: email, kind: "user", session_id: 0 };
  };
  alice = await user("alice@example.com");
  bob = await user("bob@example.com");
  carol = await user("carol@example.com");
});
afterEach(async () => {
  await application.stopExpiry();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

// A session with the hosted ownership a root's start writes: the authContext (user, client) an address source is
// judged by (#1690 §5).
async function open(user: AuthedUser, name: string | null, client = "test") {
  const s = new AppSession(application, store.repo, user, name, { client });
  await s.connect();
  await seed(store.repo, tx => store.repo.hosted.start(tx, s.session.sessionId!, user.user_id, client, clock));
  return s;
}
// alice and bob share a collaborative team: a write of one wakes the other (msg.wake), so it isn't ungranted.
async function collaborate() {
  await seed(store.repo, async tx => {
    const eng = await store.repo.teams.create(tx, "eng", alice.user_id);
    await store.repo.teams.addMember(tx, eng.id, alice.user_id, NO_MEMBER_AUTHORITY);
    await store.repo.teams.addMember(tx, eng.id, bob.user_id, NO_MEMBER_AUTHORITY);
    await store.repo.teams.setPolicy(tx, eng.id, "collaborative");
  });
}
// The application's deps with a clock the test moves.
const deps = (): EventDeps => ({ ...application.eventDeps, now: () => clock });
async function page(session: ApplicationSession, uri: string, cursor: string | null, opts: { maxEvents?: number; maxAgeMs?: number } = {}) {
  const r = store.repo.read;
  return readPage(deps(), r, await application.eventReader(r, session), parseSource(uri), cursor, pageOptions(opts, deps().now()));
}
async function refusal(run: () => Promise<unknown>): Promise<number> {
  try { await run(); } catch (e) { if (e instanceof EventsRefusal) return e.code; throw e; }
  throw new Error("not refused");
}

test("sources: only canonical URIs; another shape is InvalidParams", async () => {
  expect(parseSource("grayboard://boards/e2e")).toEqual({ kind: "board", uri: "grayboard://boards/e2e", board: "e2e" });
  expect(parseSource("grayboard://inbox")).toEqual({ kind: "inbox", uri: "grayboard://inbox" });
  expect(parseSource("grayboard://claims").kind).toBe("claims");
  expect(parseSource("grayboard://peers").kind).toBe("peers");
  const uri = inboxAddressUri("alice@example.com/be");
  expect(uri).toBe("grayboard://inbox/alice%40example.com%2Fbe");
  expect(parseSource(uri)).toEqual({ kind: "address", uri, address: "alice@example.com/be" });
  for (const bad of ["grayboard://inbox/alice@example.com/be", "grayboard://inbox/", "grayboard://boards/E2E", "grayboard://boards/e2e/", "https://x", 7, "grayboard://inbox/%E0%A4%A"]) {
    expect(await refusal(async () => parseSource(bad))).toBe(EVENT_ERRORS.InvalidParams);
  }
});

test("cursor: another source's, a forged shape and a non-string are InvalidParams; null is no cursor", async () => {
  const board = parseSource("grayboard://boards/e2e");
  expect(decodeCursor(board, null)).toBeNull();
  expect(decodeCursor(board, undefined)).toBeNull();
  const ok = encodeCursor({ u: board.uri, p: { "": 3 }, t: 5 });
  expect(decodeCursor(board, ok)).toEqual({ u: board.uri, p: { "": 3 }, t: 5 });
  for (const bad of [encodeCursor({ u: "grayboard://claims", p: { "": 3 }, t: 5 }), encodeCursor({ u: board.uri, p: { "": -1 }, t: 5 }), encodeCursor({ u: board.uri, p: { "": 1.5 }, t: 5 }), "not json", 4]) {
    expect(await refusal(async () => decodeCursor(board, bad))).toBe(EVENT_ERRORS.InvalidParams);
  }
  expect(pageOptions({}, 0).maxEvents).toBe(50);
  expect(pageOptions({ maxEvents: 1000 }, 0).maxEvents).toBe(POLL_MAX_EVENTS);
  expect(await refusal(async () => pageOptions({ maxEvents: 0 }, 0))).toBe(EVENT_ERRORS.InvalidParams);
  expect(await refusal(async () => pageOptions({ maxAgeMs: -1 }, 0))).toBe(EVENT_ERRORS.InvalidParams);
});

test("a board: a null cursor is the head with no events; later posts come back in order, marked as board_read marks them", async () => {
  await collaborate();
  const a = await open(alice, "be");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  await a.call("board_post", { board: "e2e", body: "before" });
  // An unbound principal reads a board it sees.
  const b = await open(bob, null);
  const start = await page(b.session, "grayboard://boards/e2e", null);
  expect(start).toMatchObject({ events: [], truncated: false, hasMore: false });
  await a.call("board_post", { board: "e2e", body: "one" });
  await a.call("board_post", { board: "e2e", body: "two" });
  await a.call("board_post", { board: "e2e", body: "three" });
  const first = await page(b.session, "grayboard://boards/e2e", start.cursor, { maxEvents: 2 });
  expect(first.events.map(e => (e.event.data.record as { body: string }).body)).toEqual(["one", "two"]);
  expect(first.hasMore).toBe(true);
  const [one] = first.events;
  expect(one!.event).toMatchObject({ name: "record", eventId: `post:${one!.event.data.id}`, data: { kind: "post", uri: "grayboard://boards/e2e", record: { author: "alice@example.com/be", other_user: true } } });
  expect(Date.parse(one!.event.timestamp)).toBeGreaterThan(0);
  // A frame's cursor resumes just past its event.
  expect((await page(b.session, "grayboard://boards/e2e", one!.cursor)).events.map(e => (e.event.data.record as { body: string }).body)).toEqual(["two", "three"]);
  const rest = await page(b.session, "grayboard://boards/e2e", first.cursor);
  expect(rest.events.map(e => (e.event.data.record as { body: string }).body)).toEqual(["three"]);
  expect(rest.hasMore).toBe(false);
  expect((await page(b.session, "grayboard://boards/e2e", rest.cursor)).events).toEqual([]);
  // The writer's own post carries no other_user.
  const mine = await page(a.session, "grayboard://boards/e2e", start.cursor, { maxEvents: 1 });
  expect(mine.events[0]!.event.data.record).not.toHaveProperty("other_user");
});

test("an ungranted row is skipped, and the cursor still moves past it", async () => {
  const a = await open(alice, "be");
  const b = await open(bob, "fe");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  const start = await page(b.session, "grayboard://boards/e2e", null);
  const inbox = await page(b.session, "grayboard://inbox", null);
  await a.call("board_post", { board: "e2e", body: "no grant" });
  await a.send("bob@example.com/fe", "no grant either");
  const posts = await page(b.session, "grayboard://boards/e2e", start.cursor);
  expect(posts).toMatchObject({ events: [], hasMore: false });
  expect(posts.cursor).not.toBe(start.cursor);
  expect((await page(b.session, "grayboard://inbox", inbox.cursor)).events).toEqual([]);
  // Still readable by tool, marked.
  expect((await b.history()).map(m => [m.body, m.ungranted])).toEqual([["no grant either", true]]);
});

test("a missing board and a hidden one answer alike: Forbidden", async () => {
  const b = await open(bob, null);
  expect(await refusal(() => page(b.session, "grayboard://boards/nowhere", null))).toBe(EVENT_ERRORS.Forbidden);
});

test("truncated: a cursor older than retention, or past the maxAgeMs floor, which skips the older rows", async () => {
  const a = await open(alice, "be");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  const start = await page(a.session, "grayboard://boards/e2e", null);
  await a.call("board_post", { board: "e2e", body: "one" });
  expect((await page(a.session, "grayboard://boards/e2e", start.cursor)).truncated).toBe(false);
  // The floor passes the cursor and the post: truncated, and the post is skipped though the cursor moves past it.
  clock += 10_000;
  const floored = await page(a.session, "grayboard://boards/e2e", start.cursor, { maxAgeMs: 5_000 });
  expect(floored).toMatchObject({ events: [], truncated: true, hasMore: false });
  expect((await page(a.session, "grayboard://boards/e2e", floored.cursor)).events).toEqual([]);
  // maxAgeMs ignored with a null cursor.
  expect((await page(a.session, "grayboard://boards/e2e", null, { maxAgeMs: 0 })).truncated).toBe(false);
  clock += 31 * DAY;
  const pruned = await page(a.session, "grayboard://boards/e2e", start.cursor);
  expect(pruned.truncated).toBe(true);
  // Its start keeps the request's position, its time moved to the cutoff: the same gap isn't reported from it again.
  expect(decodeCursor(parseSource("grayboard://boards/e2e"), pruned.start)!.p).toEqual(decodeCursor(parseSource("grayboard://boards/e2e"), start.cursor)!.p);
  expect((await page(a.session, "grayboard://boards/e2e", pruned.start)).truncated).toBe(false);
});

test("an inbox: a bound session's DMs per address, never consumed; unbound is Forbidden", async () => {
  await collaborate();
  const a = await open(alice, "be");
  const b = await open(bob, "fe");
  const start = await page(a.session, "grayboard://inbox", null);
  await b.send("alice@example.com/be", "hello");
  const got = await page(a.session, "grayboard://inbox", start.cursor);
  expect(got.events.map(e => e.event.data)).toEqual([expect.objectContaining({ kind: "dm", uri: "grayboard://inbox", record: expect.objectContaining({ sender: "bob@example.com/fe", body: "hello", other_user: true }) })]);
  // A read moves nothing: dm_inbox still lists it, and a second read from the same cursor returns it again.
  expect((await a.inbox()).unanswered.map(m => m.body)).toEqual(["hello"]);
  expect((await page(a.session, "grayboard://inbox", start.cursor)).events).toHaveLength(1);
  const unbound = await open(alice, null);
  expect(await refusal(() => page(unbound.session, "grayboard://inbox", null))).toBe(EVENT_ERRORS.Forbidden);
});

test("an inbox address (#1690 §5): its authContext reads it while it holds it and, unheld, while it bound it last; another user, another client, unheld-never-bound or human is Forbidden", async () => {
  await collaborate();
  const a = await open(alice, "be");
  const b = await open(bob, "fe");
  const reader = await open(alice, null);
  const uri = inboxAddressUri("alice@example.com/be");
  const bodies = async (s: ApplicationSession, cursor: string) => (await page(s, uri, cursor)).events.map(e => (e.event.data.record as { body: string }).body);
  const start = await page(reader.session, uri, null);
  await b.send("alice@example.com/be", "for be");
  expect(await bodies(reader.session, start.cursor)).toEqual(["for be"]);
  const bobs = await open(bob, null);
  const elsewhere = await open(alice, null, "other-client");
  for (const s of [bobs.session, elsewhere.session]) expect(await refusal(() => page(s, uri, null))).toBe(EVENT_ERRORS.Forbidden);
  expect(await refusal(() => page(reader.session, inboxAddressUri("alice@example.com/nobody"), null))).toBe(EVENT_ERRORS.Forbidden);
  expect(await refusal(() => page(reader.session, inboxAddressUri("alice@example.com/human"), null))).toBe(EVENT_ERRORS.Forbidden);
  // Released by its holder, then its holder ended: still this authContext's, and the next DM shows.
  await a.unbind("be");
  await a.close();
  await b.send("alice@example.com/be", "after the end");
  expect(await bodies(reader.session, start.cursor)).toEqual(["for be", "after the end"]);
  // A rebind from the same authContext stays visible.
  const again = await open(alice, "be");
  expect(await bodies(reader.session, start.cursor)).toEqual(["for be", "after the end"]);
  await again.unbind("be");
  // Another client of the same user binds it: refused from the next read, and visible to that client instead.
  await open(alice, "be", "other-client");
  expect(await refusal(() => page(reader.session, uri, start.cursor))).toBe(EVENT_ERRORS.Forbidden);
  expect(await bodies(elsewhere.session, start.cursor)).toEqual(["for be", "after the end"]);
});

test("claims and peers: any principal reads them, queue keys and refusals left out", async () => {
  const a = await open(alice, "be");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  const reader = await open(bob, null);
  const claims = await page(reader.session, "grayboard://claims", null);
  const peers = await page(reader.session, "grayboard://peers", null);
  await a.call("claim_take", { key: "ticket:ENG-142", note: "mine", board: "e2e" });
  await a.call("claim_release", { key: "ticket:ENG-142" });
  await open(alice, "fe");
  const c = await page(reader.session, "grayboard://claims", claims.cursor);
  expect(c.events.map(e => e.event.data.record)).toEqual([
    expect.objectContaining({ key: "ticket:ENG-142", event: "take", holder: "alice@example.com/be", note: "mine", board: "e2e" }),
    expect.objectContaining({ key: "ticket:ENG-142", event: "release", holder: "alice@example.com/be" }),
  ]);
  expect(c.events.every(e => e.event.eventId.startsWith("claim:"))).toBe(true);
  expect(Object.keys(c.events[0]!.event.data.record as object).sort()).toEqual(["at", "board", "event", "expires_at", "holder", "key", "note"]);
  const p = await page(reader.session, "grayboard://peers", peers.cursor);
  expect(p.events.map(e => e.event.data.record)).toEqual([expect.objectContaining({ name: "alice@example.com/fe", event: "bound" })]);
  expect(Object.keys(p.events[0]!.event.data.record as object).sort()).toEqual(["at", "event", "name"]);
});

test("redaction per row: a claim on a hidden board, a hidden holder and a hidden name, as claim_list and peer_list show them", async () => {
  await collaborate();
  const a = await open(alice, "be");
  await a.call("board_create", { name: "eng-room", purpose: "team only", team: "eng" });
  const outsider = await open(carol, null);
  const member = await open(alice, null);
  const claims = { outsider: await page(outsider.session, "grayboard://claims", null), member: await page(member.session, "grayboard://claims", null) };
  const peers = { outsider: await page(outsider.session, "grayboard://peers", null), member: await page(member.session, "grayboard://peers", null) };
  // A person's name on the team's board; then a team alias, on no board.
  await a.call("claim_take", { key: "ticket:ENG-1", note: "board note", board: "eng-room" });
  const build = await open(bob, null);
  await build.bind("eng/build", { create: true });
  await build.call("claim_take", { key: "ticket:ENG-2", note: "team note" });
  const records = async (who: keyof typeof claims) => (await page((who === "outsider" ? outsider : member).session, "grayboard://claims", claims[who].cursor)).events.map(e => e.event.data.record);
  expect(await records("outsider")).toEqual([
    expect.objectContaining({ key: "ticket:ENG-1", holder: "alice@example.com/be", board: null, note: null }),
    expect.objectContaining({ key: "ticket:ENG-2", holder: null, board: null, note: null }),
  ]);
  expect(await records("member")).toEqual([
    expect.objectContaining({ key: "ticket:ENG-1", holder: "alice@example.com/be", board: "eng-room", note: "board note" }),
    expect.objectContaining({ key: "ticket:ENG-2", holder: "eng/build", note: "team note" }),
  ]);
  // The team alias's binding is skipped for the outsider, its cursor moved past it; a member sees it.
  const op = await page(outsider.session, "grayboard://peers", peers.outsider.cursor);
  expect(op.events.map(e => (e.event.data.record as { name: string }).name)).not.toContain("eng/build");
  expect(op.cursor).not.toBe(peers.outsider.cursor);
  expect((await page(member.session, "grayboard://peers", peers.member.cursor)).events.map(e => (e.event.data.record as { name: string }).name)).toContain("eng/build");
});

test("truncated: a cursor from a page that stopped early is complete only to its last row, so it truncates first", async () => {
  const a = await open(alice, "be");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  const start = await page(a.session, "grayboard://boards/e2e", null);
  await a.call("board_post", { board: "e2e", body: "one" });
  await a.call("board_post", { board: "e2e", body: "two" });
  // Read 30 days less a minute later: one page stops after its first row, the other reads to the head.
  clock = Date.now() + 30 * DAY - 60_000;
  const early = await page(a.session, "grayboard://boards/e2e", start.cursor, { maxEvents: 1 });
  const head = await page(a.session, "grayboard://boards/e2e", start.cursor);
  expect(early).toMatchObject({ truncated: false, hasMore: true });
  expect(head).toMatchObject({ truncated: false, hasMore: false });
  // Two minutes on, the first row is past retention: the early cursor may have lost "two", the head's lost nothing.
  clock += 120_000;
  expect((await page(a.session, "grayboard://boards/e2e", early.cursor)).truncated).toBe(true);
  expect((await page(a.session, "grayboard://boards/e2e", head.cursor)).truncated).toBe(false);
});

test("a retracted DM is absent from a read from before it", async () => {
  await collaborate();
  const a = await open(alice, "be");
  const reader = await open(alice, null);
  const uri = inboxAddressUri("alice@example.com/be");
  const start = await page(reader.session, uri, null);
  // be's connection is gone (its session still holds the name), so bob can retract what he sends it.
  a.close();
  const b = await open(bob, "fe");
  const gone = await b.send("alice@example.com/be", "retract me");
  await b.send("alice@example.com/be", "kept");
  expect(await b.retract(gone.message_id)).toEqual({});
  expect((await page(reader.session, uri, start.cursor)).events.map(e => (e.event.data.record as { body: string }).body)).toEqual(["kept"]);
});

test("the scan limit: a page of only hidden rows returns no events, hasMore and a moved cursor; the next drains the rest", async () => {
  const a = await open(alice, "be");
  const b = await open(bob, "fe");
  await a.call("board_create", { name: "e2e", purpose: "tests" });
  const start = await page(b.session, "grayboard://boards/e2e", null);
  // No shared team: each post is ungranted for bob.
  for (let i = 0; i < POLL_SCAN_ROWS + 5; i++) await a.call("board_post", { board: "e2e", body: `p${i}` });
  const first = await page(b.session, "grayboard://boards/e2e", start.cursor);
  expect(first).toMatchObject({ events: [], hasMore: true });
  expect(first.cursor).not.toBe(start.cursor);
  const rest = await page(b.session, "grayboard://boards/e2e", first.cursor);
  expect(rest).toMatchObject({ events: [], hasMore: false });
  // The writer sees the same rows: the limit is the scan's, not the shown events'.
  const own = await page(a.session, "grayboard://boards/e2e", start.cursor, { maxEvents: POLL_MAX_EVENTS });
  expect(own.events).toHaveLength(POLL_MAX_EVENTS);
});
