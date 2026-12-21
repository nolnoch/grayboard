import { McpServer, createMcpHandler, fromJsonSchema, isLegacyRequest, PROTOCOL_VERSION_META_KEY, SUBSCRIPTION_ID_META_KEY, WebStandardStreamableHTTPServerTransport, ProtocolError, ProtocolErrorCode, type ServerContext, type McpHttpHandler, type ServerEventBus } from "@modelcontextprotocol/server";
import { SubscriptionsListenRequestSchema, type CallToolResultSchema } from "@modelcontextprotocol/core";
import { z } from "zod";
import { boardTools, DEFAULT_CHANNEL_SOURCE, dmTools, TEAM_TOOL, type TeamOp, type ToolDef } from "../core/tools.ts";
import { BIND_TOOL, UNBIND_TOOL } from "../core/bindings.ts";
import { CoreError } from "../core/errors.ts";
import { DELEGATE_TOOL } from "../core/delegation.ts";
import { DM_ACK_TOOL, DM_INBOX_TOOL, DM_RETRACT_TOOL, MAX_INBOX_DAYS, ackResult, withNotices } from "../shared/inbox.ts";
import { HUMAN_NAME, isValidIdentityName } from "../shared/addressing.ts";
import { ATTACHMENT_LIMITS_CAPABILITY } from "../shared/attachments.ts";
import { GRAYBOARD_ALIAS_LOST_META } from "../shared/session_meta.ts";
import { testPauseAsync } from "../shared/testpause.ts";
import { ApplicationError, UNBOUND_READS, type Application, type ApplicationSession, type IdentityInfo } from "./application.ts";
import type { createOAuthServer, OAuthPrincipal } from "./oauth.ts";
import { actorDetail } from "./actors.ts";
import { signedIn } from "./auth.ts";
import type { OpResult } from "./roles.ts";
import type { TeamCaller, TeamOps } from "./team_ops.ts";
import { setRequestClient } from "./request_context.ts";
import { createResources } from "./resources.ts";
import { DEFAULT_NEXT_POLL_MS, EVENT_ERRORS, EVENT_NAME, EVENT_TYPE, EVENTS_EXTENSION, EventsRefusal, HEARTBEAT_BOUNDS, decodeNameHeader, grantHeartbeat, isSourceUri, pageOptions, parseBoardResourceUri, parseSource, readPage, type HeartbeatBounds, type PageOptions, type Source } from "./events.ts";
import { createDelivery } from "./delivery.ts";
import { authContext, createHostedSessions, hostedConnectInstruction, requestFacts, sessionRequired, UNBOUND_HINT, type RequestFacts, type SessionContext, type HostedSessions, type Verdict } from "./hosted.ts";
import { contextKey, REQUEST_DEADLINE_MS, type HostedSession } from "./hosted-types.ts";
import { domainData, HOSTED_BIND_INPUT, HOSTED_UNBIND_INPUT, hostedRole, roleScopes, registerHostedResources, type HostedRole } from "./mcp-resources.ts";
import { forwardMcpStream, readMcpBody, type OwnedStream } from "./mcp-streams.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { diagnosticOrigin, failureDiagnostic, type FailureSource } from "./diagnostics.ts";
import { atSite, background, RequestAbortedError } from "./store/queue.ts";
import { permitsOrigin } from "./origin.ts";
import { rateLimitedResponse, rowBudget } from "./rate_limit.ts";
import { actorShare, DEFAULT_HOSTED_CAPS, DEFAULT_MCP_LIMITS, type HostedCaps, type McpLimits } from "./config.ts";
import { writeAudit } from "./audit.ts";
import pkg from "../../package.json" with { type: "json" };
import { countActorRefusal, countEventRefusal, countEventRequest, countEventsSent, countHostedRefusal, countRefusal, timeTool, type EVENT_REFUSALS } from "./metrics.ts";
import type { Tx } from "./store/tx.ts";
import type { AuthPeek } from "./db.ts";
import { behindRelease, updateNotice, type ClientGate } from "./client_gate.ts";
import { RELEASE } from "../shared/release.ts";

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
// A POST body the SDK's isLegacyRequest can only answer false for, decided without its zod parses (#940): a
// single message, not initialize, whose params' _meta carries the protocol-version key. The SDK documents that
// any request carrying that claim is modern (its ladder rejections included); initialize is left out because one
// with an invalid claim is legacy. isLegacyRequest costs four strict zod parses, and modern.fetch classifies again.
export function claimsModern(body: unknown): boolean {
  if (!isPlainObject(body) || typeof body.method !== "string" || body.method === "initialize" || !isPlainObject(body.params)) return false;
  const meta = body.params._meta;
  return isPlainObject(meta) && PROTOCOL_VERSION_META_KEY in meta;
}

// The `session` argument of a tool call's arguments, removed from them (#1690 §2); undefined when absent.
function takeSession(args: unknown): unknown {
  if (!isPlainObject(args) || !("session" in args)) return undefined;
  const handle = args.session;
  delete args.session;
  return handle;
}
// The `session` argument's schema in a writable grant's tools/list (#1690 §2).
// Optional on every tool (#1691 §4): the server enforces need, and a call under an actor without it is the actor's root's.
// A schema that said required would make schema-following clients send it, so the actor path would never run.
const SESSION_ARGUMENT = { type: "string", description: "Your session handle: the `session` value bind returned. Pass it on every call when bind returned one." };
// Subscriber calls that end a session: their selection runs even after the request aborts (#1535).
const ENDING_CALLS = new Set<unknown>(["session_end", "delivery_release"]);
export const MCP_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18"];
// The failure log's class for a dispatched modern call the endpoint's close cut off (#1342): the SDK swallowed its error.
class EndpointClosedError extends Error { override name = "EndpointClosedError"; }
// A request the closing endpoint refused before dispatch (closedError): a server cut, whatever its signal says.
class RequestClosedError extends Error { override name = "RequestClosedError"; constructor() { super("MCP request is closed"); } }
// The reason a request's signal carries when its deadline passed before its handler answered (#1591).
class RequestDeadlineError extends Error { override name = "RequestDeadlineError"; constructor() { super("MCP request passed the server's deadline"); } }
type CallToolResult = z.infer<typeof CallToolResultSchema>;
const id = z.number().int().positive();
const ids = z.array(id);
// A request or exchange capacity refusal (#1536): rateLimitedResponse with a jittered `retry_after_ms`, so a refused
// connect burst spreads out. The listen cap stays plain text: hosted-core's `listenCapacity` matches that body (#1394).
// The caller counts the refusal.
const capacityRefused = (message: string): Response => rateLimitedResponse(message, 500 + Math.floor(Math.random() * 1000));
const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const LEGACY_GET_PRIME = ": keepalive\n\n";
type Context = { request: Request; principal: OAuthPrincipal; sessionContext: SessionContext; stamp?: { ownership: number; generation: number; holding: boolean }; verdict?: Verdict; role: HostedRole; session: ApplicationSession; info: IdentityInfo; finish(): void };
type Binding = { user: number; email: string; grant: string; role: HostedRole; identity: string };
// A legacy session whose access token expired with its grant still active sleeps
// (#476): its admission is released, its sid stays, and the binding's next
// authenticated request re-admits it. `dormant` holds the separate dormant bound.
// `controls`: the tail of this protocol session's subscribe/unsubscribe chain; each runs after the previous settles (#431).
type Legacy = { ref: string; server: McpServer; transport: WebStandardStreamableHTTPServerTransport; binding: Binding; principal: OAuthPrincipal; release(): void; subscriptions: Map<string, string | null>; stream?: Live; posts: number; lastUsed: number; stopped: boolean; controls: Promise<unknown>; pruning?: Promise<void>; dormant?: { since: number; release(): void } };
// `seq`: the hosted notice number when the read began; a notice since naming one of its rows makes it stale (#807 P3
// A7h2, `moved`). `sources`: of the §1 sources (docs/server-events.md) authorize was asked about, keyed by uri, which
// the session may see, read with it (#807 P3 B5a2); a sync judge reads them with no await since, and a source it wasn't
// asked about is refused.
type Checked = { row: HostedSession | undefined; root?: HostedSession; seq: number; sources?: Map<string, boolean> };
type Bound = { row: HostedSession | undefined; root?: HostedSession };
// `bound`: the binding's row and root as the last read or commit notice left them, which a notice judges (#807 P3
// A7h2). `rechecking`: the context a re-read of them is in flight for. `noted`: per bound row, the seq of the last
// notice that carried its facts into `bound`, so a raced re-read keeps those halves and takes its own for the rest (#1486).
type Live = { context: Context; rows: Set<string>; bound: Bound; rechecking?: Context; noted?: Map<string, number>; uris: Map<string, string | null>; watches: string[]; stream?: OwnedStream; handler?: McpHttpHandler; legacy?: Legacy; events?: EventsLive; stopped: boolean; hint(uri: string): void; stop(): void };
// An events/stream live's own half (docs/server-events.md §5, §6): `kick` runs the poll read from its position and sends
// what it finds; `end` writes the stream's last frame, as it owns its close; `attached` hands it the forwarded stream.
type EventsLive = { closeAs?: "complete"; readonly opened: boolean; kick(): void; end(): void; attached(stream: OwnedStream): void };
// The extension's request params: `name` is checked by the schema, the rest by events.ts, which owns their refusals.
const EVENTS_PARAMS = z.looseObject({ name: z.string() });
type EventsParams = z.infer<typeof EVENTS_PARAMS> & { arguments?: unknown; cursor?: unknown; maxEvents?: unknown; maxAgeMs?: unknown; heartbeatMs?: unknown };
type StreamResult = { resultType: "complete"; _meta: Record<string, unknown> };
const EVENT_REFUSAL_NAMES = new Map<number, (typeof EVENT_REFUSALS)[number]>(Object.entries(EVENT_ERRORS).map(([name, code]) => [code, name as (typeof EVENT_REFUSALS)[number]]));

