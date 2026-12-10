// The agent-facing grayboard tools a harness adapter (pi, omp, Claude Code)
// registers: the server's native tools/list (the committed snapshot before
// login, the live list after), calls forwarded with the session's handle,
// local attachments, and each session's instructions. Every `/mcp` request
// needs a bearer (src/server/mcp.ts), so before login the snapshot is all an
// adapter can register, and a call returns one error naming the login action.
import { SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError, type AuthProvider, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { z } from "zod";
import snapshot from "./native-tools.json" with { type: "json" };
import type { CallOutcome, Controller } from "./controller.js";
import type { Operation } from "./diagnostics.js";
import { AccessExpired, accessExpiry, same } from "./model.js";
import { ConnectProbeFailed, InsufficientScope, NativeWire, ServerUnreachable, Wire, type WireOptions } from "./wire.js";
import { HostedAttachments, type Caller } from "./attachments.js";
import { outputOf } from "./results.js";
import {
  ATTACHMENTS_PARAM, ATTACHMENT_GET_TOOL, DEFAULT_ATTACHMENT_LIMITS, attachRoots, publishedLimits,
  SendLanded, type AttachmentLimits,
} from "../../../src/shared/attachments.ts";
import { canonicalEndpoint } from "../../../src/shared/endpoint.ts";
import { GRAYBOARD_ALIAS_LOST_META } from "../../../src/shared/session_meta.ts";
import { principalInstructions, sessionCall, sessionInstructions, withoutSession, type SessionSource } from "./handles.js";

const NativeToolSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.looseObject({ type: z.literal("object"), properties: z.record(z.string(), z.unknown()).optional(), required: z.array(z.string()).optional() }),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
// One tool as the server lists it, reduced to what a host registers.
export type NativeTool = z.infer<typeof NativeToolSchema>;
// The Controller's tool hooks (beforeCall/afterCall): the server's bind,
// unbind and `unbound` results drive its stop/prepare exactly as in OpenCode.
export type CallHooks = Pick<Controller, "beforeCall" | "afterCall">;
export type ProxyOptions = {
  // The hosted MCP endpoint (`url`) and this harness's client.
  wire: WireOptions;
  // Each session's handle, the one a bind minted, and a refused handle's replacement (#1690 §9).
  sessions: SessionSource;
  // The name the harness suggests for a session, listed first in an unminted session's text (parity row 17).
  suggested?: (sessionID: string) => string | undefined;
  harness: string;      // "pi" | "omp" | "Claude Code", for the login error
  loginAction: string;  // how this harness signs in, e.g. "run /grayboard login"
  // The adapter's credential: token() is undefined (or throws AccessExpired)
  // until login; onUnauthorized runs once per 401, then the request is retried.
  auth: AuthProvider;
  hooks?: CallHooks;
  // A failure the call's result can't carry: an afterCall that threw
  // (`after`), or an upload a failed send couldn't release (it expires on its
  // own). Names from the diagnostics allowlist.
  report(operation: Extract<Operation, "after" | "release_upload">, error: unknown): void;
  // The tool list changed (a new native connection reached another server
  // version): the adapter re-registers.
  onTools?(tools: NativeTool[]): void;
  roots?: string[];                          // where attachments may come from and go, resolved as attachRoots() returns them; default attachRoots()
  env?: Record<string, string | undefined>;  // GRAYBOARD_ATTACHMENTS_DIR for attachment_get's default dir
};

export const ALWAYS_LOAD = "anthropic/alwaysLoad";
// omp extension tools default to "discoverable" (deferred behind search); an
// alwaysLoad tool (dm_inbox, dm_ack) must be "essential" there.
export const loadMode = (tool: NativeTool): "essential" | "discoverable" => tool._meta?.[ALWAYS_LOAD] === true ? "essential" : "discoverable";

// The fields a host registers, in a fixed order, so the snapshot and a live
// list compare equal.
export function nativeTool(tool: Tool): NativeTool {
  return NativeToolSchema.parse({ name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: tool.inputSchema, ...(tool._meta ? { _meta: tool._meta } : {}) });
}
export const snapshotTools = (): NativeTool[] => z.array(NativeToolSchema).parse(snapshot);

const ATTACHMENT_GET = NativeToolSchema.parse(ATTACHMENT_GET_TOOL);
// The tools a host registers: dm_send and board_post take local file paths
// (`attachments`) where the server takes uploaded ids, plus a local
// attachment_get, as server mode serves them.
// The proxy names the session itself, so no tool offers the model a `session` argument (#1690 §3).
export function hostTools(native: NativeTool[]): NativeTool[] {
  return [...native.map(withoutSessionArg).map(tool => tool.name === "dm_send" || tool.name === "board_post" ? withPaths(tool) : tool), ATTACHMENT_GET];
}
function withoutSessionArg(tool: NativeTool): NativeTool {
  const inputSchema = withoutSession(tool.inputSchema);
  return inputSchema === tool.inputSchema ? tool : { ...tool, inputSchema };
}
function withPaths(tool: NativeTool): NativeTool {
  const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).map(([key, value]) => key === "attachment_ids" ? ["attachments", ATTACHMENTS_PARAM] : [key, value]));
  const description = tool.description?.replace("attachment_ids?", "attachments?");
  return { ...tool, ...(description === undefined ? {} : { description }), inputSchema: { ...tool.inputSchema, properties } };
}

