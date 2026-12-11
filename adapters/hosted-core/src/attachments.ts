// Client-side byte transfers shared by native-tool hosts and ToolProxy.
import type { AuthProvider } from "@modelcontextprotocol/client";
import { z } from "zod";
import { AccessExpired } from "./model.js";
import { ACTOR_HEADER, AgentRevoked, agentRevoked, clientOutdated, ServerUnreachable, serverText, unreachable } from "./wire.js";
import {
  checkAttachmentId, downloadAttachment, formatSize, readAttachmentFiles, saveTarget, sendWithUploads, serverBusDir,
  type AttachmentLimits, type AttachmentTransport, type SavedAttachment,
} from "../../../src/shared/attachments.ts";
import { describeFetchError, HTTP_TIMEOUT_MS, RELEASE_HEADER, transferTimeoutMs } from "../../../src/shared/http.ts";

export class AttachmentRefused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(serverText(message)); }
}

export type HostedAttachmentOptions = {
  resource: URL;
  auth: AuthProvider;
  harness: string;
  // The grayboard release this client was built from, sent as Grayboard-Release (#1735).
  release: string;
  // How this client is updated when the server refuses it as outdated (`ClientInfo.update`).
  update?: string;
  loginAction: string;
  signal: AbortSignal;
  roots: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  // `signal`: the tool call's; the caps wait on the shared connection.
  limits(signal?: AbortSignal): Promise<AttachmentLimits>;
  unreleased(id: number, error: Error): void;
};

// Who a byte request acts as: the session whose handle rides in X-Grayboard-Session (#1690 §2; none acts as the
// principal, or the actor's root) and the agent named in X-Grayboard-Actor (#1691 §3).
export type Caller = { handle?: string | undefined; actor?: string | undefined };

export class HostedAttachments {
  constructor(readonly options: HostedAttachmentOptions) {}
  // `signal` (one tool call's abort) stops the uploads and the download; it
  // never stops a release, so an aborted send still frees what it uploaded.
  async send<T>(paths: unknown, as: Caller, send: (ids: number[]) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const files = await readAttachmentFiles(paths, this.options.roots, { limits: await this.options.limits(signal), cwd: this.options.cwd });
    return sendWithUploads(files, this.transport(as, signal), send);
  }
  async get(args: { id?: unknown; dir?: unknown }, as: Caller, signal?: AbortSignal): Promise<SavedAttachment> {
    const id = checkAttachmentId(args.id);
    const target = await saveTarget(args.dir, this.options.roots, serverBusDir(this.options.resource.href), this.options.env, this.options.cwd);
    return downloadAttachment(id, target, (await this.options.limits(signal)).file, this.transport(as, signal));
  }
  private transport(as: Caller, signal?: AbortSignal): AttachmentTransport {
    const base = `${this.options.resource.href.replace(/\/$/, "")}/attachments`;
    return {
      upload: async file => {
        const response = await this.http("POST", `${base}?filename=${encodeURIComponent(file.filename)}`, as, transferTimeoutMs(file.data.length), file.data, signal);
        const stored = z.object({ id: z.number().int().positive() }).safeParse(await response.json().catch(() => undefined));
        if (!stored.success) throw new Error("Invalid attachment upload response");
        return stored.data.id;
      },
      release: async id => {
        try {
          const response = await this.http("DELETE", `${base}/${id}`, as, HTTP_TIMEOUT_MS);
          await response.body?.cancel();
          return true;
        } catch (error) {
          if (error instanceof AttachmentRefused && error.status === 404) return false;
          throw error;
        }
      },
      download: async (id, maxBytes) => {
        const ms = transferTimeoutMs(maxBytes);
        const response = await this.http("GET", `${base}/${id}`, as, ms, undefined, signal);
        const reader = response.body?.getReader();
        if (!reader) throw new Error(`attachment ${id}: empty download`);
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > maxBytes) throw new Error(`attachment ${id}: exceeds the ${formatSize(maxBytes)} limit per file`);
            chunks.push(chunk.value);
          }
          const data = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
          return { headers: response.headers, data };
        }
        catch (error) { throw this.fetchFailure(error, ms); }
        finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      },
      unreleased: this.options.unreleased,
    };
  }
  // One authorized byte request, retried once after onUnauthorized as the
  // MCP transport does; the host remains the only credential refresher.
  private async http(method: "POST" | "GET" | "DELETE", url: string, as: Caller, ms: number, body?: Uint8Array, call?: AbortSignal): Promise<Response> {
    const signal = AbortSignal.any([AbortSignal.timeout(ms), this.options.signal, ...(call ? [call] : [])]);
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.auth.token();
      if (!token) throw new AccessExpired(this.options.harness, this.options.loginAction, "login_required");
      const headers = new Headers({ Authorization: `Bearer ${token}`, ...(as.handle ? { "X-Grayboard-Session": as.handle } : {}), ...(as.actor !== undefined ? { [ACTOR_HEADER]: as.actor } : {}), [RELEASE_HEADER]: this.options.release });
      if (body) { headers.set("Content-Type", "application/octet-stream"); headers.set("Content-Length", String(body.length)); }
      let response: Response;
      try { response = await fetch(url, { method, headers, body: body ? new Uint8Array(body) : undefined, redirect: "error", signal }); }
      catch (error) { throw this.fetchFailure(error, ms); }
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0 && this.options.auth.onUnauthorized) {
        await response.body?.cancel();
        await this.options.auth.onUnauthorized({ response, serverUrl: this.options.resource, fetchFn: fetch });
        continue;
      }
      if (response.status === 401 || response.status === 403 && /insufficient_scope/.test(response.headers.get("www-authenticate") ?? "")) {
        await response.body?.cancel();
        throw new AccessExpired(this.options.harness, this.options.loginAction, response.status === 401 ? "expired" : "login_required");
      }
      if (await agentRevoked(response)) throw new AgentRevoked();
      const outdated = await clientOutdated(response, { version: this.options.release, update: this.options.update });
      if (outdated) throw outdated;
      const refusal = z.object({ code: z.string(), message: z.string() }).safeParse(await response.json().catch(() => undefined));
      if (refusal.success) throw new AttachmentRefused(response.status, refusal.data.code, refusal.data.message);
      if ([502, 503, 504].includes(response.status)) throw new ServerUnreachable(new Error(`HTTP ${response.status}`));
      throw new Error(`grayboard server at ${this.options.resource.origin}: HTTP ${response.status}`);
    }
  }
  private fetchFailure(error: unknown, ms: number): Error {
    if (!this.options.signal.aborted && unreachable(error)) return new ServerUnreachable(error);
    return new Error(`grayboard server at ${this.options.resource.origin}: ${describeFetchError(error, ms)}`, { cause: error });
  }
}