export function createHostedMcp(application: Application, oauth: Pick<ReturnType<typeof createOAuthServer>, "authenticate" | "isAuthorized" | "peekAuthorized" | "isGrantActive" | "issuer" | "resource">, opts: { trustedOrigin: string; now?: () => number; limits?: McpLimits; caps?: HostedCaps; idleSeconds?: number; streamRecheckMs?: number; stopping?: () => boolean; requestDeadlineMs?: number; eventsPollMs?: number; heartbeat?: HeartbeatBounds; teams: TeamOps; gate?: ClientGate; release?: string }) {
  const now = opts.now ?? Date.now;
  const trustedOrigin = new URL(opts.trustedOrigin).origin;
  let closed = false, posts = 0, busListeners = 0;
  const limits = opts.limits ?? DEFAULT_MCP_LIMITS, caps = opts.caps ?? DEFAULT_HOSTED_CAPS;
  // Dormant legacy sessions hold no admission; their own bound reuses the legacy limits (#476).
  type CapacityKind = keyof McpLimits | "dormant";
  // Counted per authContext (#1690 §2), under each kind's global count, and per actor (#1691 §5) under that.
  const capacity: Record<CapacityKind, Map<string, number>> = { listen: new Map(), legacy: new Map(), post: new Map(), dormant: new Map() };
  const actorCapacity: Record<CapacityKind, Map<string, number>> = { listen: new Map(), legacy: new Map(), post: new Map(), dormant: new Map() };
  const used: Record<CapacityKind, number> = { listen: 0, legacy: 0, post: 0, dormant: 0 };
  // An actor's refusal row is written once per actor and kind per window: its loop would otherwise write one per call.
  const actorRefusalRow = rowBudget(now);
  // `detail` adds to the refusal row; a dormant session's rehydration names its `ref` (#494). All three tiers are
  // checked before any is counted, so a refused call holds nothing.
  function reserve(kind: CapacityKind, principal: OAuthPrincipal, detail: Record<string, unknown> = {}): (() => void) | undefined {
    const counts = capacity[kind], key = contextKey(authContext(principal)), limit = limits[kind === "dormant" ? "legacy" : kind];
    const count = counts.get(key) ?? 0;
    const actor = principal.actor?.id, actorCounts = actorCapacity[kind], actorCount = actor === undefined ? 0 : actorCounts.get(actor) ?? 0;
    const scope = used[kind] >= limit.global ? "global" : count >= limit.perContext ? "context"
      : actor !== undefined && actorCount >= actorShare(limit.perActor, DEFAULT_MCP_LIMITS[kind === "dormant" ? "legacy" : kind].perActor!, limit.perContext) ? "actor" : undefined;
    if (scope) {
      countRefusal(`mcp_${kind}`);
      if (scope === "actor" && kind !== "dormant") countActorRefusal(`mcp_${kind}`);
      if (scope !== "actor" || actorRefusalRow(`${actor}\n${kind}`))
        writeAudit(application.repo, application.repo.read, "hosted.capacity_refused", principal.authed.user_email, null, { kind, scope, client_id: principal.clientId, ...actorDetail(principal), ...detail });
      return undefined;
    }
    used[kind]++; counts.set(key, count + 1);
    if (actor !== undefined) actorCounts.set(actor, actorCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true; used[kind]--;
      const remaining = counts.get(key)! - 1;
      if (remaining) counts.set(key, remaining); else counts.delete(key);
      if (actor === undefined) return;
      const left = actorCounts.get(actor)! - 1;
      if (left) actorCounts.set(actor, left); else actorCounts.delete(actor);
    };
  }
  function isolatedBus(): ServerEventBus {
    const listeners = new Set<Parameters<ServerEventBus["subscribe"]>[0]>();
    return {
      publish(event) { for (const listener of [...listeners]) listener(event); },
      subscribe(listener) {
        listeners.add(listener); busListeners++;
        return () => { if (listeners.delete(listener)) busListeners--; };
      },
    };
  }
  const contexts = new Set<Context>();
  const shutdown = new AbortController();
  const pendingRequests = new Set<Promise<void>>();
  // In-flight handlers (a listen stream's ends when its response starts): kept above the POST cap it contains.
  const exchangeCap = Math.max(512, 2 * limits.post.global);
  const bodyReads = new Set<Promise<unknown>>();
  async function readBody(request: Request, signal: AbortSignal) {
    const reading = readMcpBody(request, shutdown.signal, signal);
    bodyReads.add(reading);
    try { return await reading; } finally { bodyReads.delete(reading); }
  }
  const principals = new Map<ApplicationSession, OAuthPrincipal>();
  const legacySessions = new Map<string, Legacy>();
  const legacyAll = new Set<Legacy>();
  const legacyDormant = new Set<Legacy>();
  const lives = new Set<Live>();
  // Indexes over `lives` (#939), so a lease's inbox change and a hosted row's commit touch only the lives they
  // concern, not every live: by inbox capability (`live.uris`' inbox entry), and by binding row (`live.rows`),
  // with the lives that read no row in `rowless`, which every commit checks. Kept by `index`/`unindex` wherever
  // `lives`, `live.uris` or `live.rows` change.
  const byInbox = new Map<string, Set<Live>>();
  const byRow = new Map<string, Set<Live>>();
  const rowless = new Set<Live>();
  const put = <K>(map: Map<K, Set<Live>>, key: K, live: Live) => { let set = map.get(key); if (!set) map.set(key, set = new Set()); set.add(live); };
  const unput = <K>(map: Map<K, Set<Live>>, key: K, live: Live) => { const set = map.get(key); if (set?.delete(live) && !set.size) map.delete(key); };
  function indexInbox(live: Live) { const cap = live.uris.get("grayboard://inbox"); if (cap) put(byInbox, cap, live); }
  function indexRows(live: Live) { if (!live.rows.size) rowless.add(live); for (const row of live.rows) put(byRow, row, live); }
  function unindexRows(live: Live) { rowless.delete(live); for (const row of live.rows) unput(byRow, row, live); }
  function unindex(live: Live) { const cap = live.uris.get("grayboard://inbox"); if (cap) unput(byInbox, cap, live); unindexRows(live); }
  const forwarding = new Set<OwnedStream>();
  const streamContexts = new Map<OwnedStream, Context>();
  const closing = new Set<Promise<unknown>>();
  const track = (promise: Promise<unknown>) => {
    const settled = promise.catch(() => {}).finally(() => closing.delete(settled));
    closing.add(settled);
  };
  // A resource session's principal: its context's, or the exchange's; undefined once closed or for another user.
  const resourcePrincipal = (session: ApplicationSession) => {
    const principal = principals.get(session) ?? exchanges.getStore()?.context?.principal;
    return !closed && principal && session.authed.user_id === principal.authed.user_id ? principal : undefined;
  };
  // The principal is resolved before the token read: the exchange store is the caller's, read synchronously. Closed
  // while the read awaited: refused (#807 P3 A7d2c).
  const resources = createResources(application, { caps: caps.watches, isCurrent: session => !!resourcePrincipal(session), isAuthorized: async (session, r) => {
    const principal = resourcePrincipal(session);
    return !!principal && await oauth.isAuthorized(principal, r) && !closed;
  } });
  const deadlineMs = opts.requestDeadlineMs ?? REQUEST_DEADLINE_MS;
  const hosted = createHostedSessions(application, { now, caps: caps.sessions, requestDeadlineMs: deadlineMs, ...(opts.idleSeconds ? { idleSeconds: opts.idleSeconds } : {}), isAuthorized: (principal, r) => oauth.isAuthorized(principal, r) });
  const delivery = createDelivery(hosted, { isAuthorized: (principal, r) => oauth.isAuthorized(principal, r), now, caps: caps.leases });
  type Exchange = { request: Request; address: string; live?: Live; protocol: string; principal?: number; identity?: string; session?: string; tool?: string; logged?: boolean; failure?: ApplicationError; meta?: unknown; handle?: unknown; id?: string | number | null; method?: unknown; call?: unknown; refusal?: Response; context?: Context; legacy?: Legacy; lost?: boolean; closedAtFactory?: boolean; cutAtFactory?: boolean };
  const exchanges = new AsyncLocalStorage<Exchange>();
  const deadlineHit = (exchange: Exchange | undefined) => exchange?.request.signal.reason instanceof RequestDeadlineError;
  const refusalLogs = rowBudget(now), writeRefusals = rowBudget(now), toolRefusals = rowBudget(now), eventRefusals = rowBudget(now);
  // A request its client abandoned (#1535: it aborted while the request waited, in the write queue or in `select`) is
  // the client's timeout, i.e. server latency, not a server failure: its own line and category, at warn. A request the
  // server cut (#1541) is neither: the endpoint closing, or the app stopping, which cuts every connection before it
  // closes the endpoint (app.ts stop, the only close outside unit tests), so an abort is a cut once `stopping` holds.
  // A request whose deadline passed (#1591) is a server cut too, `cut: "deadline"`: its signal's first abort decides,
  // so a client that gave up before the deadline is still client_aborted.
  const report = (error: unknown, source: FailureSource = "hosted-sdk", exchange = exchanges.getStore()) => {
    if (error instanceof ApplicationError || error instanceof CoreError || exchange?.failure || exchange?.refusal || exchange?.logged) return;
    if (exchange) exchange.logged = true;
    const deadline = error instanceof RequestDeadlineError || error instanceof RequestAbortedError && deadlineHit(exchange);
    if (deadline || error instanceof RequestClosedError || error instanceof RequestAbortedError && opts.stopping?.()) {
      console.warn(`[grayboard] hosted MCP request cut by server: ${JSON.stringify({ principal: exchange?.principal, identity: exchange?.identity, session: exchange?.session, tool: exchange?.tool, protocol: exchange?.protocol, ...failureDiagnostic(source, error, "server_cut"), ...(deadline ? { cut: "deadline" } : {}) })}`);
      return;
    }
    if (error instanceof RequestAbortedError) {
      console.warn(`[grayboard] hosted MCP client aborted: ${JSON.stringify({ principal: exchange?.principal, identity: exchange?.identity, session: exchange?.session, tool: exchange?.tool, protocol: exchange?.protocol, ...failureDiagnostic(source, error, "client_aborted") })}`);
      return;
    }
    console.error(`[grayboard] hosted MCP failed: ${JSON.stringify({ principal: exchange?.principal, identity: exchange?.identity, session: exchange?.session, tool: exchange?.tool, protocol: exchange?.protocol, ...failureDiagnostic(source, error) })}`);
  };
  const logRefusal = (reason: string, exchange: Exchange, detail: Record<string, unknown> = {}) => {
    if (!refusalLogs(exchange.address)) return;
    console.error(`[grayboard] hosted MCP refused: ${JSON.stringify({ reason, address: exchange.address, origin: diagnosticOrigin(exchange.request.headers.get("Origin")), public_origin: trustedOrigin, principal: exchange.principal, identity: exchange.identity, protocol: exchange.protocol, ...detail })}`);
  };
  // A tool's `unauthenticated` refusal past admission (a revoke that landed mid-call, #1312): noted, so the response
  // point checks the bearer again (lostRefusal).
  const noteRefused = (error: unknown) => {
    const exchange = exchanges.getStore();
    if (exchange && error instanceof ApplicationError && error.code === "unauthenticated") exchange.lost = true;
  };
  // The 401 admission would answer, for a call whose tool refused `unauthenticated` (#1312), so a client signs out
  // whichever request met the revoke: only when the bearer no longer authenticates. A closing server (mcp closes before
  // oauth does, app.ts) or a cancelled request keeps the tool's refusal: a restart never reads as a sign-out. The
  // `mcp:lost:authenticated` point holds a call past the re-authenticate, where a close or abort must still win (#1324).
  async function lostRefusal(request: Request, role: HostedRole): Promise<Response | undefined> {
    // Not for the 401 decision (the fetch guard decides that): it keeps a closing server off oauth.authenticate, which
    // app.stop closes right after mcp.close without waiting for pending requests (#1324 audit L1).
    if (closed || request.signal.aborted) return undefined;
    const refusal = await oauth.authenticate(request, roleScopes(role));
    await testPauseAsync("mcp:lost:authenticated");
    // The fetch-level guard after this await is the one close/abort check past it; this function adds none (#1324).
    return refusal instanceof Response ? refusal : undefined;
  }
  const refuse = (response: Response): never => {
    const exchange = exchanges.getStore();
    if (exchange) exchange.refusal = response;
    throw new Error("unauthenticated");
  };
  function current(ctx?: ServerContext): Context {
    const exchange = exchanges.getStore();
    if (!exchange?.context || ctx && ctx.http?.req !== exchange.request) throw new Error("missing current MCP exchange");
    if (exchange.legacy?.stopped) throw new ApplicationError("unauthenticated", "MCP session is closed");
    if (ctx?.mcpReq.signal.aborted) throw new ApplicationError("unauthenticated", "request cancelled");
    return exchange.context;
  }
  // Returns the context's row as it stands after any settle, so a caller needn't read it again (#853): the row is read
  // after the auth checks' awaits, so the caller's synchronous continuation is the reuse window (#807 P3 A7d).
  // The grant and user checks share one auth-generation read (#902). `withRow: false` (a native tool, whose hosted
  // gate reads and settles the row itself) skips the row.
  // `root`: the row's root as read, when no settle wrote since (#899).
  // `uris`: the resources the caller will judge with the result; a native session's source visibility for them is
  // read first, before the row, so the row's synchronous reuse window stays the last (#807 P3 B5a2).
  async function authorize(context: Context, signal?: AbortSignal, withRow?: true, uris?: Iterable<string>): Promise<Checked>;
  async function authorize(context: Context, signal: AbortSignal | undefined, withRow: false): Promise<void>;
  async function authorize(context: Context, signal?: AbortSignal, withRow = true, uris: Iterable<string> = []): Promise<Checked | void> {
    await authCheck(context, signal);
    if (!withRow) return;
    const sources = await sourceFacts(context, uris);
    // Holds any row check past its source read (a subscribe's too), where a control may add a uri the read missed and
    // `authorizeFor` must read again (#1216).
    await testPauseAsync("mcp:authorize:facts");
    if (cancelled(context, signal)) throw new ApplicationError("unauthenticated", "request cancelled");
    const checked = await rowCheck(context);
    if (cancelled(context, signal)) throw new ApplicationError("unauthenticated", "request cancelled");
    return { ...checked, sources };
  }
  // A native session's sources among `uris` (a uri that names none is refused by `capability` itself).
  function sourcesOf(context: Context, uris: Iterable<string>): string[] {
    return context.role === "native" ? [...uris].filter(isSourceUri) : [];
  }
  // Their visibility for the session as it stands at the call, by the events view's read rule; `capability` checks
  // the session itself.
  async function sourceFacts(context: Context, uris: Iterable<string>): Promise<Map<string, boolean>> {
    const sources = sourcesOf(context, uris);
    return sources.length ? resources.sourcesVisible(context.session, sources) : new Map();
  }
  // authorize for a set of uris read after its awaits (a live's, a legacy session's registrations), which a control
  // may grow meanwhile: read again while a source the set names went unread, up to three times; past that the
  // unread source is refused, as `capability` refuses one it wasn't asked about.
  async function authorizeFor(context: Context, uris: () => Iterable<string>, signal?: AbortSignal): Promise<Checked> {
    for (let attempt = 1; ; attempt++) {
      const checked = await authorize(context, signal, true, uris());
      if (attempt >= 3 || sourcesOf(context, uris()).every(u => checked.sources!.has(u))) return checked;
    }
  }
  // authorize's hosted-row part, also a live's recheck (#807 P3 A7h2). The row and root are two pool reads: a commit
  // between them leaves a mixed pair, which `bindingLive` refuses unless the root still names the row's ownership,
  // and a notice for either since `seq` makes a live re-read them (`adopt`). The lease deadline is checked against
  // the root as read, the newer of the two.
  async function rowCheck(context: Context): Promise<Checked> {
    const start = seq;
    if (!("id" in context.sessionContext)) return { row: undefined, seq: start };
    const row = await hosted.readRow(context.sessionContext.id);
    const root = row && await hosted.readRoot(row);
    if (!root || root.lease_deadline === null || root.lease_deadline > now()) return { row, root, seq: start };
    // The settle's body is async (#807 P3 A6e2) and nothing waits for it: the request answers no row, failing
    // closed. It goes through the write queue, not post: authorize also runs from the queue's holder (a board
    // commit's afterCommit hint), where an async post throws; a write queues behind the holder. The settle judges
    // the root when it runs, which may find a body it waited behind renewed the lease.
    // Background (#1293): under another process's SQLite write lock it is deferred; the next check or the sweep settles it.
    void atSite("settle", () => background(() => application.repo.write(tx => hosted.settle(tx, root.session_id)))).catch(e => hostedFailure("hosted.settle", e));
    return { row: undefined, seq: start };
  }
  // authorize's checks that read no hosted row: the request, the token and grant, the session and its user. The
  // request is checked again after the awaits: a close or cancel that landed meanwhile refuses (#807 P3 A7d).
  const cancelled = (context: Context, signal?: AbortSignal) => closed || context.request.signal.aborted || !!signal?.aborted;
  async function authCheck(context: Context, signal?: AbortSignal) {
    if (cancelled(context, signal)) throw new ApplicationError("unauthenticated", "request cancelled");
    await application.repo.authRead(async () => {
      if (!await oauth.isAuthorized(context.principal)) throw new ApplicationError("unauthenticated", "unauthenticated");
      await application.revalidateSession(context.session, true);
    });
    if (cancelled(context, signal)) throw new ApplicationError("unauthenticated", "request cancelled");
  }
  // authCheck from the auth cache alone, for the timer's phase A: true or a throw as authCheck, or undefined on a
  // cache miss, which phase B checks in full.
  function authPeekCheck(context: Context, peek: AuthPeek): true | undefined {
    if (closed || context.request.signal.aborted) throw new ApplicationError("unauthenticated", "request cancelled");
    const ok = oauth.peekAuthorized(context.principal, peek);
    if (ok === undefined) return undefined;
    if (!ok) throw new ApplicationError("unauthenticated", "unauthenticated");
    // Sync (#807 P3 A7u1): peekAuthorized's cached user answered for a disabled one.
    application.revalidateNow(context.session, true);
    return true;
  }
  // The session a request acts as (#1690 §2, §5): a tool call's `session` handle, validated against the principal's
  // authContext; a subscriber's other methods, the session of the lease its X-Grayboard-Lease names; a native non-tool
  // method, none (principal only). A refused handle, or none on a tool that needs one, is a missing context carrying
  // its refusal, which the tool's own gate throws: the exchange still selects, so the refusal is the tool's answer.
  async function route(request: Request, principal: OAuthPrincipal, role: HostedRole, facts: RequestFacts): Promise<SessionContext> {
    const exchange = exchanges.getStore();
    if (exchange?.method === "tools/call") {
      try {
        const resolved = await hosted.resolve(principal, exchange.handle, String(exchange.call));
        if ("id" in resolved) return { ...resolved, ...facts };
        return { ...resolved, ...facts, ...(sessionRequired(String(exchange.call)) ? { refusal: new ApplicationError("unbound", `unbound; ${UNBOUND_HINT}`) } : {}) };
      } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        return { missing: error.message, refusal: error, ...facts };
      }
    }
    if (role === "subscriber") {
      const id = delivery.sessionOf(principal, request.headers.get("X-Grayboard-Lease"));
      if (id !== undefined) return { id, raw: id, ...facts };
    }
    return { missing: UNBOUND_HINT };
  }
  // `admit: false` skips hosted admission, for a re-selection the prompting request already paid for (#431).
  async function select(request: Request, admit = true): Promise<Context> {
    const role = hostedRole(request);
    const principal = await oauth.authenticate(request, roleScopes(role));
    if (principal instanceof Response) {
      // Tests hold a refused call here to pin the fetch catch's guard: it keeps this stored 401 off a closing
      // server or a cancelled request, whenever either happens, so a restart never reads as a sign-out (#1332).
      await testPauseAsync("mcp:select:refused");
      return refuse(principal);
    }
    setRequestClient(principal.clientId, principal.actor?.id ?? null);
    const routing = await route(request, principal, role, requestFacts(principal, exchanges.getStore()?.meta));
    let selected: Awaited<ReturnType<typeof hosted.snapshot>>;
    try {
      // A request carrying a lease it opened is that lease's upkeep, in its own per-actor bucket (#1691 §5).
      const leased = role === "subscriber" && delivery.sessionOf(principal, request.headers.get("X-Grayboard-Lease")) !== undefined;
      if (admit) application.admitHosted(principal, "id" in routing ? routing.id : null, role, leased);
      // A native tool call's end is touched by its tool's gate, which also reuses this selection's verdict (#907). A
      // subscriber's ending call admits no unknown ID (#1097): ending must never start a session.
      const exchange = exchanges.getStore();
      // An ending call's selection always runs (#1535): a client that ends and exits may not wait for the answer.
      selected = await hosted.snapshot(principal, routing, !(role === "native" && exchange?.method === "tools/call"), ENDING_CALLS.has(exchange?.call) ? undefined : request.signal);
    } catch (error) {
      const exchange = exchanges.getStore();
      if (exchange && error instanceof ApplicationError && error.code === "rate_limited" && typeof error.extra.retry_after_ms === "number" && Number.isFinite(error.extra.retry_after_ms) && error.extra.retry_after_ms > 0) {
        const retryAfterMs = error.extra.retry_after_ms;
        exchange.refusal = rateLimitedResponse("too many connections; retry after the indicated delay", retryAfterMs, exchange.id ?? null);
      }
      if (error instanceof ApplicationError && error.code === "rate_limited" && !exchange?.refusal) throw new ApplicationError("internal", "internal error");
      if (!closed && !request.signal.aborted && error instanceof ApplicationError && error.code === "unauthenticated") {
        const refusal = await oauth.authenticate(request, roleScopes(role));
        if (refusal instanceof Response) refuse(refusal);
        refuse(Response.json({ code: "unauthenticated", message: "invalid or missing token" }, { status: 401 }));
      }
      report(error, "hosted-admission");
      throw error;
    }
    const context: Context = { request, principal, sessionContext: routing, role, ...selected, finish() {
      if (!contexts.delete(context)) return;
      principals.delete(context.session);
      application.close(context.session);
    } };
    contexts.add(context);
    principals.set(context.session, principal);
    const exchange = exchanges.getStore();
    if (exchange) { exchange.principal = principal.authed.user_id; exchange.identity = context.session.identityName; exchange.session = context.session.sessionId; }
    try {
      if (closed || request.signal.aborted) throw closedError(request);
      if (!await oauth.isAuthorized(principal)) {
        const refusal = await oauth.authenticate(request, roleScopes(role));
        if (refusal instanceof Response) refuse(refusal);
        throw new Error("unauthenticated");
      }
      // Closed or cancelled while the check awaited: the context is finished below, never handed out.
      if (closed || request.signal.aborted) throw closedError(request);
      return context;
    } catch (error) { context.finish(); throw error; }
  }
  // A closing endpoint's error (a server cut, #1541), else the client's abort (#1535), logged as client_aborted. The close
  // decides when both hold: a shutdown aborts the request's signal as it closes the endpoint.
  const deadlineRefusal = () => new Response("MCP request passed the server's deadline; its write may have committed", { status: 503 });
  const closedError = (request: Request) => closed || !request.signal.aborted ? new RequestClosedError() : new RequestAbortedError();
  function binding(context: Context): Binding {
    return { user: context.principal.authed.user_id, email: context.principal.authed.user_email, grant: context.principal.grantId, role: context.role, identity: context.session.identityFull };
  }
  function matches(a: Binding, b: Binding) { return a.user === b.user && a.email === b.email && a.grant === b.grant && a.role === b.role; }
  // A native context has no session (docs/server-events.md §1): it reads sources by its principal, which `authorize`
  // judges, so its binding always stands. A subscriber's is judged from rows already read (a Checked, or a live's
  // `bound`): the pair must be the lease's row and the root it names, under one ownership (the readRoot check), so a
  // pair a commit split is refused. Whether the root holds a name is the stamp's (#807 P3 B1b), read with it: it stands
  // while the root's generation matches the stamp's.
  function bindingLive(context: Context, bound: Bound) {
    if (context.role === "native") return true;
    if (!("id" in context.sessionContext)) return false;
    const { row, root } = bound;
    if (!row || !root || root.session_id !== (row.root_session_id ?? row.session_id) || root.ownership_id !== row.ownership_id) return false;
    return context.stamp?.holding === true && root.ownership_id === context.stamp?.ownership && root.bind_gen === context.stamp.generation;
  }
  // The rows a live's binding reads: its own and its root's (from `row`, its own as its creator read it), fixed at
  // creation (#399). A commit names the one row it changed, so only the lives reading it are checked.
  function bindingRows(context: Context, row: HostedSession | undefined): Set<string> {
    if (!("id" in context.sessionContext)) return new Set();
    return new Set([context.sessionContext.id, ...(row?.root_session_id ? [row.root_session_id] : [])]);
  }
  // The stream timer re-reads a context's hosted rows only when they could have changed (#899): a commit notice
  // naming one (`changedAt`, every context, idle lives too), a null notice (`allAt`), a moved auth generation (which
  // another connection's commit also moves), a lease deadline passing, or `recheckMs` since its last full check.
  // `seq` numbers the notices; a stamp keeps the one current when its check began.
  let seq = 0, allAt = 0, prunedAt = now(), prunedThrough = 0;
  const changedAt = new Map<string, number>();
  type Stamp = { gen: string; seq: number; at: number; recheckAt: number; rows: string[]; row: HostedSession | undefined };
  const stamps = new WeakMap<Context, Stamp>();
  const recheckMs = opts.streamRecheckMs ?? 30_000;
  function stamp(context: Context, gen: string | undefined, at: number, start: number, checked: Checked) {
    if (gen === undefined) { stamps.delete(context); return; }
    const id = "id" in context.sessionContext ? context.sessionContext.id : undefined, { row, root } = checked;
    const deadlines = [row?.lease_deadline, root?.lease_deadline].filter((d): d is number => d !== null && d !== undefined);
    // A settle that wrote leaves no root: checked again next tick.
    const recheckAt = id === undefined ? Infinity : root ? Math.min(Infinity, ...deadlines) : at;
    const rows = id === undefined ? [] : [id, ...(row?.root_session_id ? [row.root_session_id] : [])];
    stamps.set(context, { gen, seq: start, at, recheckAt, rows, row });
  }
  function fresh(context: Context, gen: string | undefined, t: number): Stamp | undefined {
    const s = stamps.get(context);
    if (!s || gen === undefined || s.gen !== gen || allAt > s.seq || t >= s.recheckAt || t - s.at >= recheckMs) return undefined;
    for (const id of s.rows) if ((changedAt.get(id) ?? 0) > s.seq) return undefined;
    return s;
  }
  // A notice for a row since `since`, or one for every row (null), or one the prune may have dropped: a read begun
  // at `since` may be older than the commit.
  function moved(rows: Iterable<string>, since: number) {
    if (allAt > since || prunedThrough > since) return true;
    for (const id of rows) if ((changedAt.get(id) ?? 0) > since) return true;
    return false;
  }
  // Every commit to a hosted row notifies, so a read no notice for its rows followed is the committed state: the live
  // keeps it. One a notice raced is read again; a re-read a notice raced in turn is merged when it can be (`merged`).
  function adopt(live: Live, checked: Checked, merge = false) {
    if (live.stopped) return;
    if (!moved(live.rows, checked.seq)) { live.bound = { row: checked.row, root: checked.root }; return; }
    if (!merge || !merged(live, checked)) recheck(live);
  }
  // A re-read a notice raced, merged into the bound per row, so each half is its row's newest committed state (#1486):
  // a row no notice followed since the read began takes the read's half; one whose latest notice since carried its
  // row (`noted`) keeps the noted half. A notice for every row, a pruned one, or a latest one that carried no row
  // (its full pass notes later) leaves the bound as notices left it, for another re-read.
  function merged(live: Live, checked: Checked): boolean {
    if (allAt > checked.seq || prunedThrough > checked.seq) return false;
    const after = (id: string) => (changedAt.get(id) ?? 0) > checked.seq;
    for (const id of live.rows) if (after(id) && live.noted?.get(id) !== changedAt.get(id)) return false;
    const own = "id" in live.context.sessionContext ? live.context.sessionContext.id : undefined;
    const rootId = [...live.rows].find(r => r !== own) ?? own;
    if (own !== undefined && !after(own)) live.bound.row = checked.row;
    if (rootId !== undefined && !after(rootId)) live.bound.root = checked.root;
    return true;
  }
  // A re-read is merged (`merged`) and judged; one it couldn't merge queues another and is judged on the bound as
  // notices left it, a real pair since the live's creation (#1196). Tests hold a re-read before its read at
  // `mcp:live:recheck`.
  function recheck(live: Live) {
    const context = live.context;
    if (live.rechecking === context) return;
    live.rechecking = context;
    track(testPauseAsync("mcp:live:recheck").then(() => rowCheck(context)).then(checked => {
      if (live.rechecking === context) live.rechecking = undefined;
      if (live.stopped || live.context !== context) return;
      adopt(live, checked, true);
      judge(live);
    }, e => {
      if (live.rechecking === context) live.rechecking = undefined;
      if (live.stopped || live.context !== context) return;
      if (!(e instanceof ApplicationError)) hostedFailure("mcp.binding", e);
      live.stop();
    }));
  }
  // A bind (or unbind) on the session moved its root's generation under the same ownership, or wrote the row a
  // never-bound keyed session lacked: what the session reads changed, not its access. The pair must still be one
  // ownership's, so a split or ended binding is not mistaken for one.
  function rebound(context: Context, bound: Bound) {
    if (!("id" in context.sessionContext)) return false;
    const { row, root } = bound;
    if (!row || !root || root.session_id !== (row.root_session_id ?? row.session_id) || root.ownership_id !== row.ownership_id) return false;
    return !context.stamp || root.ownership_id === context.stamp.ownership && root.bind_gen !== context.stamp.generation;
  }
  // An events stream the judge stops owns its close (docs/server-events.md §6): a rebind ends it with the empty
  // result, as the reconnect reads under the new binding; anything else is revocation, `terminated`.
  function judge(live: Live) {
    if (live.stopped) return;
    try {
      if (idle(live) || bindingLive(live.context, live.bound)) return;
      if (live.events) {
        const again = rebound(live.context, live.bound);
        if (again) live.events.closeAs = "complete";
        // Before `active` the open's refusal answers: no stream was opened to close.
        if (live.events.opened) streamClosed(live.context, undefined, again ? "rebound" : "unbound");
      }
      live.stop();
    } catch (e) { hostedFailure("mcp.binding", e); live.stop(); }
  }
  // A row from a commit (null: gone) into a live's bound: its own, its root's, or both for a root.
  function note(live: Live, id: string, row: HostedSession | undefined) {
    const own = "id" in live.context.sessionContext ? live.context.sessionContext.id : undefined;
    const rootId = [...live.rows].find(r => r !== own) ?? own;
    if (id === own) live.bound.row = row;
    if (id === rootId) live.bound.root = row;
  }
  // A notice carrying its row (#807 P3 A7h2) updates the lives reading that row and judges them in the commit's
  // flush, as before; the lives with no row are judged on every notice. A notice without one (null, or a commit whose
  // facts read failed) leaves the lives to the full pass it requested: `watchRows` reads their rows on its Tx and
  // judges them before the queue's next body. Until then a live a revoke unbound may take a hint, whose own
  // authorize reads the rows and refuses.
  const unlistenHosted = hosted.listen((changed, row) => {
    seq++;
    if (changed === null) allAt = seq; else changedAt.set(changed, seq);
    // A snapshot: stop() unindexes as it goes.
    const affected = [...rowless];
    if (changed !== null && row !== undefined) for (const live of byRow.get(changed) ?? []) {
      note(live, changed, row ?? undefined); (live.noted ??= new Map()).set(changed, seq); affected.push(live);
    }
    for (const live of affected) judge(live);
  });
  const unwatchHosted = hosted.watchRows({
    ids: () => byRow.keys(),
    apply(rows) {
      const affected = new Set<Live>();
      for (const [id, row] of rows) for (const live of byRow.get(id) ?? []) { note(live, id, row); affected.add(live); }
      for (const live of affected) judge(live);
    },
  });
  // `checked`: authorize's result for this context, awaited by the caller with no await since (#853).
  // `legacy`: for a legacy protocol session, which watches boards alone.
  function watchable(context: Context, uri: string, checked: Checked, legacy: boolean): string | null {
    if (!bindingLive(context, checked)) throw new ApplicationError("unbound", "ownership changed; subscribe again with current session context");
    return capability(context, uri, checked, legacy);
  }
  // watchable's check of the resource itself, past the binding: a subscriber's lease (in memory, against
  // `checked.row`), a native session's source access (`checked.sources`, read with the row).
  function capability(context: Context, uri: string, checked: Checked, legacy: boolean): string | null {
    if (context.role === "subscriber") {
      const cap = context.request.headers.get("X-Grayboard-Lease");
      if (uri !== "grayboard://inbox" || !cap || !/^[A-Za-z0-9_-]{43}$/.test(cap) ||
          delivery.identityFull(context.principal, context.sessionContext, cap, checked) !== context.session.identityFull) {
        throw new ApplicationError("not_found", "resource not found");
      }
      return cap;
    }
    if (legacy) parseBoardResourceUri(uri);
    application.revalidateNow(context.session, true);
    if (checked.sources?.get(uri) !== true) throw new ApplicationError("not_found", "resource not found");
    return null;
  }
  // One authorize for the live's every uri: watchable and describe reuse its row (#853). The uris are read after
  // the awaits, as they stand then (#807 P3 A7d).
  // The rows are adopted only while the live keeps the context they were read for: an attach meanwhile replaced it
  // and adopted its own selection's (#1196).
  async function valid(live: Live): Promise<Checked> {
    const context = live.context;
    const checked = validChecked(live, await authorizeFor(context, () => live.uris.keys()), context);
    if (live.context === context) adopt(live, checked);
    return checked;
  }
  function validChecked(live: Live, checked: Checked, context = live.context): Checked {
    for (const [uri, cap] of live.uris) if (watchable(context, uri, checked, !!live.legacy) !== cap) throw new ApplicationError("not_found", "resource not found");
    return checked;
  }
  // valid for a live whose stamp is fresh (#899), from the auth cache (phase A): every check but the binding's row,
  // root and holds reads, which nothing could have changed; the lease is checked against the stamped row, unchanged
  // since. Undefined on an auth cache miss, which phase B checks in full. "sources": a native live, whose source
  // visibility no stamp covers (membership and hold writes move no generation and send no notice), so phase B reads it
  // alone (`checkSources`, #807 P3 B5a2), as the sync read here did each tick.
  function validStamped(live: Live, s: Stamp, peek: AuthPeek): true | "sources" | undefined {
    if (!authPeekCheck(live.context, peek)) return undefined;
    if (live.context.role === "native" && live.uris.size) return "sources";
    for (const [uri, cap] of live.uris) if (capability(live.context, uri, { row: s.row, seq: s.seq }, !!live.legacy) !== cap) throw new ApplicationError("not_found", "resource not found");
    return true;
  }
  function addWatch(live: Live, uri: string, checked: Checked) {
    // Every caller has just authorized live.context, with no read since (makeLive's callers, the legacy control).
    if (live.context.role === "native") live.watches.push(resources.watch(live.context.session, uri, {
      changed: () => live.hint(uri), closed: () => live.stop(),
    }, checked.sources?.get(uri) === true));
  }
  // A legacy GET with no watched resource carries nothing a binding governs, so it stays
  // open (idle) across bind changes until a resource subscription attaches it (#431).
  // It receives nothing, so peer_list doesn't show its session (`ApplicationSession.listed`).
  const idle = (live: Live) => !!live.legacy && live.uris.size === 0;
  // Re-selects an idle legacy GET's context from the subscribing POST: its headers carry the
  // current token and any lease, and a subscriber's lease routes the stream (`route`); the GET's signal keeps the
  // lifetime. An idle GET is re-authorized by a POST under the same binding; a GET watching
  // resources keeps its own credentials. Hosted admission isn't charged again: the POST paid it.
  // A refusal, or a GET closed meanwhile, is `unauthenticated`; anything else is a fault.
  async function attach(live: Live, via: Request) {
    const start = seq;
    const request = new Request(via.url, { method: "GET", headers: via.headers, signal: live.context.request.signal });
    const exchange: Exchange = { ...exchanges.getStore()!, request, refusal: undefined, context: undefined, failure: undefined, logged: false };
    let next: Context;
    try { next = await exchanges.run(exchange, () => select(request, false)); }
    catch (error) {
      if (error instanceof ApplicationError) throw error;
      if (exchange.refusal || closed || request.signal.aborted) throw new ApplicationError("unauthenticated", "unauthenticated");
      throw error;
    }
    if (live.stopped || !idle(live)) { next.finish(); return; }
    const previous = live.context;
    unindexRows(live);
    live.context = next; live.rows = bindingRows(next, next.verdict?.row);
    indexRows(live);
    // The selection's rows, read after `start`, replace the previous context's pair at once, as a new live's do (#1196).
    live.bound = { row: next.verdict?.row, root: next.verdict?.root }; live.noted = undefined;
    adopt(live, { ...live.bound, seq: start });
    if (live.stream) streamContexts.set(live.stream, next);
    previous.finish();
  }
  // `checked`: the authorize its caller judged the uris with.
  function makeLive(context: Context, checked: Checked, uris: Map<string, string | null>, handler?: McpHttpHandler, legacy?: Legacy): Live {
    // `bound` starts from the creator's read, never a placeholder: a moved one is re-read (`adopt`), and a notice
    // meanwhile notes into a real pair, half of which may be older than the read (#1196).
    const live: Live = { context, rows: bindingRows(context, checked.row), bound: { row: checked.row, root: checked.root }, uris, watches: [], handler, legacy, stopped: false,
      // A hint arrives from a commit's afterCommit, inside the queue's holder: nothing waits for its check, and a
      // live stopped, or a uri dropped, while the check awaited gets no notification (#807 P3 A7d).
      hint(uri) {
        if (live.stopped || !live.uris.has(uri)) return;
        // An events stream's hint runs its read, which authorizes itself (§5): push is poll driven by the hint.
        if (live.events) { live.events.kick(); return; }
        track(valid(live).then(() => {
          if (live.stopped || !live.uris.has(uri)) return;
          if (handler) handler.notify.resourceUpdated(uri);
          else if (legacy) track(legacy.server.server.notification({ method: "notifications/resources/updated", params: { uri } }).catch(e => { hostedFailure("mcp.hint", e); live.stop(); }));
        }).catch(e => { hostedFailure("mcp.hint", e); live.stop(); }));
      },
      stop() {
        if (live.stopped) return;
        live.stopped = true;
        lives.delete(live);
        unindex(live);
        const context = live.context;
        if (legacy && context.role === "native" && live.uris.size) {
          // A lost board must not poison every later GET on this protocol session: its registration goes. Access
          // rotation alone preserves registrations that remain visible. The read awaits (#807 P3 B5a2), by the read
          // rule the live was judged by (its principal's, `sourceFacts`); the next GET waits for it (`pruning`). A
          // failed read prunes nothing.
          const uris = [...live.uris.keys()];
          const prune = (async () => {
            const seen = await sourceFacts(context, uris);
            await testPauseAsync("mcp:legacy:pruned");
            for (const uri of uris) if (seen.get(uri) === false) legacy.subscriptions.delete(uri);
          })().catch(e => hostedFailure("mcp.stream", e));
          const pruning: Promise<void> = Promise.all([legacy.pruning, prune]).then(() => {});
          legacy.pruning = pruning;
          track(pruning.finally(() => { if (legacy.pruning === pruning) legacy.pruning = undefined; }));
        }
        if (legacy?.stream === live) legacy.stream = undefined;
        // The SDK closes the source first; application.close releases its observer set. An events stream writes its
        // last frame first, then drains (§6).
        if (live.events) live.events.end();
        else if (live.stream) track(live.stream.stop());
        if (handler) track(handler.close());
        if (legacy) { try { legacy.transport.closeStandaloneSSEStream(); } catch (e) { hostedFailure("mcp.stream", e); } }
        try { context.finish(); } catch (e) { hostedFailure("mcp.stream", e); }
      },
    };
    lives.add(live);
    indexInbox(live); indexRows(live);
    adopt(live, checked);
    try { for (const uri of uris.keys()) addWatch(live, uri, checked); }
    catch (error) { live.stop(); throw error; }
    return live;
  }
  function leaseHooks() {
    let capability: string | undefined;
    return {
      bind(cap: string) { capability = cap; },
      changed() {
        if (!capability) return;
        for (const live of [...(byInbox.get(capability) ?? [])]) live.hint("grayboard://inbox");
      },
      closed() {
        if (!capability) return;
        for (const live of [...(byInbox.get(capability) ?? [])]) live.stop();
        for (const legacy of [...legacyAll, ...legacyDormant]) if (legacy.subscriptions.get("grayboard://inbox") === capability) legacy.subscriptions.delete("grayboard://inbox");
      },
    };
  }
  // The Events view's requests (docs/server-events.md §4). The name is checked first: NotFound means only an unknown
  // name, which has the client re-list.
  const heartbeatBounds = opts.heartbeat ?? HEARTBEAT_BOUNDS;
  function eventsRequest(params: EventsParams): { source: Source; paging: PageOptions } {
    if (params.name !== EVENT_NAME) throw new EventsRefusal(EVENT_ERRORS.NotFound, "NotFound");
    return { source: parseSource(isPlainObject(params.arguments) ? params.arguments.uri : undefined), paging: pageOptions(params, application.eventDeps.now()) };
  }
  // A refusal in the extension's terms: an unreadable source, or a binding that no longer stands, is Forbidden, one
  // answer whether it is hidden or doesn't exist. `unauthenticated` is noted for the response point's bearer check.
  // Every refusal counts; a Forbidden one with its request's context and source is also audited
  // `hosted.events_refused {source, mode}` at most once per grant per ten seconds (eventRefusals, #1690 §7), so a
  // client polling or reopening another's inbox/<address> is on the record without writing a row per request.
  function eventsFailure(error: unknown, refused?: { context: Context; source: string; mode: "poll" | "stream" }): never {
    const forbidden = () => {
      if (!refused || !eventRefusals(refused.context.principal.grantId)) return;
      try { auditContext(refused.context, "hosted.events_refused", { source: refused.source, mode: refused.mode, reason: "Forbidden" }); }
      catch (e) { hostedFailure("mcp.events_refused", e); }
    };
    if (error instanceof EventsRefusal) {
      countEventRefusal(EVENT_REFUSAL_NAMES.get(error.code)!);
      if (error.code === EVENT_ERRORS.Forbidden) forbidden();
      throw new ProtocolError(error.code as ProtocolErrorCode, error.message, error.data);
    }
    if (error instanceof ApplicationError && (error.code === "unbound" || error.code === "not_found")) {
      countEventRefusal("Forbidden");
      forbidden();
      throw new ProtocolError(EVENT_ERRORS.Forbidden as ProtocolErrorCode, "Forbidden");
    }
    noteRefused(error);
    throw error;
  }
  async function pollEvents(params: EventsParams, ctx: ServerContext) {
    countEventRequest("poll");
    let refused: Parameters<typeof eventsFailure>[1];
    try {
      const context = current(ctx);
      const { source, paging } = eventsRequest(params);
      refused = { context, source: source.uri, mode: "poll" };
      await authorize(context, ctx.mcpReq.signal, false);
      const r = application.repo.read;
      const reader = await application.eventReader(r, context.session);
      const page = await readPage(application.eventDeps, r, reader, source, params.cursor, paging);
      countEventsSent("poll", page.events.length);
      return { resultType: "complete" as const, events: page.events.map(e => e.event), cursor: page.cursor, truncated: page.truncated, hasMore: page.hasMore, nextPollMs: opts.eventsPollMs ?? DEFAULT_NEXT_POLL_MS };
    } catch (error) { return eventsFailure(error, refused); }
  }
  // Streams being ended: each waits for its last frame to reach the client, bounded, then stops (§6).
  const draining = new Set<Promise<unknown>>();
  let ending = false;
  // events/stream (§4–6): the live is made, and its watch installed, before the first read, so no append between them
  // is missed. A refusal before `active` is a JSON-RPC error and no stream; after it, the stream owns its close.
  async function streamEvents(params: EventsParams, ctx: ServerContext) {
    countEventRequest("stream");
    let live: Live | undefined, opened = false, finished: Promise<StreamResult> | undefined;
    let refused: Parameters<typeof eventsFailure>[1];
    try {
      const context = current(ctx);
      const { source, paging } = eventsRequest(params);
      refused = { context, source: source.uri, mode: "stream" };
      const heartbeatMs = grantHeartbeat(params.heartbeatMs, heartbeatBounds);
      const checked = await authorize(context, ctx.mcpReq.signal, true, [source.uri]);
      const meta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id };
      const result: StreamResult = { resultType: "complete", _meta: meta };
      // Shutdown began while the open awaited: endEventStreams has passed, so the empty result now, and the client
      // reconnects with its cursor. From here to the live's registration nothing awaits.
      if (ending) return result;
      watchable(context, source.uri, checked, false);
      const created: Live = live = makeLive(context, checked, new Map([[source.uri, null]]));
      let position: unknown = params.cursor ?? null, sends = 0, dirty = false, running: Promise<void> | undefined;
      let heartbeat: ReturnType<typeof setTimeout> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
      let settle!: (value: StreamResult) => void;
      finished = new Promise<StreamResult>(resolve => { settle = resolve; });
      const send = async (method: string, body: Record<string, unknown>) => {
        await ctx.mcpReq.notify({ method, params: { ...body, _meta: meta } });
        sends++;
        arm();
      };
      const arm = () => {
        clearTimeout(heartbeat);
        if (created.stopped) return;
        heartbeat = setTimeout(() => {
          const before = sends;
          track(pump().then(() => {
            if (!created.stopped && sends === before) return send("notifications/events/heartbeat", { cursor: position });
          }).catch(failed));
        }, heartbeatMs);
        heartbeat.unref?.();
      };
      // A failure after `active`: the stream is closed and audited, ending with `terminated`.
      const failed = (error: unknown) => {
        if (!opened || created.stopped) return;
        unexpected(error); streamClosed(created.context, error); created.stop();
      };
      const read = async () => {
        do {
          dirty = false;
          for (let more = true; more;) {
            await valid(created);
            if (created.stopped) return;
            const page = await readPage(application.eventDeps, application.repo.read, application.eventReaderNow(created.context.session), source, position, paging);
            if (created.stopped) return;
            // The first page's `active` carries where it began (its events carry their own); a later page that finds
            // a gap sends a fresh one with `truncated` (the extension's Cursor Lifecycle). A truncated start's time is
            // the gap's cutoff, so a reconnect from it isn't told of the same gap again.
            // `opened` is set before the send: a stop while it awaits then ends the stream after `active`.
            if (!opened) { opened = true; await send("notifications/events/active", { cursor: page.start, truncated: page.truncated, heartbeatMs }); }
            else if (page.truncated) await send("notifications/events/active", { cursor: page.start, truncated: true, heartbeatMs });
            for (const e of page.events) await send("notifications/events/event", { ...e.event, cursor: e.cursor });
            countEventsSent("push", page.events.length);
            position = page.cursor;
            more = page.hasMore && !created.stopped;
          }
        } while (dirty && !created.stopped);
      };
      const drain = () => {
        const stream = created.stream;
        if (!stream) return;
        const drained = Promise.race([stream.done, new Promise(resolve => setTimeout(resolve, 1000).unref?.())]).then(() => stream.stop());
        draining.add(drained);
        track(drained.finally(() => draining.delete(drained)));
      };
      // Serialized: a hint while a read runs marks it dirty, and the read runs once more after.
      const pump = () => {
        if (running) { dirty = true; return running; }
        if (created.stopped) return Promise.resolve();
        const run = running = read().finally(() => { if (running === run) running = undefined; });
        return run;
      };
      const events: EventsLive = {
        get opened() { return opened; },
        // A hint's read: a failure before `active` is the open's to answer, so only one after it closes here.
        kick() { track(pump().catch(failed)); },
        end() {
          clearTimeout(heartbeat); clearTimeout(expiry);
          // Not yet open: the open's own throw answers.
          if (!opened) return;
          // The client's own abort: no frame can be sent.
          if (ctx.mcpReq.signal.aborted || created.context.request.signal.aborted) { settle(result); return; }
          // Token expiry and shutdown are not revocation: the empty result, and the client reconnects with its cursor.
          const graceful = events.closeAs === "complete" || ending || closed || created.context.principal.accessExpiry <= now();
          if (!graceful) countEventRefusal("Terminated");
          const last = graceful ? Promise.resolve() : send("notifications/events/terminated", { error: { code: EVENT_ERRORS.Forbidden, message: "Forbidden" } });
          const ended = last.catch(() => {}).then(() => { settle(result); drain(); });
          draining.add(ended);
          track(ended.finally(() => draining.delete(ended)));
        },
        attached() { if (created.stopped) drain(); },
      };
      created.events = events;
      const exchange = exchanges.getStore();
      if (exchange) exchange.live = created;
      await pump();
      // Stopped (a lost watch, a judge) before `active` was sent; a rebind's stop is the empty result, as after it.
      if (!opened) { if (events.closeAs === "complete") return result; throw new EventsRefusal(EVENT_ERRORS.Forbidden, "Forbidden"); }
      auditContext(created.context, "hosted.events_opened", { source: source.uri, client_id: created.context.principal.clientId, grant: created.context.principal.grantId });
      arm();
      if (created.stopped) return await finished;
      // Just before the token expires, the stream ends with the empty result: the client reconnects under a fresh one.
      expiry = setTimeout(() => {
        if (created.stopped) return;
        streamClosed(created.context, undefined, "access_expired");
        events.closeAs = "complete"; created.stop();
      }, Math.max(0, created.context.principal.accessExpiry - 1000 - now()));
      expiry.unref?.();
      return await finished;
    } catch (error) {
      if (opened && live) {
        // A read after `active` failed during the open: the stream owns its close.
        if (!live.stopped) { unexpected(error); streamClosed(live.context, error); live.stop(); }
        return await finished!;
      }
      live?.stop();
      return eventsFailure(error, refused);
    }
  }
  function makeServer(context: Context, legacy?: Legacy) {
    const { role, info } = context;
    const server = new HostedMcpServer({ name: DEFAULT_CHANNEL_SOURCE, version: pkg.version }, {
      supportedProtocolVersions: legacy ? MCP_PROTOCOL_VERSIONS.slice(1) : MCP_PROTOCOL_VERSIONS,
      capabilities: { tools: { listChanged: false }, experimental: { [ATTACHMENT_LIMITS_CAPABILITY]: { ...application.repo.attachmentLimits } } },
      cacheHints: { "resources/list": { ttlMs: 0, cacheScope: "private" }, "resources/read": { ttlMs: 0, cacheScope: "private" } },
      // Principal-only (#1690 §3): no connect names a session; bind, unbind, session_register and whoami {session}
      // return a session's own text.
      instructions: role === "subscriber" ? undefined : hostedConnectInstruction(info.candidates ?? []),
    });
    server.server.onerror = error => report(error);
    server.server.registerCapabilities({ resources: { subscribe: true } });
    registerHostedResources(server, {
      role, current, issuer: oauth.issuer, resource: oauth.resource, resources, delivery, hosted, leaseHooks,
      authorize() { return authorize(current()); }, refused: noteRefused,
    });
    // The Events extension (docs/server-events.md §4): 2026-07-28 and the native role only, so a legacy session or the
    // subscriber role gets the SDK's -32601.
    if (!legacy && role === "native") {
      server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
      server.server.setRequestHandler("events/list", { params: z.looseObject({}).optional() }, (_params, ctx) => {
        countEventRequest("list");
        current(ctx);
        return { resultType: "complete", events: [EVENT_TYPE] };
      });
      server.server.setRequestHandler("events/poll", { params: EVENTS_PARAMS }, (params, ctx) => pollEvents(params, ctx));
      server.server.setRequestHandler("events/stream", { params: EVENTS_PARAMS }, (params, ctx) => streamEvents(params, ctx));
    }
    if (legacy) {
      const control = async (uri: string, ctx: ServerContext, subscribe: boolean) => {
        const context = current(ctx);
        try {
          // A stopped stream's prune (stop) judged its boards before this request: it settles first, so it can't
          // delete a registration this request makes after a board came back.
          if (subscribe && legacy.pruning) await legacy.pruning;
          const checked = await authorize(context, ctx.mcpReq.signal, true, [uri]);
          if (subscribe) {
            if (!legacy.subscriptions.has(uri) && legacy.subscriptions.size >= caps.watches.perSession) { countRefusal("resource_watch"); throw new ApplicationError("bad_request", "resource watch capacity reached"); }
            const cap = watchable(context, uri, checked, true);
            const idleStream = legacy.stream && idle(legacy.stream) ? legacy.stream : undefined;
            if (idleStream) {
              // An expected refusal falls back to the incompatible path below: the GET ends and its
              // client recovers. A fault fails this registration rather than being masked as success.
              try { await attach(idleStream, context.request); }
              catch (error) {
                if (!(error instanceof ApplicationError) || error.code === "internal") throw error;
                const exchange = exchanges.getStore();
                if (exchange) logRefusal("legacy_attach", exchange, { code: error.code });
                streamClosed(idleStream.context, error);
                idleStream.stop();
              }
            }
            const stream = legacy.stream, streamContext = stream?.context;
            await testPauseAsync("mcp:legacy:control-stream");
            // The checks this registration is judged by, both in one last await (#807 P3 A7d, B5a2): this POST's
            // context again (an attach may have awaited since the first), and the stream's, whose answer decides
            // whether this uri joins it. Each is judged below with no await since.
            const expected = (error: unknown) => error instanceof ApplicationError && (error.code === "unauthenticated" || error.code === "not_found");
            const [final, streamChecked] = await Promise.all([
              authorize(context, ctx.mcpReq.signal, true, [uri]),
              streamContext ? authorize(streamContext, undefined, true, [uri]).catch(error => { if (expected(error)) return undefined; throw error; }) : undefined,
            ]);
            // A session retired or parked meanwhile takes no registration, and the capability is checked again, since
            // an inbox lease may have closed, or the board been lost, while the checks awaited.
            if (legacy.stopped || legacy.dormant) throw new ApplicationError("unauthenticated", "MCP session is closed");
            if (watchable(context, uri, final, true) !== cap) throw new ApplicationError("not_found", "resource not found");
            let compatible = false;
            if (stream && streamChecked && stream.context === streamContext) {
              try {
                compatible = watchable(streamContext, uri, streamChecked, true) === cap && (!stream.uris.has(uri) || stream.uris.get(uri) === cap);
              } catch (error) {
                if (!expected(error)) throw error;
              }
            }
            const attached = legacy.stream;
            if (attached !== stream) {
              // A GET attached, or replaced the stream, while the checks awaited (#1408): it built its uris from the
              // registrations before this one, so it lacks this uri, and wasn't judged for it here. It stops; the
              // client reconnects it with every registration, this one included (set below, before any await).
              if (attached && !attached.stopped && attached.uris.get(uri) !== cap) attached.stop();
            }
            // A stream stopped while the check awaited is left alone: nothing to join or stop.
            else if (!stream || stream.stopped) {}
            else if (compatible) {
              // Publish registration only after observer installation succeeds.
              if (!stream.uris.has(uri)) { addWatch(stream, uri, streamChecked!); stream.uris.set(uri, cap); indexInbox(stream); }
            } else {
              // The current POST owns registration; an incompatible GET must recover
              // with fresh credentials rather than inherit this request's snapshot.
              stream.stop();
            }
            legacy.subscriptions.set(uri, cap);
          } else {
            watchable(context, uri, checked, true);
            legacy.subscriptions.delete(uri);
            if (legacy.stream?.uris.has(uri)) {
              // Retire the stream and its watches; SDK recovery gets the remaining registrations.
              legacy.stream.stop();
            }
          }
          return {};
        } catch (error) {
          const expected = error instanceof ApplicationError && error.code !== "internal" || error instanceof CoreError;
          throw new ProtocolError(expected ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError, expected ? "resource not found" : "internal error");
        }
      };
      // One control at a time per protocol session: the one-session-context guard and the idle
      // GET's attach would otherwise interleave across the attach's await (#431).
      const serialized = (uri: string, ctx: ServerContext, subscribe: boolean) => {
        const run = legacy.controls.then(() => control(uri, ctx, subscribe));
        legacy.controls = run.catch(() => {});
        return run;
      };
      server.server.setRequestHandler("resources/subscribe", (req, ctx) => serialized(req.params.uri, ctx, true));
      server.server.setRequestHandler("resources/unsubscribe", (req, ctx) => serialized(req.params.uri, ctx, false));
    }
    if (role !== "subscriber") registerNativeTools(server, application, hosted, opts.teams, async ctx => { await authorize(current(ctx), ctx.mcpReq.signal, false); return current(ctx); }, (error, tool) => { const exchange = exchanges.getStore(); if (exchange) exchange.tool = tool; noteRefused(error); report(error, "hosted-tool"); }, code => { const exchange = exchanges.getStore(); if (exchange) logRefusal(code, exchange); }, opts.release ?? RELEASE);
    // The team gate first (#1698 §5): a session it excludes gets its refusal, never the read-only one.
    const gates: ToolGate[] = [];
    // A service's connection lists it with or without an actor: hosted-core's shared connection lists tools naming
    // none, and each call names its agent. A call runs only under one.
    const service = context.principal.authed.kind === "service", notTeam = (name: string) => name !== TEAM_TOOL.name;
    if (!service || context.principal.actor === null) gates.push({ listed: service ? () => true : notTeam, callable: notTeam, refuse: tool => teamRefused(context, tool) });
    if (!context.principal.writable) gates.push({ listed: name => READ_ONLY_TOOLS[role].has(name), refuse: tool => writeRefused(context, tool) });
    if (gates.length) server.gateTools(gates);
    if (context.principal.writable) server.listSession();
    return server;
  }
  const modernFactory = async () => {
    try {
    const exchange = exchanges.getStore()!;
    if (exchange.context) {
      if (closed || exchange.request.signal.aborted) { exchange.closedAtFactory = closed; exchange.cutAtFactory = true; throw closedError(exchange.request); }
      const principal = await oauth.authenticate(exchange.request, roleScopes(exchange.context.role));
      if (closed || exchange.request.signal.aborted) { exchange.closedAtFactory = closed; exchange.cutAtFactory = true; throw closedError(exchange.request); }
      if (principal instanceof Response) refuse(principal);
    }
    const context = exchange.context ??= await select(exchange.request);
    return makeServer(context);
    } catch (error) {
      const exchange = exchanges.getStore();
      if (error instanceof ApplicationError && exchange) exchange.failure = error;
      report(error, "hosted-factory");
      throw new Error("internal error");
    }
  };
  const modern = createMcpHandler(modernFactory, { legacy: "reject", keepAliveMs: 5000, onerror: error => report(error) });
  function retire(legacy: Legacy, failed = false) {
    if (legacy.stopped) return;
    let reported = false;
    const report = () => { if (!reported) { reported = true; hostedFailure("mcp.legacy"); } };
    if (failed) report();
    legacy.stopped = true;
    legacy.release();
    legacy.dormant?.release();
    legacyAll.delete(legacy);
    legacyDormant.delete(legacy);
    for (const [id, value] of legacySessions) if (value === legacy) legacySessions.delete(id);
    if (legacy.stream?.stream) streamContexts.delete(legacy.stream.stream);
    try { legacy.stream?.stop(); } catch { report(); }
    legacy.subscriptions.clear();
    track(Promise.resolve().then(() => legacy.server.close()).catch(report));
    track(Promise.resolve().then(() => legacy.transport.close()).catch(report));
  }
  // A hosted stream the 1 s timer stops is audited once with why (#472): the
  // access token's expiry (the hourly rollover), else the refusal's code. A
  // stream whose client already closed it isn't the server's stop: it goes unaudited.
  const auditedStreams = new WeakSet<Context>();
  // `reason` names a close the server chose (an events stream's expiry or shutdown). With no session id the row names
  // the principal and grant, so a stateless client is on the record too (docs/server-events.md §6).
  // An events read's refusal is audited as the recheck audits the same lost source: `not_found`.
  function streamClosed(context: Context, error: unknown, reason?: string) {
    if (context.request.signal.aborted || auditedStreams.has(context)) return;
    auditedStreams.add(context);
    try {
      const why = reason ?? (context.principal.accessExpiry <= now() ? "access_expired" : error instanceof ApplicationError ? error.code : error instanceof EventsRefusal ? "not_found" : "failed");
      auditContext(context, "hosted.stream_closed", { reason: why, role: context.role, ...(context.stamp ? { ownership: context.stamp.ownership } : {}) });
    } catch (e) { hostedFailure("mcp.stream", e); }
  }
  // A write tool under a grant that isn't writable (#1683 B): refused `read_only`, counted, and audited at most once per
  // grant per ten seconds (writeRefusals), so a client looping on a cached write tool can't write unbounded rows.
  function writeRefused(context: Context, tool: string): CallToolResult {
    countHostedRefusal("read_only");
    if (writeRefusals(context.principal.grantId)) {
      try { auditContext(context, "hosted.write_refused", { tool, reason: "read_only" }); }
      catch (e) { hostedFailure("mcp.write_refused", e); }
    }
    return { ...text(`error: ${tool} needs a write-capable grant, and this client's grant is read-only; it can call ${[...READ_ONLY_TOOLS[context.role]].join(", ")}`), structuredContent: { code: "read_only" }, isError: true };
  }
  // The team tool from a call not under a service's actor (#1698 §5): refused `not_service_actor`, counted, and
  // audited at most once per grant per window, as writeRefused is.
  function teamRefused(context: Context, tool: string): CallToolResult {
    countHostedRefusal("not_service_actor");
    if (toolRefusals(context.principal.grantId)) {
      try { auditContext(context, "hosted.tool_refused", { tool, reason: "not_service_actor" }); }
      catch (e) { hostedFailure("mcp.tool_refused", e); }
    }
    const why = context.principal.authed.kind === "service" ? `${tool} acts as one of your service's agents, and this call names none (X-Grayboard-Actor)` : `${tool} is for a service's agents; people use \`grayboard team\``;
    return { ...text(`error: ${why}`), structuredContent: { code: "not_service_actor" }, isError: true };
  }
  function auditContext(context: Context, action: "hosted.stream_closed" | "hosted.events_opened" | "hosted.events_refused" | "hosted.write_refused" | "hosted.tool_refused", detail: Record<string, unknown>) {
    if ("id" in context.sessionContext) hosted.auditAs(application.repo.read, context.sessionContext.id, action, detail, context.principal);
    else writeAudit(application.repo, application.repo.read, action, context.principal.authed.user_email, null, { ...detail, grant: context.principal.grantId, client_id: context.principal.clientId, ...actorDetail(context.principal) });
  }
  // Legacy lifecycle transitions are audited with a per-session random ref, never the sid (#476).
  function legacyAudit(legacy: Legacy, action: "hosted.legacy_dormant" | "hosted.legacy_rehydrated" | "hosted.legacy_dropped", detail: Record<string, unknown>) {
    try {
      writeAudit(application.repo, application.repo.read, action, legacy.principal.authed.user_email, null, { ...detail, ref: legacy.ref, grant: legacy.principal.grantId, client_id: legacy.principal.clientId });
    } catch (e) { hostedFailure("mcp.legacy", e); }
  }
  function sleep(legacy: Legacy) {
    const hold = reserve("dormant", legacy.principal);
    if (!hold) {
      if (legacy.stream) streamClosed(legacy.stream.context, new ApplicationError("unauthenticated", "unauthenticated"));
      drop(legacy, "capacity");
      return;
    }
    legacy.release();
    legacyAll.delete(legacy);
    legacy.dormant = { since: now(), release: hold };
    legacyDormant.add(legacy);
    const stream = legacy.stream;
    if (stream) {
      if (stream.stream) streamContexts.delete(stream.stream);
      streamClosed(stream.context, new ApplicationError("unauthenticated", "unauthenticated"));
      stream.stop();
    }
    legacyAudit(legacy, "hosted.legacy_dormant", { subscriptions: legacy.subscriptions.size });
  }
  function drop(legacy: Legacy, reason: string, failed = false, detail: Record<string, unknown> = {}) {
    if (legacy.stopped) return;
    legacyAudit(legacy, "hosted.legacy_dropped", { reason, dormant_ms: legacy.dormant ? now() - legacy.dormant.since : 0, ...detail });
    retire(legacy, failed);
  }
  // Contexts and legacy sessions queued for or in a phase-B check: a tick skips them, so a slow check never overlaps
  // the next tick's on the same one (#807 P3 A7d). A tick marks each as it queues it, since phase B starts only a
  // bounded number at once; the check's finally unmarks it. `checking` keeps each check's notice number (the queuing
  // tick's, then the check's own at its start), which the prune below keeps notices for until the check stamps.
  const checking = new Map<Context, number>(), sweeping = new Set<Legacy>();
  const PHASE_B_PARALLEL = 16;
  // A worker never dies on a throw, so every queued item reaches the check whose finally unmarks it.
  async function bounded<T>(items: T[], fn: (item: T) => Promise<void>) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PHASE_B_PARALLEL, items.length) }, async () => {
      while (next < items.length) { try { await fn(items[next++]!); } catch (e) { hostedFailure("mcp.stream", e); } }
    }));
  }
  // An access expiry or revoke, a lost binding and a source that turned unreadable are expected closes, audited by
  // streamClosed; only other failures are logged (#494 item 10).
  const EXPECTED_CLOSES = new Set(["unauthenticated", "unbound", "not_found"]);
  const unexpected = (e: unknown) => { if (!(e instanceof EventsRefusal || e instanceof ApplicationError && EXPECTED_CLOSES.has(e.code))) hostedFailure("mcp.stream", e); };
  // A full check under one generation read, which its stamp keeps: a commit after the read moves the generation and
  // stales the stamp. The notice number is read before it, so a notice during the check stales it too.
  async function fullCheck(context: Context, rest: (checked: Checked) => Checked, uris: () => Iterable<string> = () => []): Promise<{ gen: string | undefined; start: number; checked: Checked }> {
    const start = seq;
    checking.set(context, start);
    try {
      // authRead reads the generation and pins it for the body, where authGeneration returns the pin. A failed read
      // there rejects authRead, and the caller closes the stream with reason `failed`: the check fails closed, as
      // its own token read would. An undefined generation (no pin) stamps nothing; the next tick checks in full.
      return await application.repo.authRead(async () => {
        const gen = application.repo.authGeneration();
        await testPauseAsync("mcp:stream:check");
        return { gen, start, checked: rest(await authorizeFor(context, uris)) };
      });
    } finally { checking.delete(context); }
  }
  // `context`: the live's as the tick queued it; an attach that re-selected it since leaves the answer unused.
  async function checkLive(live: Live, context: Context, t: number) {
    try {
      const { gen, start, checked } = await fullCheck(context, checked => validChecked(live, checked, context), () => live.uris.keys());
      // Stopped, or re-selected by an attach, while the check awaited: its answer is about a context the live no
      // longer has.
      if (closed || live.stopped || live.context !== context) return;
      stamp(context, gen, t, start, checked);
      adopt(live, checked);
    } catch (e) {
      if (closed || live.stopped || live.context !== context) return;
      stamps.delete(context); unexpected(e); streamClosed(context, e); live.stop();
    }
  }
  // Phase B's source check for a native live phase A passed (`validStamped`'s "sources"): its uris' visibility read
  // now, judged with no await since, as `capability` judges a full check's (#807 P3 B5a2). Each uri whose source was
  // read is judged; one a control added while the read awaited waits for the next tick. A lost source stops the live.
  async function checkSources(live: Live, context: Context) {
    checking.set(context, seq);
    try {
      const sources = await sourceFacts(context, live.uris.keys());
      await testPauseAsync("mcp:board:checked");
      if (closed || live.stopped || live.context !== context) return;
      for (const [uri, cap] of live.uris) {
        if (!sources.has(uri)) continue;
        if (capability(context, uri, { row: live.bound.row, seq, sources }, !!live.legacy) !== cap) throw new ApplicationError("not_found", "resource not found");
      }
    } catch (e) {
      if (closed || live.stopped || live.context !== context) return;
      stamps.delete(context); unexpected(e); streamClosed(context, e); live.stop();
    } finally { checking.delete(context); }
  }
  async function checkStream(stream: OwnedStream, context: Context, t: number) {
    const current = () => !closed && streamContexts.get(stream) === context;
    try {
      const { gen, start, checked } = await fullCheck(context, checked => checked);
      if (current()) stamp(context, gen, t, start, checked);
    } catch (e) {
      // A stream that ended while the check awaited still gets its close row: a stop that audits nothing (a resource
      // watch's close) leaves it to this check, and streamClosed skips a client's own close and a second row. One an
      // attach moved to another context is that context's to check.
      if (closed) return;
      const held = streamContexts.get(stream);
      if (held !== undefined && held !== context) return;
      stamps.delete(context); unexpected(e); streamClosed(context, e);
      if (held === context) track(stream.stop());
    }
  }
  // A legacy session's grant and token, checked after its awaits against the session as it then stands: one a POST
  // re-authorized meanwhile (a new principal) or that moved between active and dormant waits for the next tick.
  async function sweepLegacy(legacy: Legacy) {
    sweeping.add(legacy);
    const principal = legacy.principal, dormant = !!legacy.dormant;
    const same = () => !closed && !legacy.stopped && legacy.principal === principal && !!legacy.dormant === dormant;
    try {
      if (dormant) {
        const active = await oauth.isGrantActive(principal.grantId);
        if (!same()) return;
        if (!active) drop(legacy, "grant_ended");
        // An in-flight POST keeps its transport; idleness counts from dormancy or the last request, whichever is later.
        else if (legacy.posts === 0 && now() - Math.max(legacy.dormant!.since, legacy.lastUsed) >= 60_000) drop(legacy, "idle");
        return;
      }
      const authorized = await oauth.isAuthorized(principal);
      const sleeps = !authorized && principal.accessExpiry <= now() && await oauth.isGrantActive(principal.grantId);
      await testPauseAsync("mcp:legacy:sweep");
      if (!same()) return;
      // Its GET's close row is written here, as sleep writes it, so a revoke audits the stream whichever of this
      // sweep and the GET's own check settles first (streamClosed writes one row per context).
      if (!authorized) {
        if (sleeps) sleep(legacy);
        else { if (legacy.stream) streamClosed(legacy.stream.context, new ApplicationError("unauthenticated", "unauthenticated")); retire(legacy); }
      }
      else if (!legacy.stream && legacy.posts === 0 && now() - legacy.lastUsed >= 60_000) retire(legacy);
    } catch {
      if (!same()) return;
      if (dormant) drop(legacy, "failed", true); else retire(legacy, true);
    } finally { sweeping.delete(legacy); }
  }
  const timer = setInterval(() => {
    // A live's stream is in streamContexts too (wrap adds both): valid() just authorized its context (#853).
    // Phase A, synchronous, from the auth cache (#899, #807 P3 A7d): a fresh stamp's checks, which read no hosted row
    // and write nothing. A stale stamp or an auth cache miss waits for phase B's full check, whose settle may commit.
    const owned = new Set<Context>(), full: [Live, Context][] = [], sourcesDue: [Live, Context][] = [], fullStreams: [OwnedStream, Context][] = [];
    const t = now();
    let peek: AuthPeek | undefined;
    // A failed generation read leaves every context to phase B, whose own checks close the ones that fail.
    try { peek = application.repo.authPeek(); } catch { peek = undefined; }
    for (const live of [...lives]) {
      if (live.stopped) continue;
      owned.add(live.context);
      if (checking.has(live.context)) continue;
      const s = peek && fresh(live.context, peek.generation, t);
      try {
        const v = s && validStamped(live, s, peek!);
        if (v === true) continue;
        if (v === "sources") { sourcesDue.push([live, live.context]); checking.set(live.context, seq); continue; }
      }
      catch (e) { unexpected(e); streamClosed(live.context, e); live.stop(); continue; }
      full.push([live, live.context]); checking.set(live.context, seq);
    }
    for (const [stream, context] of streamContexts) {
      if (owned.has(context) || checking.has(context)) continue;
      try { if (peek && fresh(context, peek.generation, t) && authPeekCheck(context, peek)) continue; }
      catch (e) { unexpected(e); streamClosed(context, e); track(stream.stop()); continue; }
      fullStreams.push([stream, context]); checking.set(context, seq);
    }
    const legacies = [...legacyDormant, ...legacyAll].filter(legacy => !sweeping.has(legacy));
    for (const legacy of legacies) sweeping.add(legacy);
    // Phase B: the full checks and the legacy sweep, async; nothing waits for them but close, and a test that
    // drives the timer by hand, to which it's returned.
    const phaseB = Promise.all([
      bounded(full, ([live, context]) => checkLive(live, context, t)),
      bounded(sourcesDue, ([live, context]) => checkSources(live, context)),
      bounded(fullStreams, ([stream, context]) => checkStream(stream, context, t)),
      bounded(legacies, sweepLegacy),
    ]).then(() => {}, e => hostedFailure("mcp.stream", e));
    track(phaseB);
    // A notice older than every stamp can't make one stale.
    if (t - prunedAt >= recheckMs) {
      prunedAt = t;
      let oldest = seq;
      for (const live of lives) oldest = Math.min(oldest, stamps.get(live.context)?.seq ?? oldest);
      for (const context of streamContexts.values()) oldest = Math.min(oldest, stamps.get(context)?.seq ?? oldest);
      for (const start of checking.values()) oldest = Math.min(oldest, start);
      for (const [id, n] of changedAt) if (n <= oldest) changedAt.delete(id);
      prunedThrough = oldest;
    }
    return phaseB;
  }, 1000);
  timer.unref();
  function wrap(response: Response, context: Context | undefined, live?: Live, done?: () => void) {
    response.headers.set("Cache-Control", "private, no-store");
    if (!response.body || !response.headers.get("Content-Type")?.includes("text/event-stream") || !context) {
      live?.stop(); context?.finish(); done?.(); return response;
    }
    // A legacy GET's headers would otherwise wait for its first hint or the 5 s keepalive, and
    // omp abandons a GET whose headers take over 1 s (#431). No event store backs this transport,
    // so the first bytes are the SDK's keepalive comment, not an id-bearing priming event that
    // would invite a Last-Event-ID resumption it can't serve.
    const wrapped = forwardMcpStream(response, context.request.signal, () => {
      forwarding.delete(wrapped.stream);
      streamContexts.delete(wrapped.stream);
      live?.stop(); context.finish(); done?.();
    }, live?.legacy ? new TextEncoder().encode(LEGACY_GET_PRIME) : undefined);
    forwarding.add(wrapped.stream);
    streamContexts.set(wrapped.stream, context);
    if (live) {
      live.stream = wrapped.stream;
      if (live.events) live.events.attached(wrapped.stream);
      else if (live.stopped) track(wrapped.stream.stop());
    }
    return wrapped.response;
  }
  return {
    sessions: hosted,
    delivery,
    get activeContexts() { return contexts.size; },
    // O(1) reads for the metrics scrape (#805): admissions held per capacity kind, exchanges in flight.
    get capacityUsed(): Readonly<Record<CapacityKind, number>> { return { ...used }; },
    get pendingExchanges() { return pendingRequests.size; },
    get activeLeases() { return delivery.activeLeaseCount; },
    get activeResourceContexts() { return principals.size; },
    get activeStreams() { return forwarding.size; },
    get activeWatches() { return resources.activeWatchCount; },
    get activeBusListeners() { return busListeners; },
    get activeListens() { return [...lives].filter(l => !l.legacy).length; },
    get activeGetStreams() { return [...lives].filter(l => !!l.legacy).length; },
    get activeInboxListeners() { return [...lives].filter(l => l.uris.has("grayboard://inbox")).length; },
    get activeLegacySessions() { return legacyAll.size; },
    get dormantLegacySessions() { return legacyDormant.size; },
    get activePosts() { return posts; },
    async fetch(original: Request, address = "unknown"): Promise<Response> {
      const arrived = performance.now();
      const boundary: Exchange = { request: original, address, protocol: MCP_PROTOCOL_VERSIONS.includes(original.headers.get("Mcp-Protocol-Version") ?? "") ? original.headers.get("Mcp-Protocol-Version")! : "unspecified" };
      if (closed) return new Response("MCP endpoint is closed", { status: 503 });
      if (!permitsOrigin(original.headers.get("Origin"), trustedOrigin)) { logRefusal("origin", boundary); return Response.json({ code: "forbidden", message: "invalid origin" }, { status: 403 }); }
      let role: HostedRole;
      try { role = hostedRole(original); } catch { return Response.json({ code: "bad_request", message: "unknown X-Grayboard-Client role" }, { status: 400 }); }
      const post = original.method === "POST";
      let principal: OAuthPrincipal;
      let postReservation: (() => void) | undefined;
      try {
        const authenticated = await oauth.authenticate(original, roleScopes(role));
        // Closed while the check awaited (#807 P3 A7c): the same answer as closed before it.
        if (closed) return new Response("MCP endpoint is closed", { status: 503 });
        if (authenticated instanceof Response) return authenticated;
        principal = authenticated;
        boundary.principal = principal.authed.user_id;
        // The client release floor (#1735), before any capacity is held: a refused client holds none. Its refusal row
        // names the client and actor, as every later row of this request does.
        setRequestClient(principal.clientId, principal.actor?.id ?? null);
        const outdated = opts.gate?.check(original, { kind: "grant", id: principal.grantId, userId: principal.authed.user_id, clientId: principal.clientId, email: principal.authed.user_email }, "mcp");
        if (outdated) return outdated;
        postReservation = post ? reserve("post", principal) : undefined;
      } catch (error) { report(error, "hosted-fetch", boundary); return Response.json({ code: "internal", message: "internal error" }, { status: 500 }); }
      if (post && !postReservation) return capacityRefused("MCP request capacity reached"); // counted in reserve()
      let released = false, legacyPost: Legacy | undefined;
      const releasePost = () => {
        if (post && !released) { released = true; posts--; postReservation!(); }
        if (legacyPost) { legacyPost.posts--; legacyPost.lastUsed = now(); legacyPost = undefined; }
      };
      if (post) posts++;
      if (pendingRequests.size >= exchangeCap) { releasePost(); countRefusal("mcp_exchange"); return capacityRefused("MCP exchange capacity reached"); }
      let finishRequest!: () => void;
      const pendingRequest = new Promise<void>(resolve => { finishRequest = resolve; });
      pendingRequests.add(pendingRequest);
      // The handler's deadline (#1591): armed once the body is read and disarmed once the response starts, so it bounds
      // only the silent wait the listener's idle timeout would otherwise cut; an upload or a stream is never silent.
      const deadline = new AbortController();
      const signal = AbortSignal.any([original.signal, deadline.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The idle timer runs from the request's last bytes; for a body already in by the time it is read, that is its
        // arrival, so the wait before the read (authentication, admission) counts against the deadline too.
        const reading = performance.now();
        const body = post ? await readBody(original, signal) : { request: new Request(original.url, { method: original.method, headers: original.headers, signal }), parsedBody: undefined };
        if (body instanceof Response) { releasePost(); return body; }
        timer = setTimeout(() => deadline.abort(new RequestDeadlineError()), Math.max(0, deadlineMs - (reading - arrived)));
        const req = body.request;
        const parsed = body.parsedBody as { id?: string | number | null; method?: unknown; params?: { _meta?: unknown; name?: unknown; arguments?: unknown } } | undefined;
        // A tool call's `session` handle (#1690 §2), taken out of its arguments here, before any SDK handler, write
        // dedup fingerprint, audit or argument log can see it; `select` validates it.
        const handle = parsed?.method === "tools/call" ? takeSession(parsed.params?.arguments) : undefined;
        return await exchanges.run({ ...boundary, request: req, meta: parsed?.params?._meta, handle, id: parsed?.id, method: parsed?.method, call: parsed?.method === "tools/call" ? parsed.params?.name : undefined }, async () => {
          const exchange = exchanges.getStore()!;
          let live: Live | undefined;
          let ownHandler: McpHttpHandler | undefined;
          let newLegacy: Legacy | undefined;
          let releaseListen: (() => void) | undefined;
          try {
            let response: Response;
            const modernMethod = req.method !== "POST" && (!req.headers.has("Mcp-Session-Id") || req.headers.get("Mcp-Protocol-Version") === "2026-07-28");
            // The SDK predicate clones unparsed POSTs. Invalid JSON has no envelope;
            // send its bounded rewind directly to the native SDK parser instead.
            const legacyRequest = !modernMethod && (req.method === "POST" && body.parsedBody === undefined || !(req.method === "POST" && claimsModern(body.parsedBody)) && await isLegacyRequest(req, body.parsedBody));
            if (!legacyRequest) {
              // Only a body naming the method can parse, so the schema's zod parse runs on listens alone (#940).
              const listen = isPlainObject(body.parsedBody) && body.parsedBody.method === "subscriptions/listen" ? SubscriptionsListenRequestSchema.safeParse(body.parsedBody) : undefined;
              const eventsMethod = parsed?.method === "events/poll" || parsed?.method === "events/stream" ? parsed.method : undefined;
              // The extension's routing header (SEP-2243), which the SDK checks only for its own methods: missing is a
              // mismatch too.
              if (eventsMethod) {
                const header = req.headers.get("Mcp-Name");
                const name = header === null ? undefined : decodeNameHeader(header);
                if (name === undefined || !isPlainObject(parsed?.params) || name !== parsed.params.name) {
                  countEventRefusal("HeaderMismatch"); releasePost();
                  return Response.json({ jsonrpc: "2.0", id: parsed?.id ?? null, error: { code: EVENT_ERRORS.HeaderMismatch, message: "HeaderMismatch" } }, { status: 400 });
                }
              }
              if (eventsMethod === "events/stream") {
                if (ending) { releasePost(); return new Response("MCP endpoint is closing", { status: 503 }); }
                // A stream takes a listen slot, not a POST slot: the extension exempts it from the request cap (§6).
                releaseListen = reserve("listen", principal);
                if (!releaseListen) {
                  countEventRefusal("ResourceExhausted"); releasePost(); // mcp_listen counted in reserve()
                  return Response.json({ jsonrpc: "2.0", id: parsed?.id ?? null, error: { code: EVENT_ERRORS.ResourceExhausted, message: "ResourceExhausted", data: { limit: "streams" } } }, { status: 429 });
                }
                releasePost();
                exchange.context = await select(req);
                response = await modern.fetch(req, { parsedBody: body.parsedBody });
                live ??= exchange.live;
              } else if (listen?.success) {
                releaseListen = reserve("listen", principal);
                if (!releaseListen) { releasePost(); return new Response("MCP listen capacity reached", { status: 429 }); } // counted in reserve()
                // A listen holds the listen cap, not a POST slot (§6).
                releasePost();
                const context = exchange.context = await select(req);
                const uris = listen.data.params.notifications.resourceSubscriptions ?? [];
                if (uris.length > caps.watches.perSession) { countRefusal("resource_watch"); throw new ApplicationError("bad_request", "resource watch capacity reached"); }
                const checked = await authorize(context, undefined, true, uris);
                const authorized = new Map(uris.map(uri => [uri, watchable(context, uri, checked, false)]));
                ownHandler = createMcpHandler(modernFactory, { legacy: "reject", keepAliveMs: 5000, bus: isolatedBus(), onerror: error => report(error) });
                live = makeLive(context, checked, authorized, ownHandler);
                response = await ownHandler.fetch(req, { parsedBody: body.parsedBody });
              } else {
                exchange.context = await select(req);
                response = await modern.fetch(req, { parsedBody: body.parsedBody });
              }
            } else {
              const sid = req.headers.get("Mcp-Session-Id");
              let legacy = sid ? legacySessions.get(sid) : undefined;
              if (sid && !legacy) { releasePost(); return new Response("unknown MCP session", { status: 404 }); }
              // Only a session's creating POST builds a server (makeServer): the rest skip the bound text's facts.
              const context = exchange.context = await select(req);
              // The timer may have dropped this sid while identity selection awaited.
              if (legacy?.stopped) { context.finish(); releasePost(); return new Response("unknown MCP session", { status: 404 }); }
              if (legacy?.dormant) {
                // A dormant sid is never resurrected for another binding: 404 tells its client to re-initialize (#476).
                // Only its own user under a new grant drops it; a stranger's guess leaves it to the idle reclaim.
                if (!matches(legacy.binding, binding(context))) {
                  const own = legacy.binding.user === principal.authed.user_id && legacy.binding.email === principal.authed.user_email;
                  if (own && legacy.binding.grant !== principal.grantId) drop(legacy, "grant_changed", false, { new_grant: principal.grantId });
                  context.finish(); releasePost(); return new Response("unknown MCP session", { status: 404 });
                }
                // Teardown needs no admission.
                if (req.method === "DELETE") { drop(legacy, "deleted"); context.finish(); releasePost(); return new Response(null, { status: 200 }); }
                const release = reserve("legacy", principal, { ref: legacy.ref });
                if (!release) { context.finish(); releasePost(); return new Response("MCP session capacity reached", { status: 429 }); } // counted in reserve()
                const since = legacy.dormant.since;
                legacy.dormant.release();
                legacy.dormant = undefined;
                legacyDormant.delete(legacy);
                legacy.release = release;
                legacy.principal = principal;
                legacyAll.add(legacy);
                legacyAudit(legacy, "hosted.legacy_rehydrated", { dormant_ms: now() - since });
              }
              if (legacy && !matches(legacy.binding, binding(context))) { context.finish(); releasePost(); return new Response("MCP session binding mismatch", { status: 403 }); }
              if (!legacy) {
                if (req.method !== "POST") { context.finish(); releasePost(); return new Response("missing MCP session", { status: 400 }); }
                const release = reserve("legacy", principal);
                if (!release) { context.finish(); releasePost(); return new Response("MCP session capacity reached", { status: 429 }); } // counted in reserve()
                legacy = { ref: crypto.randomUUID(), binding: binding(context), principal, release, subscriptions: new Map(), posts: 0, lastUsed: now(), stopped: false, controls: Promise.resolve() } as Legacy;
                const created = legacy;
                newLegacy = legacy;
                legacy.transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), keepAliveMs: 5000,
                  onsessioninitialized(id) { legacySessions.set(id, created); }, onsessionclosed() { retire(created); } });
                legacy.server = makeServer(context, legacy);
                legacyAll.add(legacy);
                await legacy.server.connect(legacy.transport);
                if (closed || req.signal.aborted) throw new ApplicationError("unauthenticated", "request cancelled");
              }
              exchange.legacy = legacy;
              legacy.principal = principal;
              legacy.lastUsed = now();
              if (req.method === "GET") {
                if (legacy.stream) { context.finish(); releasePost(); return new Response("MCP GET already active", { status: 409 }); }
                // A stopped stream's prune of its lost boards first, so a lost board's registration doesn't refuse
                // this GET (#807 P3 B5a2).
                await legacy.pruning;
                const registered = legacy;
                const checked = await authorizeFor(context, () => registered.subscriptions.keys());
                await testPauseAsync("mcp:legacy:get-checked");
                // Another GET took the stream, or the timer retired or parked the session, while the check awaited (#807 P3 A7d).
                if (legacy.stopped || legacy.dormant) { context.finish(); releasePost(); return new Response("unknown MCP session", { status: 404 }); }
                if (legacy.stream) { context.finish(); releasePost(); return new Response("MCP GET already active", { status: 409 }); }
                const uris = new Map<string, string | null>();
                for (const [uri, cap] of legacy.subscriptions) {
                  if (watchable(context, uri, checked, true) !== cap) throw new ApplicationError("not_found", "resource not found");
                  uris.set(uri, cap);
                }
                live = makeLive(context, checked, uris, undefined, legacy);
                if (idle(live)) context.session.listed = false;
                legacy.stream = live;
              }
              if (post) { legacyPost = legacy; legacy.posts++; }
              response = await legacy.transport.handleRequest(req, { parsedBody: body.parsedBody });
              if (!sid && !legacy.transport.sessionId) retire(legacy);
            }
            const refusal = exchange.refusal ?? (exchange.lost && exchange.context ? await lostRefusal(req, exchange.context.role) : undefined);
            if (refusal && !closed && !req.signal.aborted) {
              await response.body?.cancel(); live?.stop(); exchange.context?.finish();
              releaseListen?.();
              releasePost(); return refusal;
            }
            // A modern call the close unwound reaches here, not the catch: the SDK answers a dispatched call 499
            // (ConnectionClosed), and the factory's own closed check 500. A closing endpoint answers both 503, as it does
            // a call arriving after close (#1336); the dispatched one says so, since its write may have committed
            // (#1342). A 499 on an open endpoint is the client's own abort.
            if (closed && (response.status === 499 || response.status === 500 && exchange.closedAtFactory)) {
              const dispatched = response.status === 499;
              if (dispatched) report(new EndpointClosedError(), "hosted-sdk");
              response = new Response(dispatched ? "MCP endpoint closed during the call" : "MCP endpoint is closed", { status: 503 });
            }
            // A call its deadline unwound: the SDK answers it 499, or the factory's check 500. 503, as a close's cut, says
            // its write may have committed.
            if (!closed && deadlineHit(exchange) && (response.status === 499 || response.status === 500 && exchange.cutAtFactory)) {
              report(new RequestDeadlineError(), "hosted-sdk");
              await response.body?.cancel();
              response = deadlineRefusal();
            }
            const done = () => { releaseListen?.(); releasePost(); };
            return wrap(response, exchange.context, live, done);
          } catch (error) {
            report(error, "hosted-fetch");
            if (newLegacy) retire(newLegacy);
            live?.stop();
            if (ownHandler) await ownHandler.close();
            exchange.context?.finish();
            releaseListen?.();
            releasePost();
            if (exchange.refusal && !closed && !req.signal.aborted) return exchange.refusal;
            // A call in flight when the endpoint closes gets the same answer as one arriving after (#1336).
            if (closed) return new Response("MCP endpoint is closed", { status: 503 });
            if (deadlineHit(exchange)) { report(new RequestDeadlineError(), "hosted-fetch"); return deadlineRefusal(); }
            if (error instanceof ApplicationError && error.code !== "internal" || error instanceof CoreError) {
              const badRequest = error instanceof ApplicationError && error.code === "bad_request";
              return Response.json({ code: badRequest ? "bad_request" : "not_found", message: badRequest ? "invalid resource request" : "resource not found" }, { status: badRequest ? 400 : 404 });
            }
            return Response.json({ code: "internal", message: "internal error" }, { status: 500 });
          }
        });
      } catch (error) { report(error, "hosted-fetch", boundary); releasePost(); return Response.json({ code: "internal", message: "internal error" }, { status: 500 }); }
      finally { clearTimeout(timer); pendingRequests.delete(pendingRequest); finishRequest(); }
    },
    // Server shutdown's first step (app.ts stop), before connections are cut: each events stream ends with the empty
    // result, audited `shutdown`, and its last frame is drained, so its client reconnects with its cursor (§6).
    async endEventStreams() {
      ending = true;
      for (const live of [...lives]) {
        if (!live.events || live.stopped) continue;
        streamClosed(live.context, undefined, "shutdown");
        live.events.closeAs = "complete";
        live.stop();
      }
      while (draining.size) await Promise.allSettled([...draining]);
    },
    async close() {
      closed = true;
      clearInterval(timer);
      shutdown.abort();
      for (const live of [...lives]) live.stop();
      for (const legacy of [...legacyDormant]) drop(legacy, "shutdown");
      for (const legacy of [...legacyAll]) retire(legacy);
      // An events stream's last frame before its forwarding stops.
      while (draining.size) await Promise.allSettled([...draining]);
      // A failed drain or lease detach mustn't skip the final heartbeat or leave
      // the hosted timer running against a closed database (#423).
      try { await Promise.all([...forwarding].map(stream => stream.stop())); }
      finally { try { try { resources.close(); } finally { unlistenHosted(); unwatchHosted(); delivery.close(); } } finally { await hosted.close(); } }
      await modern.close();
      await Promise.allSettled([...bodyReads]);
      while (closing.size) await Promise.all([...closing]);
      for (const context of [...contexts]) context.finish();
    },
  };
}