const text = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
// A tool result that reports `message` as an error, in every hosted adapter.
export const failure = (message: string): CallToolResult => ({ ...text(`error: ${message}`), isError: true });

// A forwarded call the server answered with isError: its uploads are released
// and its result returned as is.
class Refused extends Error {
  constructor(readonly result: CallToolResult) { super("tool call refused"); }
}
// A tool call its caller aborted (ToolProxy.call's `signal`).
export class CallAborted extends Error {
  constructor(options?: ErrorOptions) { super("aborted", options); this.name = "CallAborted"; }
}

// `work`, or CallAborted as soon as `signal` aborts. The work itself goes on
// (a shared connect other calls wait on); its later failure is theirs to see.
export function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    // Still observe the work: a connect this call opened and nobody else awaits
    // would otherwise reject unhandled (pi exits on that).
    work.then(undefined, () => {});
    return Promise.reject(new CallAborted());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new CallAborted());
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      value => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

// The wire classified the failure as the transport's (a closed connection, a
// network error, a gateway 502-504), not a request that ran out of time on a
// working connection, nor a failed connect probe (#1347), which says nothing of the pooled socket.
function broken(error: unknown): boolean {
  if (!(error instanceof ServerUnreachable)) return false;
  for (let e: unknown = error, depth = 0; e && depth < 8; e = e instanceof Error ? e.cause : undefined, depth++) {
    if (e instanceof ConnectProbeFailed || e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout) return false;
  }
  return true;
}

// One shared native connection and the forwarded calls in flight on it.
// `retired`: replaced by a newer one, so it closes once `users` reaches 0.
type Native = { ready: Promise<NativeWire>; users: number; retired: boolean; closed: boolean };

export class ToolProxy {
  private current: NativeTool[];
  // The shared native connection (no session of its own), opened lazily and
  // replaced after a transport failure, so each reconnect re-lists the tools.
  private native?: Native;
  private readonly instructionsBySession = new Map<string, Promise<string | undefined>>();
  // Every call and instructions fetch not yet settled, for retire().
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly closing = new AbortController();
  private readonly attachments: HostedAttachments;
  constructor(readonly options: ProxyOptions) {
    const resource = canonicalEndpoint(options.wire.url);
    if (!resource) throw new Error("Grayboard MCP URL must be canonical HTTPS (or HTTP loopback), without credentials, query or fragment");
    this.current = hostTools(snapshotTools());
    this.attachments = new HostedAttachments({
      resource, auth: options.auth, harness: options.harness, release: options.wire.client.version, update: options.wire.client.update, loginAction: options.loginAction,
      signal: this.closing.signal, roots: options.roots ?? attachRoots(), env: options.env, limits: signal => this.limits(signal),
      unreleased: (id, error) => options.report("release_upload", new Error(`couldn't release upload ${id} (it expires in an hour): ${error.message}`, { cause: error })),
    });
  }

