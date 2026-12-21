import { ApplicationError } from "./application.ts";
import { setRequestClient } from "./request_context.ts";
import type { HostedSessions } from "./hosted.ts";
import type { Repo } from "./db.ts";
import type { Read } from "./store/tx.ts";
import { attachmentDownload, attachmentRelease, attachmentUpload } from "./http.ts";
import type { createOAuthServer } from "./oauth.ts";
import type { UploadGate } from "./uploads.ts";
import { permitsOrigin } from "./origin.ts";
import { countRefusal } from "./metrics.ts";
import { domainData } from "./mcp-resources.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { testPauseAsync } from "../shared/testpause.ts";
import type { ClientGate } from "./client_gate.ts";

class Refusal extends Error {
  constructor(readonly response: Response) { super("attachment request refused"); }
}

const OPERATION = { POST: "attachments.upload", GET: "attachments.download", DELETE: "attachments.release" } as const;
const failed = (req: Request, cause: unknown) => hostedFailure(OPERATION[req.method as keyof typeof OPERATION] ?? "attachments.upload", cause);
const error = (code: string, message: string, status: number) => Response.json({ code, message }, { status });
const privateResponse = (response: Response) => {
  response.headers.set("Cache-Control", "private, no-store");
  return response;
};

export function createMcpAttachments(repo: Repo, oauth: Pick<ReturnType<typeof createOAuthServer>, "authenticate" | "resource">, uploads: UploadGate, opts: { trustedOrigin: string; sessions: HostedSessions; gate?: ClientGate }) {
  const origin = new URL(opts.trustedOrigin).origin;
  const paths = new Set(["/mcp/attachments", `${new URL(oauth.resource).pathname}/attachments`]);
  const pending = new Set<Promise<Response>>();
  const shutdown = new AbortController();
  let closed = false;

  async function handle(req: Request, url: URL, id: string | undefined): Promise<Response> {
    try {
      if (closed) return error("unavailable", "server closing", 503);
      if (!permitsOrigin(req.headers.get("Origin"), origin)) return error("forbidden", "invalid origin", 403);
      const principal = await oauth.authenticate(req, ["grayboard:tools"]);
      if (principal instanceof Response) return principal;
      setRequestClient(principal.clientId, principal.actor?.id ?? null);
      const outdated = opts.gate?.check(req, { kind: "grant", id: principal.grantId, userId: principal.authed.user_id, clientId: principal.clientId, email: principal.authed.user_email }, "api");
      if (outdated) return outdated;
      if (pending.size >= 128) { countRefusal("attachment_requests"); return error("unavailable", "too many attachment requests", 503); }
      if (url.hash || url.search.length > 2048 || /%(?![0-9a-f]{2})/i.test(url.search)) return error("bad_request", "invalid query", 400);
      const allowed = req.method === "POST" ? ["identity", "filename"] : ["identity"];
      const seen = new Set<string>();
      for (const [key, value] of url.searchParams) {
        if (!allowed.includes(key) || seen.has(key) || /[\x00-\x1f\x7f\ufffd]/u.test(value)) return error("bad_request", "invalid query", 400);
        seen.add(key);
      }
      // The session's handle (#1690 §2), validated as a tool call's `session` is; none acts as the actor's root under an
      // actor (#1691 §4), else as no session, which transfer refuses unbound.
      const context = await opts.sessions.resolve(principal, req.headers.get("X-Grayboard-Session") ?? undefined, req.method === "POST" ? "attachment_upload" : "attachment_download");
      if (id !== undefined && (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id)))) return error("bad_request", "invalid attachment id", 400);
      if (req.method === "POST") {
        const filename = url.searchParams.get("filename");
        if (!filename || filename.length > 255 || /[/\\]/.test(filename) || filename === "." || filename === "..") return error("bad_request", "invalid filename", 400);
      }
      const signal = AbortSignal.any([req.signal, shutdown.signal]);
      return await opts.sessions.transfer(principal, context, async (session, bindingGuard) => {
        const asserted = url.searchParams.get("identity");
        if (asserted !== null && asserted !== session.identityName) return error("forbidden", "identity differs from current source binding", 403);
        const selected = new URL(url);
        // The HTTP routes act as `as` (#284): the hosted session's name.
        selected.searchParams.delete("identity");
        selected.searchParams.set("as", session.identityFull);
        const live = () => {
          if (closed || signal.aborted) throw new Refusal(error(closed ? "unavailable" : "cancelled", closed ? "server closing" : "request cancelled", closed ? 503 : 499));
        };
        // Every read on `r`, the handle of the context it runs in: the pool here, a body's own Tx inside one (#1053).
        // The binding and alias reads run after the token read's await: inside a body, on its Tx as of the token check
        // (the body holds the write queue); on the pool, on whatever committed meanwhile. A close or abort while it
        // awaited refuses (#807 P3 A7d2a).
        const guard = async (r: Read) => {
          live();
          const current = await oauth.authenticate(req, ["grayboard:tools"], r);
          await testPauseAsync("attachments:guard:checked");
          live();
          if (current instanceof Response) throw new Refusal(current);
          // The binding guard's own token check awaits too (#807 P3 A7d2b), and its row reads follow that await.
          await bindingGuard(r);
          live();
          // The alias read awaits too (#807 P3 A7f3): a close or abort during it refuses before its answer is used.
          const alias = await repo.aliases.find(r, session.identityFull);
          await testPauseAsync("attachments:guard:alias-read");
          live();
          if (!alias) throw new Refusal(error("not_found", "identity not found", 404));
        };
        await guard(repo.read);
        const response = req.method === "POST" ? await attachmentUpload(req, selected, principal.authed, repo, uploads, guard, signal)
          : req.method === "GET" ? await attachmentDownload(id!, selected, principal.authed, repo, guard)
          : await attachmentRelease(id!, selected, principal.authed, repo, guard);
        if (req.method === "POST" && req.body && !req.body.locked) await req.body.cancel();
        await guard(repo.read);
        return response;
      });
    } catch (cause) {
      if (cause instanceof Refusal) return cause.response;
      // A refusal's body carries the wire data a tool error does (domainData: session_ended's {id, reason, ended_at},
      // alias_held's holder; #1690 §2), with its own code and message.
      if (cause instanceof ApplicationError) return Response.json({ ...domainData(cause), code: cause.code, message: cause.message }, { status: cause.code === "unauthenticated" ? 401 : 403 });
      if (req.signal.aborted && cause === req.signal.reason) return error("cancelled", "request cancelled", 499);
      // Cancellation is not evidence that a simultaneous storage fault was auth failure.
      // The client gets a bare 500; the operator's log gets a line (#1608). Hosted diagnostics carry no message or
      // stack (#386): an auth read's SQL error or a blob path can carry private values. The cause is in access_log.
      failed(req, cause);
      return error("internal", "internal error", 500);
    }
  }

  return {
    fetch(req: Request): Promise<Response> | undefined {
      const url = new URL(req.url);
      const base = [...paths].find(path => url.pathname === path || url.pathname.startsWith(`${path}/`));
      if (!base) return;
      const suffix = url.pathname.slice(base.length);
      const id = suffix ? suffix.slice(1) : undefined;
      if (id?.includes("/") || (id === undefined ? req.method !== "POST" : !["GET", "DELETE"].includes(req.method))) return;
      const operation = (async () => {
        const response = await handle(req, url, id);
        try {
          // Refusals before quota/body reading still own the original source.
          if (response.status >= 400 && req.method === "POST" && req.body) await req.body.cancel();
          return privateResponse(response);
        } catch (cause) {
          failed(req, cause);
          return privateResponse(error("internal", "internal error", 500));
        }
      })();
      pending.add(operation);
      void operation.finally(() => pending.delete(operation));
      return operation;
    },
    async close(): Promise<void> {
      closed = true;
      shutdown.abort(new Refusal(error("unavailable", "server closing", 503)));
      await Promise.allSettled([...pending]);
    },
  };
}