// Built once per process, not per request (#811): `fromJsonSchema` compiles through the SDK's process-wide
// ajv validator, which caches by schema object identity and never evicts, so a fresh object per
// registration retained a compiled validator on every hosted request. The wrapper is stateless.
const sharedTool = (tool: ToolDef) => ({
  description: tool.description,
  ...(tool._meta ? { _meta: tool._meta } : {}),
  inputSchema: fromJsonSchema<Record<string, unknown>>({ ...tool.inputSchema, additionalProperties: false } as Parameters<typeof fromJsonSchema>[0]),
});
const NATIVE_BOARD_TOOLS = boardTools({ teams: true, attachments: "ids" }).map(tool => ({ name: tool.name, config: sharedTool(tool) }));
const NATIVE_DM_TOOLS = Object.fromEntries(dmTools({ attachments: "ids" }).map(t => [t.name, sharedTool(t)])) as Record<"dm_send" | "dm_history" | "dm_thread", ReturnType<typeof sharedTool>>;
const NATIVE_TEAM_TOOL = sharedTool(TEAM_TOOL);
type TeamArgs = { op: TeamOp; team: string; member?: string; role?: string; policy?: string; name?: string };
function teamOp(teams: TeamOps, caller: TeamCaller, a: TeamArgs): Promise<OpResult> {
  switch (a.op) {
    case "create": return teams.create(caller, a.team);
    case "add": return teams.add(caller, a.team, a.member, a.role);
    case "invite": return teams.invite(caller, a.team, a.member, a.role);
    case "remove": return teams.remove(caller, a.team, a.member);
    case "leave": return teams.leave(caller, a.team);
    case "policy": return teams.policy(caller, a.team, a.policy);
    case "members": return teams.members(caller, a.team);
    case "withdraw": return teams.withdraw(caller, a.team, a.member);
    case "archive": return teams.archive(caller, a.team);
    case "create_alias": return teams.createAlias(caller, a.team, a.name);
    case "delete_alias": return teams.deleteAlias(caller, a.team, a.name);
  }
}
const NATIVE_DELEGATE_INPUT = fromJsonSchema<{ persona: string; task: string; context?: string; to?: string }>({ ...DELEGATE_TOOL.inputSchema, additionalProperties: false } as Parameters<typeof fromJsonSchema>[0]);
const DM_INBOX_INPUT = z.strictObject({ days: z.number().positive().max(MAX_INBOX_DAYS).optional() });
const DM_ACK_INPUT = z.strictObject({ message_id: z.union([id, ids.min(1)]) });
const DM_RETRACT_INPUT = z.strictObject({ message_id: id });
const WHOAMI_INPUT = z.strictObject({});

