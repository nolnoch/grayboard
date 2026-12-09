// The session handles a host holds (#1690 §2): a root's, and each registered child's with the root handle it was
// registered under. Kept in the root's KeyValueStorage, read on every get: a tools-only process sees the delivery
// holder's rebind. A drop compares first, so a concurrent rebind's new handle survives a stale drop.
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { Delivery, KeyValueStorage, SessionFacts } from "./port.js";
import { SessionEnded, type NativeWire, type Wire } from "./wire.js";
import { outputOf } from "./results.js";
import { HANDLE_LINE, PASS_SESSION } from "../../../src/shared/session_meta.ts";

const HANDLE = /^gbs_[A-Za-z0-9_-]{43}$/;
export type ChildHandle = { handle: string; id: string; root: string };

export class Handles {
  constructor(private readonly storage: KeyValueStorage) {}
  async get(id: string): Promise<string | undefined> {
    const value = await this.storage.get(`handle:${id}`);
    return typeof value === "string" && HANDLE.test(value) ? value : undefined;
  }
  async set(id: string, handle: string): Promise<void> { await this.storage.set(`handle:${id}`, handle); }
  async drop(id: string, handle: string): Promise<void> {
    if (await this.get(id) === handle) await this.storage.set(`handle:${id}`, undefined);
  }
  async child(id: string): Promise<ChildHandle | undefined> {
    const value = await this.storage.get(`child:${id}`) as Partial<ChildHandle> | undefined;
    return value && typeof value === "object" && typeof value.handle === "string" && HANDLE.test(value.handle) && typeof value.id === "string" && typeof value.root === "string" && HANDLE.test(value.root)
      ? { handle: value.handle, id: value.id, root: value.root } : undefined;
  }
  async setChild(id: string, child: ChildHandle): Promise<void> { await this.storage.set(`child:${id}`, child); }
  async dropChild(id: string, handle: string): Promise<void> {
    if ((await this.child(id))?.handle === handle) await this.storage.set(`child:${id}`, undefined);
  }
}

// Where a tool proxy gets a session's handle (#1690 §9): the Controller for a push session, a Handles-backed source
// for a tools-only one. `handle`: the handle a call sends (undefined: none minted, or a child whose root has none);
// a child's registers first. `minted`: a bind the proxy forwarded minted `handle`. `recover`: `handle` was refused as
// ended or unknown; the handle to retry with once, else undefined.
export interface SessionSource {
  handle(sessionID: string, tool: string): Promise<string | undefined>;
  minted(sessionID: string, handle: string): Promise<void>;
  recover(sessionID: string, handle: string): Promise<string | undefined>;
}

