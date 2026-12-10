// The Events view on the wire (docs/server-events.md; the tests of #1683's spec): events/list, events/poll and events/stream over
// real HTTP against a TestServer, on either store (GRAYBOARD_TEST_BACKEND=pg). Requests are raw 2026-07-28 JSON-RPC
// POSTs, since the SDK client has no events methods; the poll read itself (sources, cursor, redaction, paging) is
// src/server/events.test.ts's.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { TestServer } from "../support/server.ts";
import { seed } from "../support/seed.ts";
import { drained, exec, rows } from "../support/repo_sql.ts";
import { accessAudits } from "../support/audit.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { hashToken } from "../../src/server/auth.ts";
import { OPENCODE_CLIENT } from "../../src/server/oauth-config.ts";
import { OAUTH_TTL } from "../../src/server/oauth-types.ts";
import { DEFAULT_MCP_LIMITS } from "../../src/server/config.ts";
import { EVENT_ERRORS, EVENT_TYPE, EVENTS_EXTENSION } from "../../src/server/events.ts";
import { NO_MEMBER_AUTHORITY } from "../../src/server/store/identity.ts";
import { inboxAddressUri } from "../../src/shared/source_uri.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";
import { RELEASE } from "../../src/shared/release.ts";

const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
const LISTENS = 3;
let srv: TestServer, app: TestServer["app"], base: string;
const streams: Stream[] = [];
beforeEach(async () => {
  srv = await TestServer.open({ publicUrl: "https://grayboard.example.com", mcpLimits: { ...DEFAULT_MCP_LIMITS, listen: { global: 128, perContext: LISTENS } } }, { hostname: "127.0.0.1", eventsHeartbeat: { min: 50, max: 60_000, default: 30_000 } });
  app = srv.app;
  base = `http://127.0.0.1:${app.server.port}`;
});
afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await until(() => app.mcp.activeListens === 0);
  await srv.stop();
  expect(app.mcp.activeListens).toBe(0);
  expect(app.mcp.activeWatches).toBe(0);
  expect(app.mcp.activePosts).toBe(0);
  expect(app.mcp.activeLeases).toBe(0);
});