// The SDK converts a tool's inputSchema to JSON Schema on every modern tools/call (its Mcp-Param header scan) and
// caches the result on the McpServer, which the modern entry builds per request, so the cache never hits (#950).
// Every inputSchema above is built once per process, so one conversion per schema object serves every server.
// `_registeredTools` is the SDK's private registry (pinned by mcp_schema_cache.test.ts); without it, or for a
// disabled tool, this defers to the SDK unchanged.
const INPUT_SCHEMA_JSON = new WeakMap<object, Record<string, unknown>>();
type RegisteredTools = Record<string, { enabled: boolean; inputSchema?: object } | undefined>;
// A grant that isn't writable (#1683 B, docs/server-hosted-mcp.md) lists only the tools it can call, per role: the
// reads that need no bound name, and whoami. Its tools stay registered, so a call to an unlisted one reaches the gate
// below and gets the `read_only` refusal, audited, not the SDK's unaudited "Tool disabled".
export const READ_ONLY_TOOLS: Record<HostedRole, ReadonlySet<string>> = {
  native: new Set(["whoami", ...UNBOUND_READS]),
  subscriber: new Set(["whoami"]),
};
type ToolsHandler = (request: { params?: { name?: unknown } }, ctx: ServerContext) => Promise<Record<string, unknown>>;
// One tool gate: the tools it lists, and its refusal of a registered one it doesn't. A session's gates compose: it
// lists what every gate lists, and a call is refused by the first gate that excludes the tool.
// `callable`, when a gate lists more than it serves: the tools a call may name (default `listed`).
type ToolGate = { listed: (name: string) => boolean; callable?: (name: string) => boolean; refuse: (name: string) => CallToolResult };
export class HostedMcpServer extends McpServer {
  // Filters tools/list to what every gate lists and refuses a tools/call of a registered tool a gate excludes with that gate's `refuse`, before the
  // SDK validates its arguments. It wraps the SDK's stored handlers (setToolRequestHandlers puts both in
  // `server._requestHandlers`, a Map, when the server is built with the tools capability), so call it once the
  // server is built; it throws if the SDK no longer stores them there, rather than serve an ungated list.
  gateTools(gates: readonly ToolGate[]) {
    const handlers = (this.server as unknown as { _requestHandlers?: unknown })._requestHandlers;
    const list = handlers instanceof Map ? handlers.get("tools/list") as ToolsHandler | undefined : undefined;
    const call = handlers instanceof Map ? handlers.get("tools/call") as ToolsHandler | undefined : undefined;
    if (!(handlers instanceof Map) || typeof list !== "function" || typeof call !== "function") throw new Error(`@modelcontextprotocol/server ${pkg.dependencies["@modelcontextprotocol/server"]} stores no tools/list and tools/call handlers in Server._requestHandlers: the #1683 read-only gate in src/server/mcp.ts needs updating for this SDK`);
    const registered = (this as unknown as { _registeredTools: RegisteredTools })._registeredTools;
    handlers.set("tools/list", async (request: Parameters<ToolsHandler>[0], ctx: ServerContext) => {
      const result = await list(request, ctx);
      return { ...result, tools: (result.tools as { name: string }[]).filter(tool => gates.every(g => g.listed(tool.name))) };
    });
    handlers.set("tools/call", (request: Parameters<ToolsHandler>[0], ctx: ServerContext) => {
      const name = request.params?.name;
      const gate = typeof name === "string" && Object.hasOwn(registered, name) ? gates.find(g => !(g.callable ?? g.listed)(name)) : undefined;
      if (gate) return Promise.resolve(gate.refuse(name as string));
      return call(request, ctx);
    });
  }
  // A writable grant's tools/list gives each tool its optional `session` handle argument (#1690 §2, #1691 §4). The
  // registered validation schemas stay session-free: the exchange took the argument out of the call before the SDK
  // validates it (takeSession).
  listSession() {
    const handlers = (this.server as unknown as { _requestHandlers?: unknown })._requestHandlers;
    const list = handlers instanceof Map ? handlers.get("tools/list") as ToolsHandler | undefined : undefined;
    if (!(handlers instanceof Map) || typeof list !== "function") throw new Error(`@modelcontextprotocol/server ${pkg.dependencies["@modelcontextprotocol/server"]} stores no tools/list handler in Server._requestHandlers: the #1690 session argument in src/server/mcp.ts needs updating for this SDK`);
    handlers.set("tools/list", async (request: Parameters<ToolsHandler>[0], ctx: ServerContext) => {
      const result = await list(request, ctx);
      return { ...result, tools: (result.tools as { name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }[]).map(tool => ({
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: { session: SESSION_ARGUMENT, ...tool.inputSchema.properties },
        },
      })) };
    });
  }
  override toolInputSchemaJson(name: string): Record<string, unknown> | undefined {
    const tool = (this as unknown as { _registeredTools?: RegisteredTools })._registeredTools?.[name];
    if (!tool?.enabled || tool.inputSchema === undefined) return super.toolInputSchemaJson(name);
    let json = INPUT_SCHEMA_JSON.get(tool.inputSchema);
    if (json === undefined) {
      json = super.toolInputSchemaJson(name);
      if (json !== undefined) INPUT_SCHEMA_JSON.set(tool.inputSchema, json);
    }
    return json;
  }
}

