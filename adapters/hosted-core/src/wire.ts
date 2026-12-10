import { Client, InsufficientScopeError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, type AuthProvider, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as tcpConnect, type LookupFunction, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { RELEASE_HEADER } from "../../../src/shared/http.ts";

// A session is named by its handle, a tool argument (#1690 §2): nothing rides in a request's `_meta`. `actor`: the
// agent every request names in X-Grayboard-Actor (#1691 §7), the harness session's label (actorLabel); none for a
// connection no agent owns.
// `client.update`: how this client is updated, named when the server refuses it as outdated (426 client_outdated, #1735);
// without one the server's own message stands, which names `grayboard update`.
export type ClientInfo = { name: string; version: string; update?: string };
export type WireOptions = { url: string; client: ClientInfo; actor?: string };
export const ACTOR_HEADER = "X-Grayboard-Actor";
// The first server that resolves X-Grayboard-Actor (#1691 §10). An older one ignores the header, so an adapter that
// sent it and gets a bind answer without `actor` stops, naming this version: there is no actor-less fallback.
export const ACTOR_MIN_SERVER = "4.1.0";
const LABEL = /^[A-Za-z0-9._:-]{1,64}$/;
// One harness session's actor label (#1691 §2): `<harness>:<session ID>`, the namespace that makes a harness's own
// session ID unique across its instances; the harness is its client's name less `grayboard-` (`pi`, `claude-code`,
// `opencode`). An ID the grammar can't carry whole is named by its SHA-256 instead, so the label stays stable for
// that session.
export function actorLabel(client: string, sessionID: string): string {
  const harness = client.replace(/^grayboard-/, "");
  const label = `${harness}:${sessionID}`;
  return LABEL.test(label) ? label : `${harness}:${createHash("sha256").update(sessionID).digest("hex").slice(0, 40)}`;
}
// The server refused the agent this connection names (`grants revoke --actor`). Terminal: only the user's
// `grayboard grants restore` undoes it, so nothing retries, rebinds or signs in again (#1691 §2).
export class AgentRevoked extends Error {
  constructor() { super("Grayboard refused this agent: it was revoked (grayboard grants list shows it; grayboard grants restore --actor <id> undoes it)"); }
}
// The server answered a bind without the actor the request named: it predates per-agent identity (#1691 §10).
export class ServerTooOld extends Error {
  constructor() { super(`This Grayboard server predates per-agent identity; upgrade it to ${ACTOR_MIN_SERVER} or later, then reconnect`); }
}
// A bind's answer under an actor carries it; one without is an older server's.
export function actorChecked(tool: string, actor: string | undefined, structured: unknown): void {
  if (tool === "bind" && actor !== undefined && typeof (structured as { actor?: unknown } | undefined)?.actor !== "string") throw new ServerTooOld();
}
// The server refused this client as older than its release floor (#1735, 426 client_outdated). Terminal: only updating
// the client fixes it, so nothing retries, rebinds or signs in again. Its message is the server's, which names
// `grayboard update`, unless the client names its own way to update.
export class ClientOutdated extends Error {}
const OUTDATED_FALLBACK = "This grayboard client is older than the server supports: update it (run `grayboard update`)";
// A 426 naming client_outdated, in either of the server's shapes (an MCP JSON-RPC error's data, or a byte route's body).
export async function clientOutdated(response: Response, client: { version: string; update?: string }): Promise<ClientOutdated | undefined> {
  if (response.status !== 426) return undefined;
  const body = await response.clone().json().catch(() => undefined) as { code?: unknown; message?: unknown; min_release?: unknown; error?: { message?: unknown; data?: { code?: unknown; min_release?: unknown } } } | undefined;
  if ((body?.code ?? body?.error?.data?.code) !== "client_outdated") return undefined;
  if (client.update !== undefined) {
    const floor = body?.min_release ?? body?.error?.data?.min_release;
    return new ClientOutdated(`grayboard ${client.version} is older than this server supports (≥ ${shownText(floor) ? serverText(floor) : "a newer release"}): update it (${client.update})`);
  }
  const message = body?.message ?? body?.error?.message;
  return new ClientOutdated(shownText(message) ? serverText(message) : OUTDATED_FALLBACK);
}
// A terminal refusal on an error's cause chain: the SDK wraps what the fetch wrapper threw.
function terminalIn(error: unknown): AgentRevoked | ClientOutdated | undefined {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) if (e instanceof AgentRevoked || e instanceof ClientOutdated) return e;
  return undefined;
}
// A refused request's body says "agent revoked" (`src/server/actors.ts`): that one 403 is AgentRevoked, never a scope refusal.
export async function agentRevoked(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const body = await response.clone().json().catch(() => undefined) as { message?: unknown } | undefined;
  return body?.message === "agent revoked";
}
// The `session` argument a call sends: the handle the caller holds, never one the model supplied.
export function withHandle(args: Record<string, unknown>, handle: string | undefined): Record<string, unknown> {
  const { session: _, ...rest } = args;
  return handle === undefined ? rest : { ...rest, session: handle };
}

