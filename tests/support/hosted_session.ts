// A hosted MCP session over HTTP, as a built-in hosted client runs one
// (#282): hosted-core's own wire (adapters/hosted-core/src/wire.ts), a
// NativeWire for the agent's tools and instructions and a subscriber Wire
// for the delivery lease and inbox. The session is the one its first bind
// minted (#1690 §2): every tool call on either wire passes the handle bind
// returned as `session`, and the attachment routes send it in
// X-Grayboard-Session. Deliveries are the lease's inbox items, read by
// polling grayboard://inbox.
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { LeaseUnavailable, NativeWire, SubscriberError, Wire, type WireOptions } from "../../adapters/hosted-core/src/wire.ts";
import type { DeliveryEvent } from "../../src/server/application.ts";
import type { PendingDelivery } from "../../src/server/delivery.ts";
import { until } from "./until.ts";
import { RELEASE } from "../../src/shared/release.ts";
import { RELEASE_HEADER } from "../../src/shared/http.ts";

export const HOSTED_CLIENT = "grayboard-pi";
export const HOSTED_SCOPES = ["grayboard:tools", "grayboard:delivery"];

// The token is HOSTED_CLIENT's (a built-in client, so it may declare a
// launcher), with HOSTED_SCOPES. After the bind that mints the session, the
// driver reports its delivery and, with `launcher`, its launcher flag through
// the subscriber's session_update (#1690 §3), as a hosted client does.
// sessionId: the harness's raw session ID, a label the wires never send
// (random by default). create: bind's create (default true). receipt: "auto"
// receipts every item next()/none() read, as a harness does once it has
// delivered them; "manual" leaves that to receipt(). delivery: whether the
// session receives (default true): it declares push delivery, its client name
// the source, and opens a lease whenever it binds (an unbound session can't
// hold one); false declares none and opens none. context: false opens the
// lease as Claude Code's plugin does (a host without context-only admission:
// non-waking items wait, #854).
export type HostedOptions = {
  sessionId?: string;
  create?: boolean;
  receipt?: "auto" | "manual";
  delivery?: boolean;
  context?: false;
  // Each request's bearer token, read per request (a launcher that mints run tokens, #270); default the constructor's.
  token?: () => Promise<string>;
  // The MCP client info name its wires declare, and its delivery's source; default HOSTED_CLIENT (a service session's harness label reads it, #1298).
  clientName?: string;
  // Whether the minted session declares a launcher (BUS_LAUNCHER=1, #473); default false.
  launcher?: true;
  // The agent every request names in X-Grayboard-Actor (#1691 §7), as hosted-core's harness session does; default none.
  actor?: string;
  // The grayboard release its wires and byte requests declare in Grayboard-Release (#1735); default this tree's RELEASE.
  release?: string;
};

// One item of the lease's inbox: { id, actionable, event } and the lease
// stamp it was issued under.
export type InboxItem = PendingDelivery;

// A native tool's refusal. code, known and holder come from the result's
// structured content or its JSON text; a board or DM tool's refusal carries
// only its message (`error: …`), so code is unset there.
export class HostedToolError extends Error {
  readonly code?: string;
  readonly known?: string[];
  readonly holder?: string;
  constructor(readonly tool: string, readonly result: CallToolResult) {
    const text = textOf(result) ?? "";
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {}
    const structured = result.structuredContent;
    const fields: Record<string, unknown> = { ...json, ...(structured && typeof structured === "object" ? structured : {}) };
    super(typeof fields.message === "string" ? fields.message : text.replace(/^error: /, ""));
    this.name = "HostedToolError";
    if (typeof fields.code === "string") this.code = fields.code;
    if (Array.isArray(fields.known)) this.known = fields.known.filter((k: unknown): k is string => typeof k === "string");
    if (typeof fields.holder === "string") this.holder = fields.holder;
  }
}

function textOf(result: CallToolResult): string | undefined {
  const first = result.content?.find((c) => c.type === "text");
  return first?.type === "text" ? first.text : undefined;
}

// What a delivery_open or delivery_renew answers that the driver keeps.
function leaseOf(value: unknown): { capability: string; expiresAt: number } {
  if (value && typeof value === "object" && "capability" in value && typeof value.capability === "string" && "expiresAt" in value && typeof value.expiresAt === "number") {
    return { capability: value.capability, expiresAt: value.expiresAt };
  }
  throw new Error(`not a delivery lease: ${JSON.stringify(value)}`);
}