// An input-schema refusal carries `code: "bad_request"` as a handler's own refusal does (#1220; local's code, #954).
// The SDK's tools/call validates arguments (validateToolInput) before the handler runs and turns its InvalidParams
// ProtocolError into an isError result with text only (createToolError, which sees just the message). So the
// validateToolInput override still throws, its message tagged, and the createToolError override strips the tag and
// adds the code. It fails closed: whatever the SDK does with the throw, the handler never runs on invalid input, and at
// worst the tag shows in the refusal's text. Both methods are private in the SDK's types, so they're replaced on the
// prototype, after checking at load that the SDK still defines them; hosted_tools.test.ts pins the result.
const SCHEMA_REFUSAL = "\u0000grayboard:bad_request\u0000";
type ToolInternals = {
  validateToolInput(tool: unknown, args: unknown, name: string): Promise<unknown>;
  createToolError(message: string): CallToolResult;
};
{
  const sdk = McpServer.prototype as unknown as ToolInternals, ours = HostedMcpServer.prototype as unknown as ToolInternals;
  for (const method of ["validateToolInput", "createToolError"] as const) {
    if (typeof sdk[method] !== "function") throw new Error(`@modelcontextprotocol/server ${pkg.dependencies["@modelcontextprotocol/server"]} has no McpServer.${method}: the #1220 schema-refusal override in src/server/mcp.ts needs updating for this SDK`);
  }
  ours.validateToolInput = async function (this: ToolInternals, tool, args, name) {
    try { return await sdk.validateToolInput.call(this, tool, args, name); }
    catch (e) {
      if (e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams) throw new ProtocolError(e.code, SCHEMA_REFUSAL + e.message, e.data);
      throw e;
    }
  };
  ours.createToolError = function (this: ToolInternals, message) {
    if (message.startsWith(SCHEMA_REFUSAL)) return { ...text(message.slice(SCHEMA_REFUSAL.length)), structuredContent: { code: "bad_request" }, isError: true };
    return sdk.createToolError.call(this, message);
  };
}