export class SubscriberError extends Error {
  constructor(readonly code: string, readonly known?: string[], readonly holder?: string) { super(`Subscriber refused (${code})${known?.length ? `; known names: ${known.join(", ")}` : ""}${holder ? `; held by ${holder}` : ""}`); }
}
// Server free text the host shows (an alias_held holder, an alias_lost reason): bounded, and no control or bidi characters.
export const shownText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]/.test(value);
// Server-supplied error text an agent reads (an HTTP error body, a refusal's message): at most
// SERVER_TEXT_LIMIT characters, with what was cut said, so a misbehaving server or a proxy's HTML
// page can't flood the agent's context (#276).
export const SERVER_TEXT_LIMIT = 512;
export const serverText = (text: string): string =>
  text.length <= SERVER_TEXT_LIMIT ? text : `${text.slice(0, SERVER_TEXT_LIMIT)}… (${text.length - SERVER_TEXT_LIMIT} more characters cut)`;
// Caps the message of every error on a cause chain in place: the SDK puts a failed POST's
// whole response body in its message, and a wrapper can repeat a cause's message.
export function capServerText(error: unknown): void {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof Error && e.message.length > SERVER_TEXT_LIMIT) e.message = serverText(e.message);
  }
}
// The session a handle named has ended (`session_ended`, naming its public ID and why) or is unknown to the server
// (`session_unknown`: never minted here, or ended and since pruned). Either way the handle is dead: the caller
// rebinds without it (#1690 §9, change note 8). Never a LeaseUnavailable: a lost lease reopens on the same session.
export class SessionEnded extends SubscriberError {
  constructor(code: "session_ended" | "session_unknown", readonly ended?: { id: string; reason: string | null; ended_at: number }) { super(code); }
}
export class LeaseUnavailable extends SubscriberError {
  constructor(code: "not_found" | "unbound" = "not_found") { super(code); }
}
// The server's refusal codes hosted-core keeps; any other code reads invalid_response. session_register's own
// refusals are here so a degraded root's diagnostic names the real one (#1349).
const domainCodes = new Set(["identity_unknown", "alias_held", "not_found", "unbound", "refused", "internal_error", "bad_request", "unauthenticated", "forbidden", "rate_limited", "receipt_capacity", "root_is_child", "invalid_registration", "session_ended", "session_unknown", "client_outdated"]);
export function subscriberError(value: unknown, leaseOperation: boolean): SubscriberError {
  const code = (value as { code?: unknown } | undefined)?.code;
  const domain = typeof code === "string" && domainCodes.has(code) ? code : "invalid_response";
  const suggestions = (value as { known?: unknown } | undefined)?.known;
  const known = domain === "identity_unknown" && Array.isArray(suggestions) && suggestions.length <= 256 && suggestions.every(name => typeof name === "string" && /^[a-z0-9_-]{1,32}$/.test(name)) ? [...new Set(suggestions as string[])] : undefined;
  const holder = (value as { holder?: unknown } | undefined)?.holder;
  if (domain === "session_ended" || domain === "session_unknown") return new SessionEnded(domain, endedOf((value as { session?: unknown } | undefined)?.session));
  return leaseOperation && (domain === "not_found" || domain === "unbound") ? new LeaseUnavailable(domain) : new SubscriberError(domain, known, domain === "alias_held" && shownText(holder) ? holder : undefined);
}
// An ended session's public facts as the server reports them, or nothing for a malformed report.
function endedOf(value: unknown): SessionEnded["ended"] {
  const v = value as { id?: unknown; reason?: unknown; ended_at?: unknown } | undefined;
  if (!v || typeof v.id !== "string" || !/^[\x21-\x7e]{1,64}$/.test(v.id) || !Number.isSafeInteger(v.ended_at) || (v.ended_at as number) < 0) return undefined;
  if (v.reason !== null && (typeof v.reason !== "string" || !/^[a-z_]{1,32}$/.test(v.reason))) return undefined;
  return { id: v.id, reason: v.reason, ended_at: v.ended_at as number };
}
// The server refused the connection's first request (server/discover or
// initialize) with an HTTP status the SDK would report only as a failed
// version negotiation; `status` and `body` are the server's own, so a bad
// delivery declaration or session key is diagnosable (#430).
export class ConnectRefused extends SubscriberError {
  constructor(readonly status: number, readonly body: string) {
    let code: unknown;
    try { code = (JSON.parse(body) as { code?: unknown } | null)?.code; } catch {}
    super(typeof code === "string" && domainCodes.has(code) ? code : "invalid_response");
    this.message = `Server refused the connection (HTTP ${status}): ${serverText(body)}`;
  }
}

