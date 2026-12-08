// The MCP Events view (#1683 part A, docs/server-events.md): the durable record the store already keeps in commit
// order, read as the Events extension's one event type. A source is one ordered stream (or, for an inbox, one per
// address), named by a resource URI; a poll reads it from a cursor, judging each row for its reader as the read tools
// do, and consumes nothing. Push is this same read, run on a hint or a heartbeat (mcp.ts).
import { claimView } from "../core/claims.ts";
import { HUMAN_NAME } from "../shared/addressing.ts";
import { showMessage } from "../shared/inbox.ts";
import type { Post } from "../shared/notifications.ts";
import type { BoardAccess } from "./access.ts";
import { seenAmong } from "./board_post.ts";
import { visibleBoards, type BoardViewer } from "./board_reads.ts";
import { ApplicationError } from "./application.ts";
import { BOARD_NAME_RE } from "../core/boards.ts";
import { CLAIMS_URI, INBOX_ADDRESS_PREFIX, INBOX_URI, PEERS_URI, boardUri, inboxAddressUri } from "../shared/source_uri.ts";
import type { Repo } from "./db.ts";
import { sameAuthContext, type AuthContext } from "./hosted-types.ts";
import type { MessageRow } from "./store/messages.ts";
import type { BindingEventRecord } from "./store/bindings.ts";
import type { ClaimEventRecord } from "./store/claims.ts";
import type { Read } from "./store/tx.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_NAME = "record";
// The extension's error codes (its Error Handling section); InvalidParams is JSON-RPC's.
export const EVENT_ERRORS = { HeaderMismatch: -32020, InvalidParams: -32602, NotFound: -32023, Forbidden: -32024, ResourceExhausted: -32025, Unsupported: -32026 } as const;
// A poll's page (§4): maxEvents' default and cap, and the rows one read scans at most, shown or not (principle 13).
export const POLL_DEFAULT_EVENTS = 50;
export const POLL_MAX_EVENTS = 100;
export const POLL_SCAN_ROWS = 200;
// events/poll's `nextPollMs` when configuration names none (§4).
export const DEFAULT_NEXT_POLL_MS = 5000;
// events/stream's heartbeat grant (§4): the client's suggestion clamped to these, below the listener's 75 s idle timeout.
export type HeartbeatBounds = { min: number; max: number; default: number };
export const HEARTBEAT_BOUNDS: HeartbeatBounds = { min: 5000, max: 60_000, default: 30_000 };
export function grantHeartbeat(requested: unknown, bounds: HeartbeatBounds): number {
  if (requested === undefined) return bounds.default;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return invalid("heartbeatMs must be a positive number");
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(requested)));
}