// One tool call under a session's handle (#1690 §9), for every first-party adapter's forwarding path: the handle the
// source names; a handle the server ended or doesn't know is recovered once and the call sent again (a second
// refusal is the call's answer; a call with nothing to recover is sent again as the session resolves now); a bind or session_register that minted one hands it to the source, and the result
// is redacted so the model never sees it (§7). `stopped`: the caller's abort, after which nothing is retried.
// A session's binds run one at a time: two sent at once from an unbound session would each mint a server session,
// and the first, overwritten in the store, would hold its name with no harness behind it. The later bind goes under
// the handle the earlier one minted.
export function sessionCall(sessions: SessionSource, sessionID: string, tool: string, dispatch: (handle: string | undefined) => Promise<CallToolResult>, stopped: () => boolean = () => false): Promise<CallToolResult> {
  if (tool !== "bind") return forward(sessions, sessionID, tool, dispatch, stopped);
  let queues = binding.get(sessions);
  if (!queues) binding.set(sessions, queues = new Map());
  const prior = queues.get(sessionID) ?? Promise.resolve();
  const run = prior.then(() => forward(sessions, sessionID, tool, dispatch, stopped));
  const settled = run.then(() => {}, () => {});
  queues.set(sessionID, settled);
  void settled.then(() => { if (queues.get(sessionID) === settled) queues.delete(sessionID); });
  return run;
}
const binding = new WeakMap<SessionSource, Map<string, Promise<void>>>();
async function forward(sessions: SessionSource, sessionID: string, tool: string, dispatch: (handle: string | undefined) => Promise<CallToolResult>, stopped: () => boolean): Promise<CallToolResult> {
  let handle = await sessions.handle(sessionID, tool);
  let result = await dispatch(handle);
  const code = result.isError ? (result.structuredContent as { code?: unknown } | undefined)?.code : undefined;
  if (handle && (code === "session_ended" || code === "session_unknown") && !stopped()) {
    const next = await sessions.recover(sessionID, handle);
    if (next) { handle = next; result = await dispatch(handle); }
    // Nothing to rebind left the dead handle dropped: the call is sent once more under what the session now resolves
    // to. A root's bind mints a new session, a child's call goes under its root's current handle (or is refused
    // there), and an unbound root's call goes as the principal: whoami and the unbound reads answer, the rest are
    // refused `unbound`. A refused call committed nothing, so the resend can't repeat a write.
    else {
      const now = await sessions.handle(sessionID, tool);
      if (now !== handle) { handle = now; result = await dispatch(handle); }
    }
  }
  const minted = (tool === "bind" || tool === "session_register") && !result.isError ? (result.structuredContent as { session?: unknown } | undefined)?.session : undefined;
  if (typeof minted !== "string") return result;
  await sessions.minted(sessionID, minted);
  return redacted(result);
}
export function redacted(result: CallToolResult): CallToolResult {
  const structured = result.structuredContent as Record<string, unknown> | undefined;
  const { session: _, ...kept } = structured ?? {};
  return {
    ...result,
    content: result.content.map(c => c.type === "text" ? { ...c, text: c.text.replace(HANDLE_LINE, "") } : c),
    ...(structured ? { structuredContent: kept } : {}),
  };
}
// A session's server instructions (#1690 §3) over a connection that names no session: whoami's under its handle; with
// none, the principal's text, whose PASS_SESSION sentence becomes BIND_SENTENCE (the adapter passes the session, so
// the model never hears to). Undefined when whoami refuses.
export const BIND_SENTENCE = "Call bind with a task name to send and receive.";
// `principal`: an unminted session's text, a subscriber wire naming no session (`principalInstructions`), since the
// native connect's text can't carry the harness's suggested name (parity row 17).
export async function sessionInstructions(wire: NativeWire, handle: string | undefined, principal: () => Promise<string | undefined>): Promise<string | undefined> {
  if (!handle) return (await principal())?.replace(PASS_SESSION, BIND_SENTENCE);
  const result = await wire.callTool("whoami", {}, handle);
  const instructions = result.isError ? undefined : (outputOf(result) as { instructions?: unknown } | undefined)?.instructions;
  return typeof instructions === "string" ? instructions : undefined;
}
// The subscriber's principal whoami on `wire` (connected, naming no session): the connect text with `suggested`
// offered first among the candidates.
export async function principalInstructions(wire: Wire, suggested: string | undefined): Promise<string | undefined> {
  const instructions = (await wire.call("whoami", suggested ? { suggested } : {}) as { instructions?: unknown }).instructions;
  return typeof instructions === "string" ? instructions : undefined;
}
// A tool's input schema without the `session` argument: the adapter names the session, never the model (§3).
export function withoutSession<S extends { properties?: Record<string, unknown>; required?: string[] }>(schema: S): S {
  if (!schema.properties || !("session" in schema.properties)) return schema;
  const { session: _, ...properties } = schema.properties;
  const required = schema.required?.filter(name => name !== "session");
  return { ...schema, properties, ...(required ? { required } : {}) };
}

// session_update (#1690 §3): a session's model and effort, and a root's launcher flag and delivery, sent over a wire
// carrying its handle when they differ from what this process last sent for that handle. A refusal never fails the
// call it rides: `failed` hears it and the next sync sends again. SessionEnded is rethrown: the caller recovers.
export type FactsSource = { facts?(sessionID: string): SessionFacts | undefined; launcher?: true; delivery?: Delivery };
const SENT = 1024;
export class FactsSync {
  private readonly sent = new Map<string, string>();
  constructor(private readonly source: FactsSource, private readonly failed: (error: unknown) => void) {}
  async sync(sessionID: string, wire: Wire, root: boolean): Promise<void> {
    const handle = wire.handle;
    if (!handle) return;
    const update = this.update(sessionID, root);
    if (!this.due(handle, update)) return;
    try { await wire.call("session_update", update); }
    catch (error) { if (error instanceof SessionEnded) throw error; this.failed(error); return; }
    this.sent.set(handle, JSON.stringify(update));
    if (this.sent.size > SENT) this.sent.delete(this.sent.keys().next().value!);
  }
  // Whether `sessionID`'s facts differ from what `handle` last sent, without a wire: a caller that must open one
  // to sync asks first.
  pending(sessionID: string, handle: string, root: boolean): boolean { return this.due(handle, this.update(sessionID, root)); }
  private update(sessionID: string, root: boolean) {
    const facts = this.source.facts?.(sessionID);
    return {
      ...(facts?.model !== undefined ? { model: facts.model ?? "" } : {}),
      ...(facts?.effort !== undefined ? { effort: facts.effort ?? "" } : {}),
      ...(root && this.source.launcher ? { launcher: true } : {}),
      ...(root && this.source.delivery ? { delivery: this.source.delivery } : {}),
    };
  }
  private due(handle: string, update: object): boolean {
    const key = JSON.stringify(update);
    return key !== "{}" && this.sent.get(handle) !== key;
  }
}