// The server can't be reached right now (stopped, restarting, behind a
// failing gateway, or hung). Hosted leases don't count server downtime
// (#423), so the controller keeps retrying these without spending its budget.
export class ServerUnreachable extends Error {
  constructor(cause: unknown) { super("Server unreachable", { cause }); }
}
// A connect (`server/discover`, `initialize`) still refused `rate_limited` when
// its retries or its timeout ran out (#1536): the server is up but at capacity. A ServerUnreachable,
// so every outage path retries it rather than reading the SDK's causeless
// version-negotiation failure the 429 would otherwise become.
// Its own message, so every warning that prints the raw error says capacity, not unreachable (#1553); a hint that
// isn't a positive finite number reads as one second, so no caller's wait floor can collapse to zero.
export class ServerBusy extends ServerUnreachable {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    const ms = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 1000;
    super(new Error(`server at capacity (rate_limited); retry after ${ms} ms`));
    this.retryAfterMs = ms;
    this.message = "Server at capacity";
  }
}
// A tool call's request left, then the transport failed (a reset, a gateway
// 502-504, a stream cut short, a timeout): the server may have run it, so the
// agent checks before calling again (#1345, the Rust SDK's OutcomeUnknown). A
// ServerUnreachable still, so every outage check (retry, drop) holds.
export class OutcomeUnknown extends ServerUnreachable {
  constructor(cause: unknown) {
    super(cause);
    this.message = "Server unreachable mid-call; it may have taken effect, so check (dm_history, board_read, claim_list) before calling it again";
  }
}
// The connect probe (#1347) found the endpoint not accepting connections, so the call never left. A
// ServerUnreachable, but not proof the shared connection is broken: calls in flight on a pooled socket may still
// land, so the proxy keeps it, as it does after a request timeout.
export class ConnectProbeFailed extends ServerUnreachable {}
// The server closed the inbox stream: an outage, or a refusal (expired
// access, rebind, revocation) the reconnect will classify. Never itself
// proof of an outage (#423).
export class SubscriptionClosed extends Error {
  constructor() { super("Subscription closed"); }
}
// The server answered 403 insufficient_scope (the wire keeps the SDK's
// onInsufficientScope: "throw"): only a new sign-in with both scopes restores
// access, never a refresh. The Controller reports it as AccessExpired.
export class InsufficientScope extends Error {
  constructor(cause: unknown) { super("Grayboard access lacks a required scope", { cause }); }
}
// SDK 2.4.0 raises its own InsufficientScopeError for that 403, not an
// SdkHttpError, and wraps it in EraNegotiationFailed during connect.
function scopeRefusal(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof InsufficientScopeError || e instanceof SdkHttpError && e.status === 403) return true;
  }
  return false;
}
const networkCodes = new Set(["ECONNREFUSED", "ConnectionRefused", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT"]);
// A failure to open the socket: no request left, so even a write is safe to call again.
const connectCodes = new Set(["ECONNREFUSED", "ConnectionRefused", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT"]);
const gatewayStatuses = new Set([502, 503, 504]);
// Walks the cause chain: the SDK rethrows fetch failures from requests, but
// wraps them during connect (SdkError EraNegotiationFailed {cause}).
export function unreachable(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof ServerUnreachable) return true;
    if (e instanceof SdkHttpError && gatewayStatuses.has(e.status)) return true;
    if (e instanceof SdkError && (e.code === SdkErrorCode.RequestTimeout || e.code === SdkErrorCode.ConnectionClosed)) return true;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && networkCodes.has(code)) return true;
  }
  return false;
}

// The server's listen cap refused a listen (`src/server/mcp.ts` `reserve`): a plain-text 429 with this exact body and
// no `rate_limited` data, so the fetch wrapper hands it back unretried and the SDK raises it as an SdkHttpError. Only
// this body: another plain 429 is no listen-slot race (#1394).
export const LISTEN_CAPACITY = "MCP listen capacity reached";
export function listenCapacity(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof SdkHttpError && e.status === 429 && e.data.text === LISTEN_CAPACITY) return true;
  }
  return false;
}