  tools(): NativeTool[] { return this.current; }

  // A new native connection, which re-lists the tools: after login, or after
  // a credential change, which may also reach another account's instructions.
  // The server declares tools.listChanged false, so nothing else announces a
  // new list. Calls in flight on the old connection finish on it: closing it
  // under them would abort a write the server may have committed.
  async connect(): Promise<NativeTool[]> {
    this.release(this.native);
    this.instructionsBySession.clear();
    await this.open().ready;
    return this.current;
  }

  // `name` with `args` for raw session `sessionID`. The server's result comes
  // back verbatim (content, structuredContent, isError, _meta); a transport
  // failure throws the wire's classified error. A call that needs a new login
  // (signed out, expired, insufficient scope) returns one error naming it.
  // `signal` aborts the wait (it throws CallAborted), not the call: one the
  // server already took may still land. It ends the wait for the shared
  // connect, the server's answer and an upload or download at once; the
  // before/after hooks (the Controller's queue) and an aborted send's upload
  // releases still run first. It never closes the shared connection.
  call(name: string, args: Record<string, unknown>, sessionID: string, signal?: AbortSignal): Promise<CallToolResult> {
    return this.track(this.invoke(name, args, sessionID, signal));
  }

  // The server's instructions for this session (its native initialize
  // instructions, composed for the declared delivery), cached until a bind or
  // unbind result for it, forget(sessionID) or a new connection. Rejects with
  // AccessExpired when only a new login can fetch them.
  instructions(sessionID: string): Promise<string | undefined> {
    const cached = this.instructionsBySession.get(sessionID);
    if (cached) return cached;
    const fetched = this.track(this.fetchInstructions(sessionID));
    this.instructionsBySession.set(sessionID, fetched);
    fetched.catch(() => { if (this.instructionsBySession.get(sessionID) === fetched) this.instructionsBySession.delete(sessionID); });
    return fetched;
  }

  // Drops `sessionID`'s cached instructions: its binding changed outside a
  // bind or unbind result through this proxy (a rebind the host's Controller
  // made, a child's registration under its root).
  forget(sessionID: string) { this.instructionsBySession.delete(sessionID); }

  async close() {
    this.closing.abort();
    const native = this.native;
    this.native = undefined;
    if (native && !native.closed) { native.closed = true; await native.ready.then(wire => wire.close(), () => {}); }
  }