async function until(predicate: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!predicate() && Date.now() < end) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}
// A caller: a grant's token (OpenCode's unless another client's) and, once its first bind minted one, the session
// handle its tool calls pass as `session` (#1690 §2). Non-tool methods carry no session (§5): they read as the principal.
type Who = { token: string; session?: string; headers?: Record<string, string> };
const grant = async (email = "alice@example.com", scopes = ["grayboard:tools", "grayboard:delivery"], now = Date.now(), client = OPENCODE_CLIENT) => (await issueOAuth(app.repo, app.oauth.resource, email, scopes, now, client)).token;
// The same user's grant under another client: another authContext, the same reader of an address (#1690 §5).
const PI_CLIENT = "grayboard-pi";
const piGrant = () => grant("alice@example.com", undefined, undefined, PI_CLIENT);
type Frame = { jsonrpc: "2.0"; id?: number; method?: string; params?: Record<string, any>; result?: Record<string, any>; error?: { code: number; message: string; data?: unknown } };
let ids = 0;
function request(who: Who, method: string, params: Record<string, unknown>, opts: { name?: string | null; signal?: AbortSignal; id?: number } = {}) {
  const id = opts.id ?? ++ids;
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "events-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
  const name = opts.name === undefined ? (typeof params.name === "string" ? params.name : undefined) : opts.name ?? undefined;
  return fetch(base + "/mcp", {
    method: "POST", signal: opts.signal,
    headers: { Authorization: `Bearer ${who.token}`, [RELEASE_HEADER]: RELEASE, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...(name !== undefined ? { "Mcp-Name": name } : {}), ...who.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }),
  });
}
// An SSE body's JSON messages, as they arrive.
async function* sse(response: Response): AsyncGenerator<Frame> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replaceAll("\r\n", "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const data = buffer.slice(0, end).split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      buffer = buffer.slice(end + 2);
      if (data) yield JSON.parse(data);
    }
  }
}
// One request's JSON-RPC response, whether the server answered with JSON or an SSE stream.
async function rpc(who: Who, method: string, params: Record<string, unknown> = {}, opts: { name?: string | null } = {}): Promise<Frame & { status: number }> {
  const response = await request(who, method, params, opts);
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return { ...await response.json(), status: response.status };
  for await (const frame of sse(response)) if (frame.id !== undefined) return { ...frame, status: response.status };
  throw new Error(`${method}: the stream ended with no response`);
}
// A tool's result, the caller's handle passed as `session` when it has one.
async function called(who: Who, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(who, "tools/call", { name, arguments: { ...(who.session === undefined ? {} : { session: who.session }), ...args } });
  if (r.error || r.result?.isError) throw new Error(`${name}: ${JSON.stringify(r)}`);
  return r.result!;
}
async function tool(who: Who, name: string, args: Record<string, unknown> = {}) {
  const text: string = (await called(who, name, args)).content[0].text;
  try { return JSON.parse(text); } catch { return text; }
}
// A bind under the caller's session; its first mints the session, whose handle the caller keeps.
async function bind(who: Who, name: string) {
  const bound = (await called(who, "bind", { name, create: true })).structuredContent;
  if (who.session === undefined) {
    if (typeof bound?.session !== "string") throw new Error(`bind ${name} minted no session: ${JSON.stringify(bound)}`);
    who.session = bound.session;
  }
}
async function poll(who: Who, uri: string, cursor: string | null, extra: Record<string, unknown> = {}) {
  const r = await rpc(who, "events/poll", { name: "record", arguments: { uri }, cursor, ...extra });
  if (r.error) throw new Error(`poll ${uri}: ${JSON.stringify(r.error)}`);
  return r.result as { resultType: string; events: Occurrence[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
}
type Occurrence = { name: string; eventId: string; timestamp: string; data: { kind: string; uri: string; id: number; record: any } };
const refusal = async (who: Who, method: string, params: Record<string, unknown>) => (await rpc(who, method, params)).error;

// A long-lived POST (events/stream or subscriptions/listen): its frames as they arrive, the response last.
type Stream = { id: number; frames: Frame[]; done: Promise<void>; readonly status: number; readonly ended: boolean; close(): void; of(method: string): Frame[]; next(method: string, after?: number): Promise<Frame> };
function open(who: Who, method: string, params: Record<string, unknown>) {
  const controller = new AbortController();
  const id = ++ids;
  const frames: Frame[] = [];
  let status = 0, ended = false;
  const done = (async () => {
    const response = await request(who, method, params, { signal: controller.signal, id });
    status = response.status;
    if (!response.headers.get("Content-Type")?.includes("text/event-stream")) frames.push(await response.json());
    else for await (const frame of sse(response)) frames.push(frame);
  })().catch(error => { if (!controller.signal.aborted) throw error; }).finally(() => { ended = true; });
  const s: Stream = {
    id, frames, done,
    get status() { return status; },
    get ended() { return ended; },
    close() { controller.abort(); },
    of(method: string) { return frames.filter(f => f.method === method); },
    async next(method: string, after = 0) {
      const end = Date.now() + 3000;
      while (s.of(method).length <= after && Date.now() < end) await Bun.sleep(5);
      const frame = s.of(method)[after];
      if (!frame) throw new Error(`no ${method} frame; status ${status}, ended ${ended}, frames ${JSON.stringify(frames)}`);
      return frame;
    },
  };
  streams.push(s);
  return s;
}
const stream = (who: Who, uri: string, extra: Record<string, unknown> = {}) => open(who, "events/stream", { name: "record", arguments: { uri }, ...extra });
const listen = (who: Who, uris: string[]) => open(who, "subscriptions/listen", { notifications: { resourceSubscriptions: uris } });
const boardUri = "grayboard://boards/e2e";
const body = (e: { data: { record: any } }) => e.data.record.body;
// Team eng, alice and bob its collaborative members: a team address either may bind.
const collaborate = () => seed(app.repo, async tx => {
  const alice = await app.repo.users.upsertByEmail(tx, "alice@example.com", null), bob = await app.repo.users.upsertByEmail(tx, "bob@example.com", null);
  const eng = await app.repo.teams.create(tx, "eng", alice.id);
  for (const user of [alice, bob]) await app.repo.teams.addMember(tx, eng.id, user.id, NO_MEMBER_AUTHORITY);
  await app.repo.teams.setPolicy(tx, eng.id, "collaborative");
});
// An event frame's occurrence: what a poll returns for it, less the frame's cursor and _meta.
const occurrence = (frame: Frame) => { const { cursor: _c, _meta: _m, ...rest } = frame.params!; return rest; };

test("1: discover the extension, list the type, poll and stream a board and an inbox: active, event with cursor, heartbeat", async () => {
  const token = await grant();
  const be: Who = { token }, fe: Who = { token };
  await bind(be, "be"); await bind(fe, "fe");
  const discovered = await rpc(fe, "server/discover");
  expect(discovered.result!.capabilities.extensions).toEqual({ [EVENTS_EXTENSION]: {} });
  expect(structuredClone((await rpc(fe, "events/list")).result)).toMatchObject({ resultType: "complete", events: [EVENT_TYPE] });
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const start = await poll(fe, boardUri, null);
  expect(structuredClone(start)).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false, nextPollMs: 5000 });
  const s = stream(fe, boardUri, { cursor: start.cursor, heartbeatMs: 100 });
  const meta = { [SUBSCRIPTION]: s.id };
  const active = await s.next("notifications/events/active");
  expect(active.params).toEqual({ cursor: start.cursor, truncated: false, heartbeatMs: 100, _meta: meta });
  await tool(be, "board_post", { board: "e2e", body: "one" });
  const event = await s.next("notifications/events/event");
  expect(structuredClone(event.params)).toMatchObject({ name: "record", eventId: expect.stringMatching(/^post:\d+$/), data: { kind: "post", uri: boardUri, record: { body: "one", author: "alice@example.com/be" } }, cursor: expect.any(String), _meta: meta });
  // The heartbeat carries the checked position; a poll from it finds nothing more.
  const heartbeat = await s.next("notifications/events/heartbeat");
  expect(heartbeat.params).toEqual({ cursor: expect.any(String), _meta: meta });
  expect((await poll(fe, boardUri, heartbeat.params!.cursor)).events).toEqual([]);
  // A poll from the stream's start returns the same occurrence, with no per-event cursor.
  const polled = await poll(fe, boardUri, start.cursor);
  expect(polled.events).toEqual([occurrence(event) as Occurrence]);
  // A frame's cursor resumes just past its event.
  expect((await poll(fe, boardUri, event.params!.cursor)).events).toEqual([]);

  // A native reader names the address (#1690 §5): grayboard://inbox is the subscriber's.
  const address = inboxAddressUri("alice@example.com/fe");
  const inbox = await poll(fe, address, null);
  const i = stream(fe, address, { cursor: inbox.cursor });
  await i.next("notifications/events/active");
  await tool(be, "dm_send", { to: "fe", body: "hi" });
  const dm = await i.next("notifications/events/event");
  expect(structuredClone(dm.params)).toMatchObject({ eventId: expect.stringMatching(/^dm:\d+$/), data: { kind: "dm", uri: address, record: { sender: "alice@example.com/be", body: "hi" } } });
  expect((await poll(fe, address, inbox.cursor)).events.map(body)).toEqual(["hi"]);
});