// A tool call's raw failure, before reachable() classifies it: an outage
// after its request may have left (anything but a socket that never opened)
// is OutcomeUnknown. A ServerUnreachable already is from before the request
// left (the credential's refresh, a 401 or 429 the server refused it with, or
// the connect probe), so nothing ran and it stays as it is.
function outcome(error: unknown): unknown {
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof ServerUnreachable) return error;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && connectCodes.has(code)) return error;
  }
  return unreachable(error) ? new OutcomeUnknown(error) : error;
}

// Whether `error` is `signal`'s abort, by cause rather than timing (#1309): the reason itself, however deep a
// wrapper nested it (fetch and the SDK's requests rethrow it), or the SDK's restatement of it (an aborted wait
// or pre-check becomes a RequestTimeout SdkError carrying the reason's text).
export function abortOf(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  for (let e = error, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e === signal.reason || e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout && e.message === String(signal.reason)) return true;
  }
  return false;
}

const connectMethods = new Set(["server/discover", "initialize"]);

// The connect probe (#1347). Neither runtime's fetch takes a connect deadline (Bun's has none; Node's undici gives up
// at 10 s, after the SDK's 10 s request timeout), so a blackholed endpoint would fail a call as a request timeout,
// OutcomeUnknown, though nothing left. Before a tool call on a wire with no recent answer, a plain TCP connect to the
// endpoint under a deadline shorter than the request's (the Rust SDK's CONNECT_TIMEOUT) proves the server reachable
// or the call unsent. Only its own deadline fails the call: a connect error (refused, unresolvable) falls through to
// the request, whose fetch classifies it as unsent itself, so a fetch that resolves or routes differently from a
// direct connect (a test's stub, a host's shim) still decides. Skipped behind a proxy, where a direct connect proves
// nothing. The connect races a host's addresses (Happy Eyeballs, `autoSelectFamily`) as fetch does, so a dual-stack
// host whose IPv6 route blackholes still connects over IPv4 instead of failing at the deadline (#1585); both runtimes
// default it on, but a process can turn the default off, so it's set here. Tests shorten the deadline, replace `open`
// with a socket that never connects, or give `lookup` a resolver of their own.
export const connectProbe = {
  deadlineMs: 5_000, coldMs: 30_000, lookup: undefined as LookupFunction | undefined,
  open: (host: string, port: number): Socket => tcpConnect({ host, port, autoSelectFamily: true, ...(connectProbe.lookup && { lookup: connectProbe.lookup }) }),
};
function proxied(url: URL): boolean {
  const env = typeof process === "undefined" ? {} : process.env;
  const names = url.protocol === "https:" ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
  return names.some(n => !!env[n]);
}
function probe(url: URL, signal: AbortSignal): Promise<void> {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const socket = connectProbe.open(host, port);
    const done = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error === undefined) resolve(); else reject(error);
    };
    const ms = connectProbe.deadlineMs;
    const timer = setTimeout(() => done(Object.assign(new Error(`connect to ${host}:${port} timed out after ${ms} ms`), { code: "ETIMEDOUT" })), ms);
    const onAbort = () => done(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => done());
    socket.once("error", () => done());
  });
}
async function methodOf(request: Request): Promise<string | undefined> {
  if (request.method !== "POST") return;
  const message = await request.clone().json().catch(() => undefined) as { method?: unknown } | undefined;
  return typeof message?.method === "string" ? message.method : undefined;
}