  // close() once every call and instructions fetch in flight has settled:
  // for a proxy its host replaced (a tools-only session that took delivery),
  // whose calls were made before the swap.
  async retire() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    await this.close();
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inflight.add(work);
    const settled = () => { this.inflight.delete(work); };
    work.then(settled, settled);
    return work;
  }

  private async invoke(name: string, args: Record<string, unknown>, sessionID: string, signal?: AbortSignal): Promise<CallToolResult> {
    if (signal?.aborted) throw new CallAborted();
    const signedOut = await this.signedOut();
    if (signedOut) return failure(signedOut.message);
    try { await this.options.hooks?.beforeCall({ sessionID, tool: name }); }
    catch (error) {
      const expired = this.loginNeeded(error);
      if (expired) return failure(expired.message);
      throw error;
    }
    let outcome: CallOutcome = { status: "error" }, lost = false;
    try {
      if (signal?.aborted) throw new CallAborted();
      const result = await sessionCall(this.options.sessions, sessionID, name, (handle, actor) => this.dispatch(name, args, { handle, actor }, signal), () => !!signal?.aborted);
      // Recorded before the abort check: a call that completed is recorded so
      // (afterCall, a lost hold's instructions) even when nobody reads it.
      lost = result._meta?.[GRAYBOARD_ALIAS_LOST_META] === true;
      if (!result.isError) outcome = { status: "completed", output: outputOf(result) };
      // An abort the dispatch turned into an error result (an attachment's) is still an abort.
      if (signal?.aborted) throw new CallAborted();
      return result;
    } catch (error) {
      // Before any classification: the SDK reports a caller's abort as a
      // request timeout, which would otherwise read as an outage.
      if (signal?.aborted) throw error instanceof CallAborted ? error : new CallAborted({ cause: error });
      const expired = this.loginNeeded(error);
      if (expired) return failure(expired.message);
      throw error;
    } finally {
      // A bind or unbind changes what the server's instructions say, and so does a hold the server took (#453).
      if (name === "bind" || name === "unbind" || lost) this.forget(sessionID);
      try { await this.options.hooks?.afterCall({ sessionID, tool: name, result: outcome }); }
      catch (error) { this.options.report("after", error); }
    }
  }

  // A session's instructions come from whoami naming its handle, on the shared connection (a connect names no
  // session, #1690 §3); a session with none gets the connect's principal text, its PASS_SESSION sentence replaced.
  private async fetchInstructions(sessionID: string): Promise<string | undefined> {
    const signedOut = await this.signedOut();
    if (signedOut) throw signedOut;
    try {
      const handle = await this.options.sessions.handle(sessionID, "whoami"), actor = this.options.sessions.actor(sessionID);
      const native = this.native ?? this.open();
      native.users++;
      try {
        const wire = await native.ready;
        return await sessionInstructions(wire, handle, actor, () => this.principalInstructions(sessionID, actor));
      } finally {
        if (--native.users === 0 && native.retired) this.shut(native);
      }
    } catch (error) {
      throw this.loginNeeded(error) ?? error;
    }
  }

  // An unminted session's text, on a subscriber connection of its own: only the subscriber whoami takes `suggested`.
  private async principalInstructions(sessionID: string, actor: string): Promise<string | undefined> {
    const wire = new Wire({ ...this.options.wire, actor }, this.options.auth, this.closing.signal);
    try {
      await wire.connect();
      return await principalInstructions(wire, this.options.suggested?.(sessionID));
    } finally { await wire.close().catch(() => {}); }
  }

  private async dispatch(name: string, args: Record<string, unknown>, as: Caller, signal?: AbortSignal): Promise<CallToolResult> {
    if (name === ATTACHMENT_GET_TOOL.name) return this.attachmentGet(args, as, signal);
    if ((name === "dm_send" || name === "board_post") && args.attachments !== undefined) return this.withUploads(name, args, as, signal);
    return this.forward(name, args, as, signal);
  }

  // Only a broken transport closes the shared connection at once, and only
  // while it is still the current one: a tool or JSON-RPC error, a request
  // timeout, a 429, a 401 or 403 leaves it to the other calls in flight on it,
  // which closing it would abort (a committed dm_send would then read as
  // unreachable). A connection connect() replaced closes after its last call.
  // The connect is shared, so a call's abort ends only its own request.
  private async forward(name: string, args: Record<string, unknown>, as: Caller, signal?: AbortSignal): Promise<CallToolResult> {
    if (signal?.aborted) throw new CallAborted();
    const native = this.native ?? this.open();
    native.users++;
    try {
      // A connect still in flight (connect timeouts, 429 backoff) is shared, so
      // an abort stops only this call's wait for it.
      const wire = await unlessAborted(native.ready, signal);
      try { return await wire.callTool(name, args, as.handle, as.actor, signal); }
      catch (error) {
        if (!signal?.aborted && broken(error)) this.drop(native);
        throw error;
      }
    } finally {
      if (--native.users === 0 && native.retired) this.shut(native);
    }
  }

  // The server's attachment caps, published as a capability of the shared
  // connection; a server older than #430 publishes none, and gets the
  // shared defaults its own config also starts from.
  private async limits(signal?: AbortSignal): Promise<AttachmentLimits> {
    if (signal?.aborted) throw new CallAborted();
    const wire = await unlessAborted((this.native ?? this.open()).ready, signal);
    return publishedLimits(wire.client.getServerCapabilities()?.experimental) ?? DEFAULT_ATTACHMENT_LIMITS;
  }

  // Reads and checks the files an agent named (all before any is sent), then
  // uploads them for this session and calls the tool with their ids.
  private async withUploads(name: string, args: Record<string, unknown>, as: Caller, signal?: AbortSignal): Promise<CallToolResult> {
    const { attachments, ...rest } = args;
    try {
      return await this.attachments.send(attachments, as, async ids => {
        const result = await this.forward(name, ids.length ? { ...rest, attachment_ids: ids } : rest, as, signal);
        if (result.isError) throw new Refused(result);
        return result;
      }, signal);
    } catch (error) {
      if (error instanceof Refused) return error.result;
      if (error instanceof SendLanded) return text({ sent: true, attachment_ids: error.attachments, note: error.message });
      if (this.transportFailure(error)) throw error;
      return failure((error as Error).message);
    }
  }

  // attachment_get(id, dir?): saves under the same roots and default
  // directory as server mode, after checking the server's sha256.
  private async attachmentGet(args: Record<string, unknown>, as: Caller, signal?: AbortSignal): Promise<CallToolResult> {
    try {
      return text(await this.attachments.get(args, as, signal));
    } catch (error) {
      if (this.transportFailure(error)) throw error;
      return failure((error as Error).message);
    }
  }


  private open(): Native {
    const native: Native = { ready: this.listed(new NativeWire(this.options.wire, this.options.auth, this.closing.signal), () => this.native === native), users: 0, retired: false, closed: false };
    this.native = native;
    return native;
  }

  // Connects and re-lists: a new connection may reach another server version.
  // Only the current connection's list replaces the tools.
  private async listed(wire: NativeWire, current: () => boolean): Promise<NativeWire> {
    try {
      await wire.connect();
      const listed = hostTools((await wire.listTools()).map(nativeTool));
      if (current() && !same(listed, this.current)) {
        this.current = listed;
        this.options.onTools?.(listed);
      }
      return wire;
    } catch (error) {
      if (current()) this.native = undefined;
      await wire.close().catch(() => {});
      throw error;
    }
  }

  // A broken connection: closed now, with whatever is in flight on it.
  private drop(native: Native) {
    if (this.native !== native) return;
    this.native = undefined;
    this.shut(native);
  }

  // A replaced connection: no new calls, closed once its calls settle.
  private release(native: Native | undefined) {
    if (!native) return;
    if (this.native === native) this.native = undefined;
    native.retired = true;
    if (native.users === 0) this.shut(native);
  }

  private shut(native: Native) {
    if (native.closed) return;
    native.closed = true;
    void native.ready.then(wire => wire.close(), () => {});
  }

  private async signedOut(): Promise<AccessExpired | undefined> {
    try {
      return await this.options.auth.token() ? undefined : new AccessExpired(this.options.harness, this.options.loginAction, "login_required");
    } catch (error) {
      const expired = accessExpiry(error);
      if (expired) return expired;
      throw error;
    }
  }

  // Only a new sign-in restores these: the credential's own AccessExpired, the
  // wire's InsufficientScope (403 insufficient_scope, never a refresh), or a
  // 401 the transport's onUnauthorized retry didn't fix (SdkHttpError 401, or
  // the SDK's UnauthorizedError for a credential without onUnauthorized).
  private loginNeeded(error: unknown): AccessExpired | undefined {
    const cause = signOutCause(error);
    return cause === undefined || cause instanceof AccessExpired ? cause : new AccessExpired(this.options.harness, this.options.loginAction, cause);
  }

  private transportFailure(error: unknown): boolean {
    return error instanceof ServerUnreachable || !!this.loginNeeded(error);
  }
}

// Why only a new login can make `error`'s request succeed, from its cause
// chain, or undefined when a login wouldn't help: an AccessExpired as thrown,
// else the reason one would carry.
export function signOutCause(error: unknown): AccessExpired | "login_required" | "expired" | undefined {
  for (let e = error, depth = 0; e && depth < 8; e = e instanceof Error ? e.cause : undefined, depth++) {
    if (e instanceof AccessExpired) return e;
    if (e instanceof InsufficientScope) return "login_required";
    if (e instanceof UnauthorizedError || e instanceof SdkHttpError && e.status === 401) return "expired";
  }
  return undefined;
}