export class HostedSession {
  // The harness's raw session ID: a label only (#1690 §3: no wire sends it).
  readonly sessionId: string;
  // The session's handle and public ID, from the bind that minted it; unset until then.
  handle?: string;
  id?: string;
  readonly native: NativeWire;
  readonly subscriber: Wire;
  // Both wires' options: the attachment routes and the delivery declaration read them.
  private readonly wireOptions: WireOptions;
  private readonly abort = new AbortController();
  private lease?: { capability: string; expiresAt: number; ttl: number };
  // Items read and not yet taken by next(), oldest first; every ID read under
  // the current lease, so an item still in the inbox is buffered once. A bind
  // keeps only the buffered IDs: an item the new lease shows again is read
  // again (an item ID is not lease-stamped), as a harness rebuilds its view on
  // a new lease.
  private buffer: InboxItem[] = [];
  private seen = new Set<string>();
  private closing?: Promise<void>;

  constructor(
    url: string,
    readonly token: string,
    // The name to bind at connect; null stays unbound (reads only).
    private readonly identity: string | null,
    private readonly opts: HostedOptions = {},
  ) {
    const client = opts.clientName ?? HOSTED_CLIENT;
    this.sessionId = opts.sessionId ?? `test-${randomBytes(8).toString("hex")}`;
    const options: WireOptions = { url, client: { name: client, version: opts.release ?? RELEASE } };
    const auth = { token: opts.token ?? (async () => token) };
    this.wireOptions = options;
    this.native = new NativeWire(options, auth, this.abort.signal);
    // The subscriber wire names the actor on every request; the native one per call, as hosted-core's shared one does.
    this.subscriber = new Wire({ ...options, ...(opts.actor !== undefined ? { actor: opts.actor } : {}) }, auth, this.abort.signal);
  }

  private get label(): string {
    return this.identity ?? this.sessionId;
  }

  // Both roles connected, the identity bound unless it's null, and its
  // lease open.
  async connect(): Promise<{ whoami: unknown; bind?: unknown }> {
    await Promise.all([this.native.connect(), this.subscriber.connect()]);
    const bind = this.identity === null ? undefined : await this.bind(this.identity);
    return { whoami: await this.call("whoami"), ...(bind === undefined ? {} : { bind }) };
  }

  // A native tool's result untouched: content, structuredContent, isError, _meta.
  callRaw(tool: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    const { session, rest } = this.withSession(args);
    return this.native.callTool(tool, rest, session, this.opts.actor);
  }

  // A subscriber tool's answer, the session's handle passed as `session`.
  subscriberCall(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const { session, rest } = this.withSession(args);
    // The wire sends its own handle as `session`: this call's, read per call (a test may set `handle`).
    this.subscriber.handle = session;
    return this.subscriber.call(tool, rest);
  }

  // The `session` a call passes: the caller's own (any value, a malformed one included), else this session's handle.
  private withSession(args: Record<string, unknown>): { session: string | undefined; rest: Record<string, unknown> } {
    const { session, ...rest } = args;
    return { session: "session" in args ? session as string | undefined : this.handle, rest };
  }

  // A native tool's result: its structured content, else its text parsed as
  // JSON (or the text itself when it isn't JSON). A refusal rejects with
  // HostedToolError. T is the shape the caller expects; nothing checks it.
  async call<T = unknown>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.callRaw(tool, args);
    if (result.isError) throw new HostedToolError(tool, result);
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    const text = textOf(result);
    if (text === undefined) throw new Error(`${this.label}: ${tool} answered no text`);
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  // The server's connect instructions, from the native initialize: the principal's, before any session.
  instructions(): string | undefined {
    return this.native.instructions();
  }

  // The session's own instructions as they stand now (#1690 §3): native
  // whoami {session}'s `instructions`, worded from its binding, delivery and
  // lease at this moment, as a harness reads them on a resume. Unminted, the
  // connect text.
  async instructionsNow(): Promise<string | undefined> {
    if (this.handle === undefined) return this.instructions();
    const { instructions } = await this.call<{ instructions?: string }>("whoami");
    return instructions;
  }