// One HTTP MCP connection to the hosted endpoint: the 429 retry, the
// unreachable classification and the connect-refusal capture both roles share.
abstract class Connection {
  readonly client: Client;
  admissionRetryAfterMs?: number;
  readonly connect: () => Promise<void>;
  private refusal?: ConnectRefused;
  private busy?: ServerBusy;
  // When this wire last had an answer, for the connect probe; only the native role probes, as only its calls classify OutcomeUnknown.
  private answeredAt = -Infinity;
  protected probes = false;
  protected constructor(protected readonly wireOptions: WireOptions, authProvider: AuthProvider, readonly signal: AbortSignal, beforeRetry?: () => Promise<void>) {
    this.client = new Client({ name: wireOptions.client.name, version: wireOptions.client.version }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    const endpoint = new URL(wireOptions.url);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      authProvider, onInsufficientScope: "throw", requestInit: { redirect: "error" },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url !== endpoint.href) throw new Error("Unexpected hosted destination");
        const outgoing = new Headers(request.headers);
        this.decorate(outgoing);
        const signal = AbortSignal.any([request.signal, this.signal]);
        const method = await methodOf(request);
        const connecting = method !== undefined && connectMethods.has(method);
        if (this.probes && method === "tools/call" && performance.now() - this.answeredAt >= connectProbe.coldMs && !proxied(endpoint)) {
          // An abort stays itself (a stop, or the caller's); the deadline means the request never left.
          try { await probe(endpoint, signal); } catch (error) { throw signal.aborted ? error : new ConnectProbeFailed(error); }
        }
        for (let attempt = 0; ; attempt++) {
          if (attempt) {
            // A guard's refusal or a credential's failure between tries is its own error, not the capacity wait's.
            try {
              await beforeRetry?.();
              const token = await authProvider.token();
              if (token) outgoing.set("Authorization", `Bearer ${token}`); else outgoing.delete("Authorization");
            } catch (error) { if (connecting) this.busy = undefined; throw error; }
          }
          signal.throwIfAborted();
          const response = await fetch(request.clone(), { headers: outgoing, redirect: "error", signal });
          this.answeredAt = performance.now();
          if (await agentRevoked(response)) throw new AgentRevoked();
          const outdated = await clientOutdated(response, this.wireOptions.client);
          if (outdated) throw outdated;
          if (connecting && !response.ok && ![401, 403, 429].includes(response.status) && !gatewayStatuses.has(response.status)) {
            this.refusal = new ConnectRefused(response.status, (await response.clone().text().catch(() => "")).slice(0, 4096));
          }
          const body = response.status === 429 ? await response.clone().json().catch(() => undefined) as { error?: { data?: { code?: string; retry_after_ms?: number } } } | undefined : undefined;
          const data = body?.error?.data;
          if (data?.code !== "rate_limited" || typeof data.retry_after_ms !== "number" || !Number.isFinite(data.retry_after_ms) || data.retry_after_ms <= 0) {
            if (connecting) this.busy = undefined;
            return response;
          }
          this.admissionRetryAfterMs = data.retry_after_ms;
          // Recorded on every refusal, not only the last: a wire whose own timeout fires mid-wait still fails as busy.
          if (connecting) this.busy = new ServerBusy(data.retry_after_ms);
          if (attempt === 7) return response;
          await response.body?.cancel().catch(() => {});
          await sleep(Math.ceil(data.retry_after_ms), undefined, { signal });
        }
      },
    });
    this.connect = async () => {
      try { await this.reachable(this.client.connect(transport, { signal, timeout: 10_000 })); }
      // This wire's own timeout (AbortSignal.timeout) aborting a capacity wait is still the server's capacity; a stop is not.
      catch (error) { throw this.refusal ?? (!this.signal.aborted || (this.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError" ? this.busy : undefined) ?? error; }
    };
  }
  // Role headers, the connection's actor, and the grayboard release this client was built from (#1735).
  protected decorate(headers: Headers): void {
    headers.set(RELEASE_HEADER, this.wireOptions.client.version);
    if (this.wireOptions.actor !== undefined) headers.set(ACTOR_HEADER, this.wireOptions.actor);
  }
  // An abort of this wire's own signal is the controller stopping, never an outage.
  protected async reachable<T>(pending: Promise<T>): Promise<T> {
    try { return await pending; }
    catch (error) {
      capServerText(error);
      const terminal = terminalIn(error);
      if (terminal) throw terminal;
      if (!(error instanceof ConnectRefused) && scopeRefusal(error)) throw new InsufficientScope(error);
      throw !this.signal.aborted && !(error instanceof ServerUnreachable) && unreachable(error) ? new ServerUnreachable(error) : error;
    }
  }
  // `signal`: a caller's own abort (one tool call), on top of this wire's. `timeout`: the request's own, for a call
  // that carries a host's limit rather than this wire's.
  options(signal?: AbortSignal, timeout = 10_000) { return { signal: signal ? AbortSignal.any([this.signal, signal]) : this.signal, timeout }; }
  async close() { await this.client.close(); }
}

// The subscriber role: one session's lease, inbox and subscriber tools. `handle` names the session in every tool call;
// a bind without one mints the session and its answer's handle becomes this wire's (#1690 §2). The lease's inbox reads
// and listen are named by the lease header alone.
export class Wire extends Connection {
  capability?: string;
  constructor(options: WireOptions, authProvider: AuthProvider, signal: AbortSignal, public handle?: string, beforeRetry?: () => Promise<void>) {
    super(options, authProvider, signal, beforeRetry);
  }
  protected override decorate(headers: Headers) {
    super.decorate(headers);
    headers.set("X-Grayboard-Client", "subscriber");
    if (this.capability) headers.set("X-Grayboard-Lease", this.capability);
  }
  async read(uri: string): Promise<unknown> {
    const value = await this.reachable(this.client.readResource({ uri }, this.options())).catch(error => {
      // The SDK reconstructs JSON-RPC errors with numeric code and domain data.code.
      if (error?.code === -32602 || error?.code === -32603) throw subscriberError(error.data, uri === "grayboard://inbox");
      throw error;
    });
    if (value.contents.length !== 1 || !("text" in value.contents[0]!)) throw new Error("Invalid resource response");
    return JSON.parse(value.contents[0]!.text as string);
  }
  async call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const value = await this.reachable(this.client.callTool({ name, arguments: withHandle(args, this.handle) }, this.options()));
    if (value.isError) {
      throw subscriberError(value.structuredContent, name.startsWith("delivery_"));
    }
    if (value.structuredContent) {
      actorChecked(name, this.wireOptions.actor, value.structuredContent);
      const minted = (value.structuredContent as { session?: unknown }).session;
      if (name === "bind" && typeof minted === "string") this.handle = minted;
      return value.structuredContent;
    }
    const content = value.content;
    if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text") throw new Error("Invalid delivery response");
    return JSON.parse(content[0].text as string);
  }
  // Whether this server's `tool` takes `arg`: an older server's strict schema refuses an argument it lacks.
  async takes(tool: string, arg: string): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const page = await this.reachable(this.client.listTools(cursor === undefined ? {} : { cursor }, this.options()));
      const found = page.tools.find(t => t.name === tool);
      if (found) return Object.hasOwn(found.inputSchema.properties ?? {}, arg);
      cursor = page.nextCursor;
    } while (cursor);
    return false;
  }
  async listen() {
    const subscription = await this.reachable(this.client.listen({ resourceSubscriptions: ["grayboard://inbox"] }, this.options()));
    if (!subscription.honoredFilter.resourceSubscriptions?.includes("grayboard://inbox")) {
      await subscription.close();
      throw new Error("Server did not acknowledge inbox subscription");
    }
    return subscription;
  }
}