test("2: a post made while disconnected comes back from the earlier cursor; a null cursor is the head, with nothing", async () => {
  const token = await grant();
  const be: Who = { token }, reader: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  await tool(be, "board_post", { board: "e2e", body: "before" });
  const s = stream(reader, boardUri);
  const active = await s.next("notifications/events/active");
  expect(s.of("notifications/events/event")).toEqual([]);
  s.close();
  await until(() => app.mcp.activeListens === 0);
  await tool(be, "board_post", { board: "e2e", body: "while away" });
  const resumed = await poll(reader, boardUri, active.params!.cursor);
  expect(resumed.events.map(body)).toEqual(["while away"]);
  const head = await poll(reader, boardUri, null);
  expect(head.events).toEqual([]);
  await tool(be, "board_post", { board: "e2e", body: "after" });
  expect((await poll(reader, boardUri, head.cursor)).events.map(body)).toEqual(["after"]);
});

test("3: a hidden board and a missing one are the same Forbidden, polled or streamed; losing access mid-stream is terminated; an unknown name is NotFound", async () => {
  const alice = await grant(), bob: Who = { token: await grant("bob@example.com") };
  const team = await seed(app.repo, async tx => {
    const user = await app.repo.users.upsertByEmail(tx, "alice@example.com", null);
    const t = await app.repo.teams.create(tx, "private", user.id);
    await app.repo.teams.addMember(tx, t.id, user.id, NO_MEMBER_AUTHORITY);
    return { team: t, user };
  });
  const member: Who = { token: alice };
  // A member's first bind provisions the team's board.
  await bind(member, "be");
  const hidden = "grayboard://boards/private", missing = "grayboard://boards/nowhere";
  const forbidden = { code: EVENT_ERRORS.Forbidden, message: "Forbidden" };
  for (const uri of [hidden, missing]) {
    expect(await refusal(bob, "events/poll", { name: "record", arguments: { uri }, cursor: null })).toEqual(forbidden);
    expect(await refusal(bob, "events/stream", { name: "record", arguments: { uri } })).toEqual(forbidden);
  }
  // Four Forbidden answers under one grant inside ten seconds: one hosted.events_refused row, the first (#1690 §7).
  await drained(srv);
  const refusedRows = await accessAudits(srv, "hosted.events_refused");
  expect(refusedRows.map(a => a.detail)).toMatchObject([{ source: hidden, mode: "poll", reason: "Forbidden", client_id: OPENCODE_CLIENT }]);
  expect(refusedRows[0]!.actor).toBe("bob@example.com");
  expect(structuredClone(await refusal(bob, "events/poll", { name: "nope", arguments: { uri: missing }, cursor: null }))).toMatchObject({ code: EVENT_ERRORS.NotFound });
  expect(structuredClone(await refusal(bob, "events/poll", { name: "record", arguments: { uri: "grayboard://boards/E2E" }, cursor: null }))).toMatchObject({ code: EVENT_ERRORS.InvalidParams });
  const s = stream({ token: alice }, hidden);
  await s.next("notifications/events/active");
  await seed(app.repo, tx => app.repo.teams.removeMember(tx, team.team.id, team.user.id, NO_MEMBER_AUTHORITY));
  const terminated = await s.next("notifications/events/terminated");
  expect(terminated.params).toEqual({ error: forbidden, _meta: { [SUBSCRIPTION]: s.id } });
  await s.done;
  expect(s.ended).toBe(true);
  expect((await accessAudits(srv, "hosted.stream_closed")).map(a => a.detail.reason)).toEqual(["not_found"]);
});