// The `Mcp-Name` header's value as the transport defines it (SEP-2243): HTTP whitespace stripped, and a
// `=?base64?…?=` value decoded as UTF-8; undefined for a sentinel whose payload isn't canonical base64 or UTF-8. The
// SDK checks the header only for its own methods, and doesn't export its decoder.
const BASE64_CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export function decodeNameHeader(value: string): string | undefined {
  const v = value.replace(/^[ \t]+|[ \t]+$/g, "");
  if (!(v.startsWith("=?base64?") && v.endsWith("?=") && v.length >= 11)) return v;
  const b64 = v.slice(9, -2);
  if (!BASE64_CANONICAL.test(b64)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64")); } catch { return undefined; }
}

const KINDS = ["dm", "post", "claim", "binding"] as const;
export type EventKind = (typeof KINDS)[number];

// events/list's one type (§2): consumers choose by argument, so grayboard defines no name per use.
export const EVENT_TYPE = {
  name: EVENT_NAME,
  description: "A record appended to one grayboard source: a board's posts (grayboard://boards/<name>), your direct messages (grayboard://inbox, or grayboard://inbox/<address> for one address you hold), claim events (grayboard://claims) or name bindings (grayboard://peers). Each record is shown as the read tool shows it to you.",
  delivery: ["poll", "push"],
  inputSchema: { type: "object", properties: { uri: { type: "string", description: "The source's resource URI." } }, required: ["uri"], additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { kind: { type: "string", enum: [...KINDS] }, uri: { type: "string" }, id: { type: "integer" }, record: { type: "object" } },
    required: ["kind", "uri", "id", "record"],
  },
} as const;

// A refusal in the extension's terms; mcp.ts answers it as a JSON-RPC error with this code.
export class EventsRefusal extends Error {
  constructor(readonly code: (typeof EVENT_ERRORS)[keyof typeof EVENT_ERRORS], message: string, readonly data?: Record<string, unknown>) {
    super(message);
  }
}
const invalid = (message: string): never => { throw new EventsRefusal(EVENT_ERRORS.InvalidParams, message); };
// One answer whether the source is hidden or doesn't exist (§4), so a private board's existence doesn't leak.
const forbidden = (): never => { throw new EventsRefusal(EVENT_ERRORS.Forbidden, "Forbidden"); };

// §1's sources.
export type Source =
  | { kind: "board"; uri: string; board: string }
  | { kind: "inbox"; uri: string }
  | { kind: "address"; uri: string; address: string }
  | { kind: "claims"; uri: string }
  | { kind: "peers"; uri: string };

const INBOX = INBOX_URI, CLAIMS = CLAIMS_URI, PEERS = PEERS_URI, ADDRESS_PREFIX = INBOX_ADDRESS_PREFIX;

export function boardResourceUri(board: string): string {
  if (!BOARD_NAME_RE.test(board) || board.trim() !== board) throw new ApplicationError("bad_request", "invalid board resource name");
  return boardUri(board);
}
export function parseBoardResourceUri(uri: string): string {
  // Board names use only unreserved characters; escapes would be noncanonical aliases.
  const match = /^grayboard:\/\/boards\/([a-z0-9_-]{1,32})$/.exec(uri);
  if (!match || match[0] !== uri) throw new ApplicationError("not_found", "board resource not found");
  return match[1]!;
}

// A URI no source has the shape of is InvalidParams: nothing exists there to hide. One that has a source's shape is
// judged by authorizeSource, whether or not it exists. Only the canonical spelling is a source: an address's other
// escapes would be aliases of one stream.
export function parseSource(uri: unknown): Source {
  if (typeof uri !== "string") return invalid("arguments.uri must be a string");
  if (uri === INBOX) return { kind: "inbox", uri };
  if (uri === CLAIMS) return { kind: "claims", uri };
  if (uri === PEERS) return { kind: "peers", uri };
  if (uri.startsWith(ADDRESS_PREFIX)) {
    let address: string;
    try { address = decodeURIComponent(uri.slice(ADDRESS_PREFIX.length)); } catch { return invalid(`not a grayboard source: ${uri}`); }
    if (!address || inboxAddressUri(address) !== uri) return invalid(`not a grayboard source: ${uri}`);
    return { kind: "address", uri, address };
  }
  try { return { kind: "board", uri, board: parseBoardResourceUri(uri) }; } catch { return invalid(`not a grayboard source: ${uri}`); }
}

// Whether `uri` has a §1 source's shape (whether or not the source exists).
export function isSourceUri(uri: string): boolean {
  try { parseSource(uri); return true; }
  catch (e) { if (e instanceof EventsRefusal) return false; throw e; }
}

// §3: opaque base64url JSON, the source URI, one position per stream ("" for a single-stream source, the address for
// an inbox) and the time up to which those positions are complete. A position, never a capability: every read
// re-derives what its caller may see, and an inbox walks the caller's own addresses, never the cursor's.
type Cursor = { u: string; p: Record<string, number>; t: number };

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(source: Source, text: unknown): Cursor | null {
  if (text === undefined || text === null) return null;
  if (typeof text !== "string") return invalid("cursor must be a string or null");
  let c: unknown;
  try { c = JSON.parse(Buffer.from(text, "base64url").toString("utf8")); } catch { return invalid("cursor does not parse"); }
  if (!c || typeof c !== "object") return invalid("cursor does not parse");
  const { u, p, t } = c as Record<string, unknown>;
  if (u !== source.uri) return invalid("cursor is for another source");
  if (typeof t !== "number" || !Number.isFinite(t) || !p || typeof p !== "object" || Array.isArray(p)) return invalid("cursor does not parse");
  const positions: Record<string, number> = {};
  for (const [k, v] of Object.entries(p)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return invalid("cursor does not parse");
    positions[k] = v;
  }
  return { u, p: positions, t };
}

// events/poll's and events/stream's paging arguments (§4).
// `floor`: the created-at before which rows are skipped, fixed when the request arrives (now − maxAgeMs): a stream's
// later reads keep its open's floor, so maxAgeMs bounds where replay starts and never drops a live row.
export type PageOptions = { maxEvents: number; floor?: number };
export function pageOptions(params: { maxEvents?: unknown; maxAgeMs?: unknown }, now: number): PageOptions {
  const { maxEvents, maxAgeMs } = params;
  if (maxEvents !== undefined && (typeof maxEvents !== "number" || !Number.isInteger(maxEvents) || maxEvents < 1)) invalid("maxEvents must be a positive integer");
  if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)) invalid("maxAgeMs must be a non-negative number");
  return { maxEvents: Math.min((maxEvents as number | undefined) ?? POLL_DEFAULT_EVENTS, POLL_MAX_EVENTS), ...(maxAgeMs !== undefined ? { floor: now - (maxAgeMs as number) } : {}) };
}