function registerNativeTools(server: McpServer, application: Application, hosted: HostedSessions, teams: TeamOps, current: (ctx: ServerContext) => Promise<Context>, report: (error: unknown, tool: string) => void, refuse: (code: string) => void, release: string) {
  // A pending alias_lost notice (#453) rides after the result, success or refusal, as the plugin's do; `_meta`
  // marks it, so a host caching this session's instructions fetches them again.
  const said = (result: CallToolResult, notice: string | undefined): CallToolResult => notice
    ? { ...withNotices(result, [notice]), _meta: { ...result._meta, [GRAYBOARD_ALIAS_LOST_META]: true } } : result;
  // Every tool error carries its code in structuredContent (#806), as the subscriber role's do; the text, which
  // the agent reads, stays `error: <message>`.
  const shown = (e: unknown) => e instanceof ApplicationError && e.code !== "internal" || e instanceof CoreError ? e.message : "internal error";
  const refusal = (e: unknown): CallToolResult => ({ ...text(`error: ${shown(e)}`), structuredContent: domainData(e), isError: true });
  // A tool through `go` (hosted.run, or dmSend's keyed path, #1537 PR 5): its result, or its refusal, with any notice.
  const runAs = async (ctx: ServerContext, tool: string, go: (context: Context, told: (notice: string) => void) => Promise<unknown>): Promise<CallToolResult> => {
    let notice: string | undefined;
    try {
      return said(text(await timeTool(tool, async () => go(await current(ctx), n => { notice = n; })) ?? "ok"), notice);
    }
    catch (e) {
      report(e, tool);
      return said(refusal(e), notice);
    }
  };
  const run = (ctx: ServerContext, tool: string, call: (session: ApplicationSession, tx: Tx) => unknown) =>
    runAs(ctx, tool, (context, told) => hosted.run(context.principal, context.sessionContext, tool, call, told, context.verdict, context.request.signal));
  server.registerTool("whoami", { description: "whoami(): your session ID, the names you hold (held; you send as primary) and, while unbound, names you can bind.", inputSchema: WHOAMI_INPUT }, async (_, ctx) => {
    let notice: string | undefined;
    try {
      let behind: ReturnType<typeof behindRelease>;
      const result = text(await timeTool("whoami", async () => { const context = await current(ctx); behind = behindRelease(context.request, release); return hosted.whoami(context.principal, context.sessionContext, n => { notice = n; }); }));
      // A client behind the server's release is told so here and in bind's answer, never in standing text (#1735 S3).
      return said(behind ? withNotices(result, [updateNotice(behind)]) : result, notice);
    } catch (e) { report(e, "whoami"); return said(refusal(e), notice); }
  });
  // The JSON text names the same code as structuredContent (#843): `internal_error` for a fault, `refused` for a core refusal.
  const bindRefusal = (e: unknown, tool: string) => {
    report(e, tool);
    if (e instanceof ApplicationError && ["identity_unknown", "alias_held", "bad_request", "forbidden", "not_found"].includes(e.code)) refuse(e.code);
    const data = domainData(e);
    return { ...text({ code: data.code, message: shown(e), ...(e instanceof ApplicationError && e.code !== "internal" ? e.extra : {}) }), structuredContent: data, isError: true };
  };
  // The shared bind/unbind definitions (BIND_TOOL, UNBIND_TOOL), with the hosted input both roles take.
  server.registerTool(BIND_TOOL.name, { description: `${BIND_TOOL.description} Until you hold a name, you can read boards, peers and claims, but not send or receive.`, _meta: BIND_TOOL._meta,
    inputSchema: HOSTED_BIND_INPUT }, async (args, ctx) => {
    try { return await timeTool("bind", async () => { const context = await current(ctx); return hosted.bind(context.principal, context.sessionContext, args, context.request.signal, context.verdict, behindRelease(context.request, release)); }); }
    catch (e) { return bindRefusal(e, "bind"); }
  });
  server.registerTool(UNBIND_TOOL.name, { description: UNBIND_TOOL.description, inputSchema: HOSTED_UNBIND_INPUT }, async (args, ctx) => {
    try { return await timeTool("unbind", async () => { const context = await current(ctx); return hosted.unbind(context.principal, context.sessionContext, args, context.request.signal); }); }
    catch (e) { return bindRefusal(e, "unbind"); }
  });
  // The definitions local serves too (src/core/tools.ts), with files named by uploaded IDs (#385).
  for (const { name, config } of NATIVE_BOARD_TOOLS) {
    server.registerTool(name, config, name === "board_post" || name === "board_read"
      // board_post's and board_read's keyed paths (#1537 PR 6, #1604): hosted.boardPost, hosted.boardRead.
      ? (args, ctx) => runAs(ctx, name, (context, told) => hosted[name === "board_post" ? "boardPost" : "boardRead"](context.principal, context.sessionContext, args, told, context.verdict, context.request.signal))
      : (args, ctx) => run(ctx, name, (session, tx) => application.call(tx, session, name, args)));
  }
  const dm = NATIVE_DM_TOOLS;
  server.registerTool("dm_send", dm.dm_send,
    (a, ctx) => runAs(ctx, "dm_send", (context, told) => hosted.dmSend(context.principal, context.sessionContext, a.to as string, a.body as string, a as Parameters<typeof application.send>[4], told, context.verdict, context.request.signal)));
  server.registerTool(DELEGATE_TOOL.name, {
    description: DELEGATE_TOOL.description,
    inputSchema: NATIVE_DELEGATE_INPUT,
  }, (a, ctx) => run(ctx, "delegate", (session, tx) => application.delegate(tx, session, a)));
  // The team ops (#1698 §5) act for the principal and its actor, not a bound name: each runs its own write, and its
  // refusal comes back as a tool error naming its code.
  server.registerTool(TEAM_TOOL.name, NATIVE_TEAM_TOOL, async (a, ctx) => {
    try {
      const result = await timeTool("team", async () => {
        const { principal } = await current(ctx);
        return teamOp(teams, { user: signedIn(principal.authed), actor: principal.actor }, a as TeamArgs);
      });
      if ("refused" in result) {
        refuse(result.refused.code);
        return { ...text(`error: ${result.refused.message}`), structuredContent: { code: result.refused.code }, isError: true };
      }
      return text(result.body);
    } catch (e) { report(e, "team"); return refusal(e); }
  });
  server.registerTool("dm_history", dm.dm_history,
    (a, ctx) => run(ctx, "dm_history", (session, tx) => application.history(tx, session, a as Parameters<typeof application.history>[2])));
  server.registerTool("dm_thread", dm.dm_thread, (a, ctx) => run(ctx, "dm_thread", (session, tx) => application.thread(tx, session, a.thread as number)));
  server.registerTool(DM_INBOX_TOOL.name, { description: DM_INBOX_TOOL.description, _meta: DM_INBOX_TOOL._meta, inputSchema: DM_INBOX_INPUT },
    (a, ctx) => run(ctx, "dm_inbox", (session, tx) => application.inbox(tx, session, a.days)));
  server.registerTool(DM_ACK_TOOL.name, {
    description: DM_ACK_TOOL.description, _meta: DM_ACK_TOOL._meta, inputSchema: DM_ACK_INPUT,
  }, async (a, ctx) => {
    const acked: number[] = [], missing: number[] = [];
    const result = await run(ctx, "dm_ack", async (session, tx) => {
      for (const n of new Set(Array.isArray(a.message_id) ? a.message_id : [a.message_id])) {
        try { await application.acknowledgeDm(tx, session, n); acked.push(n); } catch (e) {
          if (!(e instanceof ApplicationError) || e.code !== "not_found") throw e;
          missing.push(n);
        }
      }
      return ackResult(acked, missing).text;
    });
    return { ...result, ...(missing.length && !acked.length && !result.isError ? { structuredContent: { code: "not_found" }, isError: true } : {}) };
  });
  server.registerTool(DM_RETRACT_TOOL.name, { description: DM_RETRACT_TOOL.description, inputSchema: DM_RETRACT_INPUT },
    (a, ctx) => run(ctx, "dm_retract", (session, tx) => application.retract(tx, session, a.message_id)));
}