test("4: unbound, a principal polls a board, claims and peers; it is refused the inbox, another user's address and human", async () => {
  await collaborate();
  const token = await grant();
  const be: Who = { token }, reader: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const claims = await poll(reader, "grayboard://claims", null), peers = await poll(reader, "grayboard://peers", null);
  await tool(be, "claim_take", { key: "ticket:ENG-142", note: "mine", board: "e2e" });
  await tool(be, "board_post", { board: "e2e", body: "seen unbound" });
  expect((await poll(reader, "grayboard://claims", claims.cursor)).events.map(e => e.data.record)).toEqual([expect.objectContaining({ key: "ticket:ENG-142", event: "take", holder: "alice@example.com/be", note: "mine", board: "e2e" })]);
  expect((await poll(reader, "grayboard://peers", peers.cursor)).events).toEqual([]);
  const bob: Who = { token: await grant("bob@example.com") };
  await bind(bob, "fe");
  expect((await poll(reader, "grayboard://peers", peers.cursor)).events.map(e => e.data.record)).toEqual([expect.objectContaining({ name: "bob@example.com/fe", event: "bound" })]);
  const forbidden = { code: EVENT_ERRORS.Forbidden, message: "Forbidden" };
  for (const uri of ["grayboard://inbox", inboxAddressUri("bob@example.com/fe"), inboxAddressUri("alice@example.com/human")]) {
    expect(await refusal(reader, "events/poll", { name: "record", arguments: { uri }, cursor: null })).toEqual(forbidden);
  }
  expect((await poll(reader, inboxAddressUri("alice@example.com/be"), null)).events).toEqual([]);
});