  // The hosted attachment routes (src/server/mcp-attachments.ts), as
  // hosted-core's proxy calls them: the session in X-Grayboard-Session, the
  // server acting as its bound name. upload answers the attachment's id.
  async upload(filename: string, data: Uint8Array<ArrayBuffer> | string): Promise<number> {
    const r = await this.attachment("POST", `?filename=${encodeURIComponent(filename)}`, typeof data === "string" ? new TextEncoder().encode(data) : data);
    const stored: unknown = await r.json();
    if (stored && typeof stored === "object" && "id" in stored && typeof stored.id === "number") return stored.id;
    throw new Error(`${this.label}: the attachment upload answered ${JSON.stringify(stored)}`);
  }

  async download(id: number): Promise<Uint8Array> {
    return new Uint8Array(await (await this.attachment("GET", `/${id}`)).arrayBuffer());
  }

  // An unsent upload withdrawn, as hosted-core's proxy releases a refused send's files.
  async release(id: number): Promise<void> {
    await (await this.attachment("DELETE", `/${id}`)).body?.cancel();
  }

  // An upload's answer as it came, refusals included: its status and JSON body.
  async uploadRaw(filename: string, data: Uint8Array<ArrayBuffer> | string): Promise<{ status: number; body: Record<string, any> }> {
    const r = await this.attachmentRaw("POST", `?filename=${encodeURIComponent(filename)}`, typeof data === "string" ? new TextEncoder().encode(data) : data);
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  }

  // One request to the hosted attachment routes, its response unchecked. `path`
  // follows `<url>/attachments`: `?filename=…` or `/<id>`.
  attachmentRaw(method: "POST" | "GET" | "DELETE", path: string, body?: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>): Promise<Response> {
    const headers = new Headers({ Authorization: `Bearer ${this.token}`, ...(this.handle === undefined ? {} : { "X-Grayboard-Session": this.handle }), ...(this.opts.actor === undefined ? {} : { "X-Grayboard-Actor": this.opts.actor }), [RELEASE_HEADER]: this.wireOptions.client.version });
    if (body) headers.set("Content-Type", "application/octet-stream");
    return fetch(`${this.wireOptions.url}/attachments${path}`, { method, headers, ...(body ? { body } : {}) });
  }

  private async attachment(method: "POST" | "GET" | "DELETE", path: string, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
    const r = await this.attachmentRaw(method, path, body);
    if (!r.ok) throw new Error(`${this.label}: ${method} attachments${path} answered ${r.status}: ${await r.text()}`);
    return r;
  }

  // The agent's bind tool: the first mints the session and keeps its handle
  // and ID. A bind closes any open lease (its bind_gen changes); like a
  // hosted client, the session then opens a new one.
  async bind(name: string, { create = this.opts.create ?? true }: { create?: boolean } = {}): Promise<unknown> {
    this.dropLease();
    const result = await this.call<{ session?: string; id?: string }>("bind", { name, create });
    await this.minted(result);
    await this.reopen();
    return result;
  }

  // A bind's answer that minted a session: its handle and ID are this
  // session's from now on, and it declares its delivery and launcher flag.
  async minted(result: unknown): Promise<void> {
    if (!result || typeof result !== "object") return;
    const { session, id } = result as { session?: unknown; id?: unknown };
    if (typeof session !== "string" || typeof id !== "string") return;
    this.handle = session;
    this.id = id;
    const declared = { ...(this.opts.delivery ?? true ? { delivery: { mode: "push", source: this.wireOptions.client.name } } : {}), ...(this.opts.launcher ? { launcher: true } : {}) };
    if (Object.keys(declared).length) await this.subscriberCall("session_update", declared);
  }

  // After a bind or unbind made outside bind() (a raw tool call) that leaves
  // holds: the server closed the lease, and a hosted client opens a new one.
  async reopen(): Promise<void> {
    this.dropLease();
    if (this.opts.delivery ?? true) {
      const lease = leaseOf(await this.subscriberCall("delivery_open", this.opts.context === false ? { context: false } : {}));
      this.subscriber.capability = lease.capability;
      this.lease = { ...lease, ttl: lease.expiresAt - Date.now() };
    }
  }

  private dropLease(): void {
    this.lease = undefined;
    this.subscriber.capability = undefined;
    this.seen = new Set(this.buffer.map((item) => item.id));
  }

  // session_end: ends this ownership, its lease and its name with it.
  async end(): Promise<void> {
    await this.subscriberCall("session_end");
    this.lease = undefined;
    this.subscriber.capability = undefined;
  }