// The native role (no subscriber header): the agent-facing tool surface. Each call names its session by the handle
// its caller passes, and its agent by the actor it passes (one connection serves every harness session); the
// connection's own requests (initialize, tools/list) name neither, so its instructions are the principal's (a
// session's come from whoami or its bind).
export class NativeWire extends Connection {
  constructor(options: WireOptions, authProvider: AuthProvider, signal: AbortSignal, beforeRetry?: () => Promise<void>) {
    super(options, authProvider, signal, beforeRetry);
    this.probes = true;
  }
  instructions(): string | undefined { return this.client.getInstructions(); }
  async listTools(): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.reachable(this.client.listTools(cursor === undefined ? {} : { cursor }, this.options()));
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }
  // The server's result untouched: content, structuredContent, isError, _meta.
  // Called on a connected wire, so an outage here may have come after the
  // request left: OutcomeUnknown unless the socket never opened (or the connect probe failed, so it never tried).
  // `timeout`: an agent's call forwarded for a host runs under the host's execution limit, not this wire's 10 s.
  async callTool(name: string, args: Record<string, unknown>, handle: string | undefined, actor: string | undefined, signal?: AbortSignal, timeout?: number): Promise<CallToolResult> {
    const call = this.client.callTool({ name, arguments: withHandle(args, handle) }, { ...this.options(signal, timeout), ...(actor !== undefined ? { headers: { [ACTOR_HEADER]: actor } } : {}) });
    return this.reachable(call.catch(error => { throw this.signal.aborted ? error : outcome(error); }));
  }
}