test("27 (#1690 §5): an inbox address is visible by its scope alone: own scope with no bind, a never-bound name empty, past its holder's end, to every client of the user; a team's to its members until removal; never another user's, another principal's or human", async () => {
  await collaborate();
  const token = await grant();
  const holder: Who = { token }, fe: Who = { token }, reader: Who = { token };
  const piReader: Who = { token: await piGrant() };
  const forbidden = { code: EVENT_ERRORS.Forbidden, message: "Forbidden" };
  const refused = async (who: Who, address: string) => expect(await refusal(who, "events/poll", { name: "record", arguments: { uri: inboxAddressUri(address) }, cursor: null })).toEqual(forbidden);
  await bind(fe, "fe");
  // A never-bound name in the reader's own scope is an empty stream, not Forbidden; nothing about it is required.
  const never = await poll(reader, inboxAddressUri("alice@example.com/future"), null);
  expect(never.events).toEqual([]);
  // Own scope with no bind by the reader: the holder is another session, and the reader's grant has none.
  const address = "alice@example.com/deploy", own = inboxAddressUri(address);
  await bind(holder, "deploy");
  const head = await poll(reader, own, null);
  expect((await poll(piReader, own, head.cursor)).events).toEqual([]);
  const s = stream(reader, own, { cursor: head.cursor });
  await s.next("notifications/events/active");
  // The holder goes idle and the sweep ends it (#1690 §2: one clock, whether or not it holds a name).
  const held = (await app.repo.bindings.holderOf(app.repo.read, address))!;
  await exec(srv, "UPDATE hosted_sessions SET last_seen_at = ? WHERE session_id = ?", Date.now() - 24 * 3600_000, held);
  await app.mcp.sessions.sweep();
  expect(await app.repo.bindings.holderOf(app.repo.read, address)).toBeNull();
  await drained(srv);
  expect((await accessAudits(srv, "hosted.session_ended")).filter(a => a.target === held).map(a => a.detail.reason)).toEqual(["idle"]);
  await tool(fe, "dm_send", { to: "deploy", body: "after the end" });
  expect((await s.next("notifications/events/event")).params!.data.record.body).toBe("after the end");
  // Another client of the same user reads it throughout, and a rebind from it changes nothing.
  expect((await poll(piReader, own, head.cursor)).events.map(body)).toEqual(["after the end"]);
  const pi: Who = { token: piReader.token };
  await bind(pi, "deploy");
  await tool(fe, "dm_send", { to: "deploy", body: "after the rebind" });
  expect((await s.next("notifications/events/event", 1)).params!.data.record.body).toBe("after the rebind");
  expect(s.of("notifications/events/terminated")).toEqual([]);
  s.close();
  // Another user's person address, and human in the reader's own scope, are Forbidden.
  const bob: Who = { token: await grant("bob@example.com") };
  await bind(bob, "fe");
  await refused(reader, "bob@example.com/fe");
  await refused(reader, "alice@example.com/human");
  await refused(bob, address);
  // A service reads its own scope and nothing else; no user reads the service's.
  await seed(app.repo, tx => app.repo.services.create(tx, "ingest"));
  const svc: Who = { token: await grant("ingest") };
  expect((await poll(svc, inboxAddressUri("ingest/bot"), null)).events).toEqual([]);
  await refused(svc, address);
  await refused(reader, "ingest/bot");
  // A team's address is any member's, whoever binds it; a member removed from the team is refused on the next read.
  const team = "eng/deploy", teamUri = inboxAddressUri(team);
  await bind(bob, "eng/deploy");
  const teamHead = await poll(reader, teamUri, null), bobHead = await poll(bob, teamUri, null);
  const t = stream(reader, teamUri, { cursor: teamHead.cursor });
  await t.next("notifications/events/active");
  await tool(fe, "dm_send", { to: team, body: "to the team" });
  expect((await t.next("notifications/events/event")).params!.data.record.body).toBe("to the team");
  expect((await poll(bob, teamUri, bobHead.cursor)).events.map(body)).toEqual(["to the team"]);
  const [aliceRow] = await rows<{ id: number }>(srv, "SELECT id FROM users WHERE email = ?", "alice@example.com");
  const eng = (await app.repo.teams.findByName(app.repo.read, "eng"))!;
  await seed(app.repo, tx => app.repo.teams.removeMember(tx, eng.id, aliceRow!.id, NO_MEMBER_AUTHORITY));
  expect((await t.next("notifications/events/terminated")).params!.error).toEqual(forbidden);
  await t.done;
  await refused(reader, team);
  // Closed with no session id: the row names the principal and grant.
  const [closed] = await accessAudits(srv, "hosted.stream_closed");
  expect(closed!.detail).toEqual(expect.objectContaining({ reason: "not_found", grant: expect.any(String), client_id: OPENCODE_CLIENT }));
});

