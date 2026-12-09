// A hosted MCP session as a release before 4.0.0 served one (before #1690): every request names its session by a raw
// source ID in `_meta`, beside the client's push delivery declaration; bind mints no handle and no call passes
// `session`; the subscriber role (X-Grayboard-Client) holds the delivery lease (X-Grayboard-Lease). This tree's
// HostedSession speaks only 4.0.0's protocol, so a test that writes a database through a release server drives it
// with this one. The two `_meta` keys are the release's: this tree no longer reads either.
import { Client, StreamableHTTPClientTransport, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { randomBytes } from "node:crypto";
import type { PendingDelivery } from "../../src/server/delivery.ts";

const SESSION_META = "io.github.nolnoch.grayboard/sessionID";
const DELIVERY_META = "io.github.nolnoch.grayboard/delivery";
const CLIENT = "grayboard-pi";

function textOf(result: CallToolResult): string | undefined {
  const first = result.content?.find((c) => c.type === "text");
  return first?.type === "text" ? first.text : undefined;
}

export class ReleaseHostedSession {
  // The raw source ID every request carries in `_meta`: the release's name for this session.
  readonly sessionId = `release-${randomBytes(8).toString("hex")}`;
  private readonly native = new Client({ name: CLIENT, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  private readonly subscriber = new Client({ name: CLIENT, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  private readonly abort = new AbortController();
  private capability?: string;
  private closing?: Promise<void>;

  // `url`: the release server's MCP endpoint. `identity`: the name connect binds.
  constructor(readonly url: string, readonly token: string, private readonly identity: string) {}

  private transport(role?: "subscriber"): StreamableHTTPClientTransport {
    return new StreamableHTTPClientTransport(new URL(this.url), {
      fetch: async (input, init) => {
        let request = new Request(input, init);
        if (request.method === "POST") {
          const body = await request.clone().json() as { params?: Record<string, unknown> };
          body.params = { ...body.params, _meta: { ...(body.params?._meta as object | undefined), [SESSION_META]: this.sessionId, [DELIVERY_META]: { mode: "push", source: CLIENT } } };
          request = new Request(request, { body: JSON.stringify(body) });
        }
        request.headers.set("Authorization", `Bearer ${this.token}`);
        if (role) request.headers.set("X-Grayboard-Client", role);
        if (role && this.capability) request.headers.set("X-Grayboard-Lease", this.capability);
        return fetch(request, { signal: this.abort.signal });
      },
    });
  }

  // Both roles connected, the identity bound and the session's lease open, as a release's hosted client starts.
  async connect(): Promise<void> {
    await Promise.all([this.native.connect(this.transport()), this.subscriber.connect(this.transport("subscriber"))]);
    await this.call("bind", { name: this.identity, create: true });
    const lease = await this.subscriberCall("delivery_open") as { capability?: unknown };
    if (typeof lease?.capability !== "string") throw new Error(`${this.identity}: delivery_open answered ${JSON.stringify(lease)}`);
    this.capability = lease.capability;
  }

  // A native tool's result: its structured content, else its text as JSON (or the text itself). A refusal throws.
  async call(tool: string, args: Record<string, unknown> = {}): Promise<any> {
    const result = await this.native.callTool({ name: tool, arguments: args }) as CallToolResult;
    const text = textOf(result);
    if (result.isError) throw new Error(`${this.identity}: ${tool} refused: ${text ?? JSON.stringify(result)}`);
    if (result.structuredContent !== undefined) return result.structuredContent;
    if (text === undefined) throw new Error(`${this.identity}: ${tool} answered no text`);
    try { return JSON.parse(text); } catch { return text; }
  }

  async listTools(): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.native.listTools(cursor === undefined ? {} : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  private async subscriberCall(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const result = await this.subscriber.callTool({ name: tool, arguments: args }) as CallToolResult;
    if (result.isError) throw new Error(`${this.identity}: ${tool} refused: ${JSON.stringify(result.structuredContent ?? result.content)}`);
    return result.structuredContent ?? JSON.parse(textOf(result) ?? "null");
  }

  // The lease's inbox as it stands: a read, which acknowledges nothing.
  async inbox(): Promise<PendingDelivery[]> {
    const read = await this.subscriber.readResource({ uri: "grayboard://inbox" });
    const first = read.contents[0];
    const parsed: unknown = first && "text" in first ? JSON.parse(first.text) : undefined;
    if (!parsed || typeof parsed !== "object" || !("items" in parsed) || !Array.isArray(parsed.items)) throw new Error(`${this.identity}: the inbox read answered ${JSON.stringify(read)}`);
    return parsed.items;
  }

  async receipt(ids: string[]): Promise<void> {
    await this.subscriberCall("delivery_receipt", { ids });
  }

  // The release's attachment upload: the session named by its raw source ID, URI-encoded, in X-Grayboard-Session.
  async upload(filename: string, data: Uint8Array<ArrayBuffer>): Promise<number> {
    const r = await fetch(`${this.url}/attachments?filename=${encodeURIComponent(filename)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "X-Grayboard-Session": encodeURIComponent(this.sessionId), "Content-Type": "application/octet-stream" },
      body: data,
    });
    if (!r.ok) throw new Error(`${this.identity}: POST attachments?filename=${filename} answered ${r.status}: ${await r.text()}`);
    const stored: unknown = await r.json();
    if (stored && typeof stored === "object" && "id" in stored && typeof stored.id === "number") return stored.id;
    throw new Error(`${this.identity}: the attachment upload answered ${JSON.stringify(stored)}`);
  }

  // delivery_release (ending the ownership and freeing its name), then both roles close. Idempotent.
  close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        if (this.capability) await this.subscriberCall("delivery_release");
      } finally {
        this.capability = undefined;
        await Promise.allSettled([this.native.close(), this.subscriber.close()]);
      }
    })();
    return this.closing;
  }

  // The client gone without a release, as a harness that dies: its row stays live on the server.
  drop(): Promise<void> {
    this.closing ??= (async () => {
      this.abort.abort();
      this.capability = undefined;
      await Promise.allSettled([this.native.close(), this.subscriber.close()]);
    })();
    return this.closing;
  }
}