  // The lease's wake-ups, as a hosted client listens for them: the
  // subscriber's subscriptions/listen on grayboard://inbox, and a count of
  // the notifications/resources/updated it receives (the server's
  // delivery.changed, sent when an item reaches the lease). close() ends
  // the listen.
  async watch(): Promise<{ hints: () => number; close: () => Promise<void> }> {
    if (!this.lease) throw new Error(`${this.label}: no delivery lease (unbound, or delivery: false)`);
    let hints = 0;
    this.subscriber.client.setNotificationHandler("notifications/resources/updated", (n) => {
      if (n.params.uri === "grayboard://inbox") hints++;
    });
    const subscription = await this.subscriber.listen();
    return { hints: () => hints, close: () => subscription.close() };
  }

  // The lease's inbox as it stands: a read, which acknowledges nothing.
  async inbox(): Promise<InboxItem[]> {
    if (!this.lease) throw new Error(`${this.label}: no delivery lease (unbound, or delivery: false)`);
    // Renewed past half its TTL, as a hosted client keeps it.
    if (this.lease.expiresAt - Date.now() < this.lease.ttl / 2) {
      this.lease = { ...this.lease, expiresAt: leaseOf(await this.subscriberCall("delivery_renew")).expiresAt };
    }
    const read = await this.subscriber.read("grayboard://inbox");
    if (!read || typeof read !== "object" || !("items" in read) || !Array.isArray(read.items)) throw new Error(`${this.label}: the inbox read answered ${JSON.stringify(read)}`);
    // The server's PendingDelivery[] (src/server/delivery.ts), as JSON.
    const items: InboxItem[] = read.items;
    return items;
  }

  async receipt(ids: string[]): Promise<void> {
    await this.subscriberCall("delivery_receipt", { ids });
  }

  // One inbox read: new items are buffered (and receipted, in auto mode).
  private async poll(): Promise<void> {
    if (this.closing) throw new Error(`${this.label}: closed`);
    const fresh = (await this.inbox()).filter((item) => !this.seen.has(item.id));
    for (const item of fresh) {
      this.seen.add(item.id);
      this.buffer.push(item);
    }
    if ((this.opts.receipt ?? "auto") === "auto" && fresh.length) await this.receipt(fresh.map((item) => item.id));
  }

  private take(pred: (e: DeliveryEvent) => boolean): InboxItem | undefined {
    const i = this.buffer.findIndex((item) => pred(item.event));
    return i < 0 ? undefined : this.buffer.splice(i, 1)[0];
  }

  // The first item whose event matches pred: one already read, or one the
  // inbox shows within ms.
  next<T extends DeliveryEvent>(pred: (e: DeliveryEvent) => e is T, ms?: number): Promise<InboxItem & { event: T }>;
  next(pred: (e: DeliveryEvent) => boolean, ms?: number): Promise<InboxItem>;
  async next(pred: (e: DeliveryEvent) => boolean, ms = 1000): Promise<InboxItem> {
    return this.take(pred) ?? until(async () => {
      await this.poll();
      return this.take(pred);
    }, ms, `${this.label}: an inbox item matching ${pred}`);
  }

  // No item whose event matches pred has been read, or shows within ms.
  async none(pred: (e: DeliveryEvent) => boolean, ms = 150): Promise<void> {
    const end = Date.now() + ms;
    await until(async () => {
      await this.poll();
      expect(this.buffer.filter((item) => pred(item.event))).toEqual([]);
      return Date.now() >= end;
    }, ms + 5000, `${this.label}: no inbox item matching ${pred} for ${ms} ms`);
  }

  // delivery_release when a lease is open (ending the ownership and freeing
  // its name), then both wires close. Idempotent.
  close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        // A lease the server already closed (a rebind, an end) has nothing to release, nor has an ended session.
        if (this.lease) await this.subscriberCall("delivery_release").catch((e) => { if (!(e instanceof LeaseUnavailable) && !(e instanceof SubscriberError && (e.code === "session_ended" || e.code === "session_unknown"))) throw e; });
      } finally {
        this.lease = undefined;
        await Promise.all([this.native.close(), this.subscriber.close()]);
        this.abort.abort();
      }
    })();
    return this.closing;
  }

  // The client gone mid-call, as a harness that dies: every in-flight
  // request aborted and both wires closed, with no release. Its ownership
  // and lease stay the server's to expire or a re-attach to take.
  drop(): Promise<void> {
    this.closing ??= (async () => {
      this.abort.abort();
      this.lease = undefined;
      await Promise.allSettled([this.native.close(), this.subscriber.close()]);
    })();
    return this.closing;
  }
}