test("6: events never consume: after a poll and a stream, the delivery cursor, delivered_at and the outbox are unchanged and dm_inbox lists the message", async () => {
  const token = await grant();
  const be: Who = { token }, fe: Who = { token };
  await bind(be, "be"); await bind(fe, "fe");
  const address = inboxAddressUri("alice@example.com/fe");
  const head = await poll(fe, address, null);
  const outbox = async () => rows(srv, "SELECT handle, delivered_at FROM outbox ORDER BY handle");
  const before = await outbox();
  await tool(be, "dm_send", { to: "fe", body: "unread" });
  const afterSend = await outbox();
  const s = stream(fe, address, { cursor: head.cursor });
  await s.next("notifications/events/event");
  expect((await poll(fe, address, head.cursor)).events.map(body)).toEqual(["unread"]);
  s.close();
  await until(() => app.mcp.activeListens === 0);
  expect(await app.repo.cursors.directFor(app.repo.read, "alice@example.com/fe")).toBe(0);
  expect(await rows(srv, "SELECT delivered_at FROM messages WHERE body = 'unread'")).toEqual([{ delivered_at: null }]);
  expect(await outbox()).toEqual(afterSend);
  expect(before.length).toBeLessThanOrEqual(afterSend.length);
  expect((await tool(fe, "dm_inbox")).unanswered.map((m: { body: string }) => m.body)).toEqual(["unread"]);
});

test("7: a listen and an events stream on one source both fire from one post; an unbound principal listens, and an inbox hint needs no lease", async () => {
  const token = await grant();
  const be: Who = { token }, fe: Who = { token }, reader: Who = { token };
  await bind(be, "be"); await bind(fe, "fe");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const address = inboxAddressUri("alice@example.com/fe");
  const hints = listen(reader, [boardUri, address]);
  const events = stream(reader, boardUri);
  await events.next("notifications/events/active");
  await until(() => app.mcp.activeWatches === 3);
  await tool(be, "board_post", { board: "e2e", body: "once" });
  const hint = await hints.next("notifications/resources/updated");
  expect(structuredClone(hint.params)).toMatchObject({ uri: boardUri });
  expect(body((await events.next("notifications/events/event")).params as Occurrence)).toBe("once");
  await tool(be, "dm_send", { to: "fe", body: "hinted" });
  await until(() => hints.of("notifications/resources/updated").some(f => f.params!.uri === address));
  expect(app.mcp.activeLeases).toBe(0);
});

test("8: a stream with no signal still delivers on its heartbeat", async () => {
  const token = await grant();
  const be: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const s = stream({ token }, boardUri, { heartbeatMs: 100 });
  await s.next("notifications/events/active");
  // Written beside the store, so no appended signal fires: only the heartbeat's read finds it.
  await exec(srv, "INSERT INTO posts (board, author, body, created_at) VALUES (?, ?, ?, ?)", "e2e", "alice@example.com/be", "silent", Date.now());
  expect(body((await s.next("notifications/events/event")).params as Occurrence)).toBe("silent");
});

test("9: maxAgeMs bounds a stream's replay, not its live reads: under maxAgeMs 0 a later post arrives, with no truncated active", async () => {
  const token = await grant();
  const be: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const { cursor } = await poll(be, boardUri, null);
  await Bun.sleep(5);
  const s = stream(be, boardUri, { cursor, maxAgeMs: 0, heartbeatMs: 50 });
  await s.next("notifications/events/active");
  // Heartbeat reads run past the open's time before the post.
  await s.next("notifications/events/heartbeat", 1);
  await tool(be, "board_post", { board: "e2e", body: "live" });
  expect(body((await s.next("notifications/events/event")).params as Occurrence)).toBe("live");
  expect(s.of("notifications/events/active")).toHaveLength(1);
});