// Who reads (§1, §6): built by the application from its session, which alone knows its marks. A bound session is
// judged by its addresses, an unbound one by its principal; `seer` judges which names exist for it, as claim_list's
// and peer_list's do.
type Mark = { other_user?: true; ungranted?: true; delegated?: true };
export type EventReader = {
  // The reader's authContext (#1690 §5), which an address source is judged by; null for a reader with none (the Slack
  // bridge's `human`), which is refused every address.
  authContext: AuthContext | null;
  // A bound session's addresses (its inbox); empty unbound.
  addresses: string[];
  // Who board visibility is judged for: a board source and a post, as board_read's.
  boardViewer: BoardViewer;
  // Who a claim's board is judged for, as claim_list's.
  claimViewer: BoardViewer;
  seer: string;
  // The writer marks the read tools carry (application writerMarks), decided on `r` for these rows.
  marks(r: Read, messageIds: number[], postIds: number[]): Promise<{ message(id: number): Mark; post(id: number): Mark }>;
};

export type EventDeps = { repo: Repo; access: BoardAccess; now: () => number; retentionMs: number };

export type Occurrence = { eventId: string; name: typeof EVENT_NAME; timestamp: string; data: { kind: EventKind; uri: string; id: number; record: unknown } };
// A page: its events, each with the cursor just past it (a stream frame's), then the page's own cursor.
// `start`: where the page began, the cursor a stream's `active` carries: the request's positions, its time moved up to
// the cutoff a truncation was measured against, so a client told of a gap once isn't told again from the same cursor.
export type Page = { events: { event: Occurrence; cursor: string }[]; cursor: string; start: string; truncated: boolean; hasMore: boolean };