test("11: Mcp-Name must match; the stream cap; -32601 on the legacy and subscriber roles", async () => {
  const token = await grant();
  const who: Who = { token };
  const be: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const params = { name: "record", arguments: { uri: boardUri }, cursor: null };
  for (const name of ["other", null]) {
    const r = await rpc(who, "events/poll", params, { name });
    expect(r.status).toBe(400);
    expect(structuredClone(r.error)).toMatchObject({ code: EVENT_ERRORS.HeaderMismatch });
  }
  // A base64 sentinel decodes to the same name.
  expect(structuredClone((await rpc(who, "events/poll", params, { name: `=?base64?${btoa("record")}?=` })).result)).toMatchObject({ resultType: "complete" });
  const held = Array.from({ length: LISTENS }, () => stream(who, boardUri));
  for (const s of held) await s.next("notifications/events/active");
  const over = await rpc(who, "events/stream", { name: "record", arguments: { uri: boardUri } });
  expect(over.status).toBe(429);
  expect(over.error).toEqual({ code: EVENT_ERRORS.ResourceExhausted, message: "ResourceExhausted", data: { limit: "streams" } });
  for (const s of held) s.close();
  await until(() => app.mcp.activeListens === 0);
  // The subscriber role has no events methods.
  expect(structuredClone((await rpc({ token, headers: { "X-Grayboard-Client": "subscriber" } }, "events/list")).error)).toMatchObject({ code: -32601 });
  // Nor does a legacy session.
  const init = await fetch(base + "/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "1" } } }) });
  const sid = init.headers.get("Mcp-Session-Id")!;
  expect(sid).toBeTruthy();
  await init.body?.cancel();
  const legacy = await fetch(base + "/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "events/list", params: {} }) });
  const answer = legacy.headers.get("Content-Type")?.includes("text/event-stream") ? (await sse(legacy).next()).value : await legacy.json();
  expect(structuredClone(answer.error)).toMatchObject({ code: -32601 });
  await fetch(base + "/mcp", { method: "DELETE", headers: { Authorization: `Bearer ${token}`, "Mcp-Session-Id": sid, "MCP-Protocol-Version": "2025-11-25" } }).then(r => r.body?.cancel());
});

test("11: token expiry ends a stream with the empty result, not terminated; opens and closes are audited as the principal and grant, bound or not", async () => {
  // Issued so its access token lapses about 1.5 s from now: the stream's expiry close runs a second before that.
  const token = await grant("alice@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now() - OAUTH_TTL.access + 1500);
  const be: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  // A stream names no session (#1690 §5): one opened by a bound agent's grant audits as one opened by a bare principal.
  const bare = stream({ token }, boardUri), bound = stream(be, boardUri);
  await bare.next("notifications/events/active"); await bound.next("notifications/events/active");
  await bare.done; await bound.done;
  for (const s of [bare, bound]) {
    expect(s.of("notifications/events/terminated")).toEqual([]);
    expect(structuredClone(s.frames.at(-1))).toMatchObject({ id: s.id, result: { resultType: "complete", _meta: { [SUBSCRIPTION]: s.id } } });
  }
  const opened = await accessAudits(srv, "hosted.events_opened");
  expect(opened.map(a => a.detail)).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: boardUri, client_id: OPENCODE_CLIENT, grant: expect.any(String) }),
  ]));
  expect(opened).toHaveLength(2);
  const closed = await accessAudits(srv, "hosted.stream_closed");
  expect(closed.map(a => a.detail.reason)).toEqual(["access_expired", "access_expired"]);
  expect(closed.every(a => a.detail.grant !== undefined && a.detail.client_id === OPENCODE_CLIENT)).toBe(true);
});

test("11: server shutdown ends a stream with the empty result, not terminated, audited shutdown", async () => {
  const be: Who = { token: await grant() };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const s = stream(be, boardUri);
  await s.next("notifications/events/active");
  // A restart on the same database: the stop's audit rows are read from the next server.
  srv = await srv.restart({}, { hostname: "127.0.0.1" });
  app = srv.app;
  await s.done;
  expect(s.of("notifications/events/terminated")).toEqual([]);
  expect(structuredClone(s.frames.at(-1))).toMatchObject({ id: s.id, result: { resultType: "complete", _meta: { [SUBSCRIPTION]: s.id } } });
  expect((await accessAudits(srv, "hosted.stream_closed")).map(a => a.detail.reason)).toEqual(["shutdown"]);
});

test("14 (#1690 §5): a native stream on a board and on an inbox address stays open across its agent's bind and unbind", async () => {
  const token = await grant();
  const be: Who = { token }, fe: Who = { token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  // The board stream opens before fe's first bind mints its session; the address's, once fe has bound it. A second
  // name, an unbind and a rebind then move fe's generation. None of them is the streams' session.
  const board = stream(fe, boardUri);
  await board.next("notifications/events/active");
  await bind(fe, "fe");
  const inbox = stream(fe, inboxAddressUri("alice@example.com/fe"));
  await inbox.next("notifications/events/active");
  await bind(fe, "fe-2");
  await tool(fe, "unbind", { name: "fe-2" });
  await tool(fe, "unbind", { name: "fe" });
  await bind(fe, "fe");
  await tool(be, "board_post", { board: "e2e", body: "after the binds" });
  await tool(be, "dm_send", { to: "fe", body: "to fe" });
  expect(body((await board.next("notifications/events/event")).params! as Occurrence)).toBe("after the binds");
  expect(body((await inbox.next("notifications/events/event")).params! as Occurrence)).toBe("to fe");
  for (const s of [board, inbox]) {
    expect(s.ended).toBe(false);
    expect(s.of("notifications/events/terminated")).toEqual([]);
  }
  expect(await accessAudits(srv, "hosted.stream_closed")).toEqual([]);
});

test("14 (#1690 §5): revoking the grant closes a native stream, audited as its principal and grant", async () => {
  const issued = await issueOAuth(app.repo, app.oauth.resource, "alice@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), OPENCODE_CLIENT);
  const be: Who = { token: issued.token };
  await bind(be, "be");
  await tool(be, "board_create", { name: "e2e", purpose: "fixtures" });
  const board = stream({ token: issued.token }, boardUri);
  await board.next("notifications/events/active");
  await seed(app.repo, tx => app.repo.oauth.revokeToken(tx, hashToken(issued.refreshToken), issued.binding.clientId, Date.now()));
  await board.done;
  // Revocation, not a reconnect: terminated Forbidden, then the empty result.
  expect(board.of("notifications/events/terminated").map(f => f.params?.error?.code)).toEqual([-32024]);
  const closed = await accessAudits(srv, "hosted.stream_closed");
  expect(closed.map(a => [a.actor, a.target, a.detail])).toEqual([["alice@example.com", null, { reason: "unauthenticated", role: "native", grant: issued.grantId, client_id: OPENCODE_CLIENT }]]);
});

test("resources/read: claims, peers and an inbox address, each what its read tool returns, unbound; another's address is not found", async () => {
  const token = await grant();
  const be: Who = { token }, fe: Who = { token }, reader: Who = { token };
  await bind(be, "be"); await bind(fe, "fe");
  await tool(be, "claim_take", { key: "ticket:ENG-142", note: "mine" });
  await tool(fe, "dm_send", { to: "be", body: "to be" });
  const read = async (who: Who, uri: string) => {
    const r = await rpc(who, "resources/read", { uri }, { name: uri });
    if (r.error) throw new Error(`read ${uri}: ${JSON.stringify(r.error)}`);
    expect(r.result!.contents).toEqual([{ uri, mimeType: "application/json", text: expect.any(String) }]);
    return JSON.parse(r.result!.contents[0].text);
  };
  expect(await read(reader, "grayboard://claims")).toEqual(await tool(reader, "claim_list"));
  expect(await read(reader, "grayboard://peers")).toEqual(await tool(reader, "peer_list"));
  const own = inboxAddressUri("alice@example.com/be");
  const inbox = await read(reader, own);
  expect(inbox).toEqual(await tool(be, "dm_inbox"));
  expect(inbox.unanswered.map((m: { body: string }) => m.body)).toEqual(["to be"]);
  // Only that address: fe's own sent-pending and queue state aren't be's.
  expect((await read(reader, inboxAddressUri("alice@example.com/fe"))).unanswered).toEqual([]);
  // A read consumes nothing.
  expect((await tool(be, "dm_inbox")).unanswered).toHaveLength(1);
  const bob: Who = { token: await grant("bob@example.com") };
  await bind(bob, "qa");
  for (const uri of [own, inboxAddressUri("alice@example.com/human"), inboxAddressUri("alice@example.com/nobody"), "grayboard://inbox/alice@example.com/be"]) {
    const r = await rpc({ token: bob.token }, "resources/read", { uri }, { name: uri });
    expect(r.error).toEqual({ code: -32602, message: "resource not found", data: { uri } });
  }
});