// The streams `source` reads for this reader, or Forbidden (§1). Called on every poll and every emit, so an address
// that another authContext binds, or a board that becomes hidden, is refused on the next read.
export async function authorizeSource(deps: EventDeps, r: Read, reader: EventReader, source: Source): Promise<string[]> {
  const { repo, access } = deps;
  switch (source.kind) {
    case "board":
      if (!(await visibleBoards(repo, access, r, reader.boardViewer, [source.board])).has(source.board)) forbidden();
      return [""];
    case "claims":
    case "peers":
      return [""];
    case "inbox":
      if (!reader.addresses.length) forbidden();
      return [...reader.addresses];
    case "address": {
      // The reader's authContext's while a live session of it holds the address, or, unheld, while the session of
      // its latest bound/moved event ran under it (#1690 §5): a watcher outlives its holder's end and is refused once
      // another authContext binds the address. The reserved `human` address is the Slack bridge's, with no session
      // row and no client path to it.
      const slash = source.address.lastIndexOf("/"), ctx = reader.authContext;
      if (slash < 0 || source.address.slice(slash + 1) === HUMAN_NAME || !ctx) forbidden();
      const holder = await repo.bindings.holderOf(r, source.address);
      if (holder !== null && (await repo.bindings.idRow(r, holder))?.ended_at !== null) forbidden();
      const session = holder ?? await repo.bindings.latestBinder(r, source.address);
      const owner = session === null ? undefined : await repo.hosted.authContextOf(r, session);
      if (!owner || !ctx || !sameAuthContext(owner, ctx)) forbidden();
      return [source.address];
    }
  }
}

// One stream's rows past a position, oldest first, and its head (the newest committed row's id, 0 with none).
type Row = { id: number; at: number; stream: string };
type Rendered = { kind: EventKind; record: unknown } | null;
type Stream<R extends { id: number }> = {
  head(r: Read, stream: string): Promise<number>;
  after(r: Read, stream: string, afterId: number, limit: number): Promise<R[]>;
  at(row: R): number;
  // Each row as its reader is shown it, or null for one it isn't (§1, §2): the cursor still moves past it.
  render(r: Read, rows: R[]): Promise<Rendered[]>;
};

function streamOf(deps: EventDeps, reader: EventReader, source: Source): Stream<{ id: number }> {
  const { repo, access } = deps;
  switch (source.kind) {
    case "board": {
      const s: Stream<Post> = {
        head: (r) => repo.boards.lastPostId(r, source.board),
        after: (r, _, id, n) => repo.boards.postsAfter(r, source.board, id, n),
        at: (p) => p.created_at,
        async render(r, rows) {
          const marks = await reader.marks(r, [], rows.map((p) => p.id));
          // An ungranted row is mail, never a push that makes an agent act (principle 9): readable by tool only.
          return rows.map((p) => { const m = marks.post(p.id); return m.ungranted ? null : { kind: "post", record: { ...p, ...m } }; });
        },
      };
      return s as Stream<{ id: number }>;
    }
    case "inbox":
    case "address": {
      const s: Stream<MessageRow> = {
        head: (r, a) => repo.messages.lastTo(r, a),
        after: (r, a, id, n) => repo.messages.after(r, a, id, n),
        at: (m) => m.created_at,
        async render(r, rows) {
          const marks = await reader.marks(r, rows.map((m) => m.id), []);
          return rows.map((m) => { const k = marks.message(m.id); return k.ungranted ? null : { kind: "dm", record: { ...showMessage(m), ...k } }; });
        },
      };
      return s as Stream<{ id: number }>;
    }
    case "claims": {
      const s: Stream<ClaimEventRecord> = {
        head: (r) => repo.claims.lastEventId(r),
        after: (r, _, id, n) => repo.claims.eventsAfter(r, id, n),
        at: (e) => e.at,
        async render(r, rows) {
          const boards = await visibleBoards(repo, access, r, reader.claimViewer, rows.flatMap((e) => (e.board ? [e.board] : [])));
          const seen = await seenAmong(repo, access, r, reader.seer, rows.map((e) => e.handle));
          // No held_by: only a refused row has one, and refusals aren't in this stream.
          return rows.map((e) => ({ kind: "claim", record: claimView({ key: e.key, event: e.event, at: e.at, expires_at: e.expires_at, holder: e.handle, note: e.note, board: e.board }, !e.board || boards.has(e.board), seen.has(e.handle)) }));
        },
      };
      return s as Stream<{ id: number }>;
    }
    case "peers": {
      const s: Stream<BindingEventRecord> = {
        head: (r) => repo.bindings.lastEventId(r),
        after: (r, _, id, n) => repo.bindings.eventsAfter(r, id, n),
        at: (e) => e.at,
        async render(r, rows) {
          const seen = await seenAmong(repo, access, r, reader.seer, rows.map((e) => e.name));
          return rows.map((e) => (seen.has(e.name) ? { kind: "binding", record: { name: e.name, event: e.event, at: e.at } } : null));
        },
      };
      return s as Stream<{ id: number }>;
    }
  }
}

// The poll read (§3, §4), on `r`. A null cursor returns no events and the current position. Otherwise each stream is
// read past its position (an inbox address the cursor lacks starts at its head), the rows merged by id and scanned at
// most POLL_SCAN_ROWS in all; a row its reader isn't shown is skipped and the position still moves past it, so a page
// costs its own scan. The page's time is `now` when every stream reached its head, else the created-at of the last
// row scanned in each stream that stopped early (its old time if none was).
export async function readPage(deps: EventDeps, r: Read, reader: EventReader, source: Source, cursorText: unknown, opts: PageOptions): Promise<Page> {
  const cursor = decodeCursor(source, cursorText);
  const streams = await authorizeSource(deps, r, reader, source);
  const kind = streamOf(deps, reader, source);
  const now = deps.now();
  const positions: Record<string, number> = {};
  for (const s of streams) positions[s] = cursor?.p[s] ?? (await kind.head(r, s));
  if (!cursor) { const head = encodeCursor({ u: source.uri, p: positions, t: now }); return { events: [], cursor: head, start: head, truncated: false, hasMore: false }; }

  // Rows before the floor are skipped; truncated says rows past the cursor may be missing (pruned, or under the floor).
  const floor = opts.floor ?? -Infinity;
  const cutoff = Math.max(now - deps.retentionMs, floor);
  const truncated = cursor.t < cutoff;
  const start = encodeCursor({ u: source.uri, p: { ...positions }, t: truncated ? cutoff : cursor.t });

  const fetched = new Map<string, number>();
  const rows: (Row & { row: { id: number } })[] = [];
  for (const s of streams) {
    // One past the scan, so a stream with more than one page's rows is never taken as read to its head.
    const got = await kind.after(r, s, positions[s]!, POLL_SCAN_ROWS + 1);
    fetched.set(s, got.length);
    for (const row of got) rows.push({ id: row.id, at: kind.at(row), stream: s, row });
  }
  rows.sort((a, b) => a.id - b.id);
  const scanned = rows.slice(0, POLL_SCAN_ROWS);
  const rendered = await kind.render(r, scanned.map((x) => x.row));

  const done = new Map<string, number>(), lastAt = new Map<string, number>();
  const shownAt: { event: Occurrence; p: Record<string, number>; at: number }[] = [];
  for (const [i, x] of scanned.entries()) {
    if (shownAt.length >= opts.maxEvents) break;
    positions[x.stream] = x.id;
    done.set(x.stream, (done.get(x.stream) ?? 0) + 1);
    lastAt.set(x.stream, x.at);
    const shown = rendered[i];
    if (!shown || x.at < floor) continue;
    shownAt.push({ event: { eventId: `${shown.kind}:${x.id}`, name: EVENT_NAME, timestamp: new Date(x.at).toISOString(), data: { kind: shown.kind, uri: source.uri, id: x.id, record: shown.record } }, p: { ...positions }, at: x.at });
  }
  const incomplete = streams.filter((s) => (done.get(s) ?? 0) < fetched.get(s)!);
  const t = Math.min(now, ...incomplete.map((s) => lastAt.get(s) ?? cursor.t));
  // An event's cursor is complete no later than its row, nor than the page: the rest of the page is still unread.
  const events = shownAt.map((e) => ({ event: e.event, cursor: encodeCursor({ u: source.uri, p: e.p, t: Math.min(e.at, t) }) }));
  return { events, cursor: encodeCursor({ u: source.uri, p: positions, t }), start, truncated, hasMore: incomplete.length > 0 };
}
