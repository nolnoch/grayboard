import { McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CoreError } from "../core/errors.ts";
import { SESSION_ID } from "../core/session_id.ts";
import { ApplicationError, type ApplicationSession } from "./application.ts";
import type { OAuthPrincipal } from "./oauth.ts";
import type { Delivery } from "./delivery.ts";
import { DELIVERY, type HostedSessions, type SessionContext, type Verdict } from "./hosted.ts";
import type { HostedSession } from "./hosted-types.ts";
import type { Resources } from "./resources.ts";
import { EventsRefusal, parseBoardResourceUri, parseSource, type Source } from "./events.ts";
import { CLAIMS_URI, INBOX_ADDRESS_PREFIX, PEERS_URI } from "../shared/source_uri.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { HUMAN_NAME, isValidIdentityName, normalizeIdentityName } from "../shared/addressing.ts";
import { BIND_NAME_RULE, BIND_PARAM_TEXT } from "../core/bindings.ts";

// bind and unbind inputs for both hosted roles, the native agent's and the subscriber's (#454): BIND_TOOL's and
// UNBIND_TOOL's fields (src/core/bindings.ts) plus hosted's `where`, the place the session reports.
export const HOSTED_BIND_INPUT = z.strictObject({
  name: z.string().max(160).describe(`${BIND_NAME_RULE}, or scope/name for one in another scope you can bind (a team's).`),
  create: z.boolean().optional().describe(BIND_PARAM_TEXT.create),
  meta: z.record(z.string(), z.unknown()).optional().describe(BIND_PARAM_TEXT.meta),
  where: z.string().max(1024).optional().describe("Set by your adapter to where the session runs; don't pass it yourself."),
});
export const HOSTED_UNBIND_INPUT = z.strictObject({ name: z.string().max(160).describe(BIND_PARAM_TEXT.unbindName) });
// The subscriber role's tool schemas, built once per process: zod schema construction per request was
// ~6% of server CPU at 1000 sessions (#912), since every hosted request builds its own McpServer.
const EMPTY_INPUT = z.strictObject({});
const REGISTER_INPUT = z.strictObject({ child: z.string().min(1).max(1024), via: z.array(z.string().min(1).max(1024)).max(16).optional() });
const END_INPUT = z.strictObject({ child: z.string().regex(SESSION_ID).optional() });
// `suggested`: a name the session's checkout suggests (#443), offered first among the candidates while free.
const WHOAMI_INPUT = z.strictObject({ suggested: z.string().max(160).optional() });
// session_update (#1690 §3): the facts a harness reports. An omitted field keeps the stored value.
const UPDATE_INPUT = z.strictObject({ model: z.string().max(200).optional(), effort: z.string().max(200).optional(), launcher: z.boolean().optional(), delivery: DELIVERY.optional() });
const OPEN_INPUT = z.strictObject({ context: z.boolean().optional() });
const RECEIPT_INPUT = z.strictObject({ ids: z.array(z.string().min(1).max(128)).max(100).refine(ids => new Set(ids).size === ids.length, "IDs must be distinct") });

export type HostedRole = "native" | "subscriber";
export function hostedRole(request: Request): HostedRole {
  const role = request.headers.get("X-Grayboard-Client");
  if (role === null) return "native";
  if (role === "subscriber") return role;
  throw new ApplicationError("bad_request", "unknown X-Grayboard-Client role");
}
export const roleScopes = (role: HostedRole) => [role === "subscriber" ? "grayboard:delivery" : "grayboard:tools"];
const inboxUri = "grayboard://inbox";
const metadata = (uri: string, name: string) => ({ uri, name, mimeType: "application/json" });
const json = (uri: string, value: unknown) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value) }] });
const expected = (error: unknown): error is ApplicationError | CoreError => error instanceof ApplicationError && error.code !== "internal" || error instanceof CoreError;
const message = (error: unknown) => expected(error) ? error.message : "internal error";
const domainCode = (error: unknown) => error instanceof ApplicationError && error.code !== "internal" ? error.code : error instanceof CoreError ? "refused" : "internal_error";
// A holder names another session of the same account (bind only searches the caller's own); it reaches the
// subscriber so a refused rebind can say who holds the name. Free text: bounded, and no control or bidi characters.
const holderText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]/.test(value);
// An ended session's public ID, end reason and time (#1690 §2: `session_ended {id, reason, ended_at}`).
export type EndedSession = { id: string; reason: string | null; ended_at: number };
const endedSession = (value: unknown): EndedSession | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const field = (k: string) => Object.getOwnPropertyDescriptor(value, k)?.value;
  const id = field("id"), reason = field("reason"), endedAt = field("ended_at");
  if (typeof id !== "string" || id.length === 0 || id.length > 64 || !/^[\x21-\x7e]+$/.test(id)) return undefined;
  if (reason !== null && (typeof reason !== "string" || !/^[a-z_]{1,32}$/.test(reason))) return undefined;
  if (!Number.isSafeInteger(endedAt) || endedAt < 0) return undefined;
  return { id, reason, ended_at: endedAt };
};
// A refusal's wire data, the same on every role's tool and resource errors (#806): its code, and for
// identity_unknown/alias_held/session_ended the sanitized known names, holder or ended session.
export function domainData(error: unknown): { code: string; known?: string[]; holder?: string; session?: EndedSession } {
  const result: { code: string; known?: string[]; holder?: string; session?: EndedSession } = { code: domainCode(error) };
  if (!(error instanceof ApplicationError) || (result.code !== "identity_unknown" && result.code !== "alias_held" && result.code !== "session_ended")) return result;
  try {
    const extra = Object.getOwnPropertyDescriptor(error, "extra")?.value;
    if (!extra || typeof extra !== "object") return result;
    if (result.code === "session_ended") {
      const session = endedSession(Object.getOwnPropertyDescriptor(extra, "session")?.value);
      if (session) result.session = session;
      return result;
    }
    if (result.code === "alias_held") {
      const holder = Object.getOwnPropertyDescriptor(extra, "holder")?.value;
      if (holderText(holder)) result.holder = holder;
      return result;
    }
    const names = Object.getOwnPropertyDescriptor(extra, "known")?.value;
    if (!Array.isArray(names)) return result;
    const count = Object.getOwnPropertyDescriptor(names, "length")?.value;
    if (!Number.isInteger(count) || count < 0 || count > 256) return result;
    const known: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = Object.getOwnPropertyDescriptor(names, String(i))?.value;
      if (typeof name !== "string" || name.length > 32 || !isValidIdentityName(name)) return result;
      known.push(name);
    }
    result.known = known;
  } catch {}
  return result;
}
const resourceError = (error: unknown) => {
  if (!expected(error)) hostedFailure("mcp.resource", error);
  return new ProtocolError(expected(error) ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError, message(error), domainData(error));
};
const toolError = (error: unknown) => {
  if (!expected(error)) hostedFailure("mcp.subscriber", error);
  return { isError: true, structuredContent: domainData(error), content: [{ type: "text" as const, text: `error: ${message(error)}` }] };
};

// A URI of no source's shape names no resource.
function resourceSource(uri: string): Source {
  try { return parseSource(uri); } catch (e) {
    if (e instanceof EventsRefusal) throw new ApplicationError("not_found", "resource not found");
    throw e;
  }
}

function boardRead(uri: string) {
  const separator = uri.indexOf("?");
  const base = separator === -1 ? uri : uri.slice(0, separator);
  const query = separator === -1 ? undefined : uri.slice(separator + 1);
  parseBoardResourceUri(base);
  if (query === undefined) return { uri: base!, options: {} };
  // Only canonical decimal options, in a fixed order, are supported URI variants.
  const match = /^(?:limit=([1-9][0-9]*))?(?:(&?)before_id=([1-9][0-9]*))?$/.exec(query);
  if (!match || match[0] !== query || !query || (match[1] ? match[3] && match[2] !== "&" : match[2] === "&")) {
    throw new ApplicationError("not_found", "board resource not found");
  }
  const options = { ...(match[1] ? { limit: Number(match[1]) } : {}), ...(match[3] ? { before_id: Number(match[3]) } : {}) };
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit > 100) ||
      options.before_id !== undefined && !Number.isSafeInteger(options.before_id)) {
    throw new ApplicationError("bad_request", "invalid board snapshot options");
  }
  return { uri: base!, options };
}

export function registerHostedResources(server: McpServer, context: {
  role: HostedRole;
  // `verdict`: the exchange's selection (#907), which the subscriber's renew, receipt, pending, open and bind reuse in
  // place of a second gate body (#1537 C5, C7: hosted.ts withPrior).
  current(ctx?: ServerContext): { principal: OAuthPrincipal; sessionContext: SessionContext; session: ApplicationSession; request: Request; verdict?: Verdict };
  issuer: string; resource: string; resources: Resources; delivery: Delivery; hosted: HostedSessions;
  authorize(): Promise<{ row: HostedSession | undefined }>;
  leaseHooks?: () => { changed(): void; closed(): void; bind(capability: string): void };
  // A tool's refusal, before it becomes the result: an `unauthenticated` one may answer the exchange's 401 (#1312).
  refused?: (error: unknown) => void;
}) {
  const { role, resources, delivery, hosted } = context;
  const authorize = async (signal?: AbortSignal) => {
    if (signal?.aborted) throw new ApplicationError("unauthenticated", "request cancelled");
    return context.authorize();
  };
  // `checked`: the authorization its caller awaited with no await since (#881), so it isn't made twice.
  const leaseCapability = (checked: { row: HostedSession | undefined }) => {
    const { principal, sessionContext, session, request } = context.current();
    // A refused handle (unknown, ended, read-only) answers as itself, ahead of the lease it can no longer name.
    if (!("id" in sessionContext) && sessionContext.refusal) throw sessionContext.refusal;
    const capability = request.headers.get("X-Grayboard-Lease");
    if (!capability || !/^[A-Za-z0-9_-]{43}$/.test(capability) ||
        delivery.identityFull(principal, sessionContext, capability, checked) !== session.identityFull) {
      throw new ApplicationError("not_found", "delivery lease or item not found");
    }
    return capability;
  };
  server.server.setRequestHandler("resources/list", async (request, ctx) => {
    const params = request.params ?? {};
    const { principal, sessionContext } = context.current(ctx);
    try {
      await authorize(ctx.mcpReq.signal);
      if (role === "subscriber") {
        if (params.cursor !== undefined) throw new ApplicationError("bad_request", "invalid catalog cursor");
        return { resources: [metadata(inboxUri, "inbox")] };
      }
      const page = await hosted.run(principal, sessionContext, "board_list", (session, tx) => resources.list(tx, session, params.cursor));
      return {
        resources: page.resources.map(r => ({ ...metadata(r.uri, r.board.name), description: r.board.purpose })),
        ...(page.next_after === null ? {} : { nextCursor: page.next_after }),
      };
    } catch (error) { throw resourceError(error); }
  });
  server.server.setRequestHandler("resources/templates/list", async (request, ctx) => {
    try {
      await authorize(ctx.mcpReq.signal);
      if (request.params?.cursor !== undefined) throw new ApplicationError("bad_request", "invalid catalog cursor");
      return { resourceTemplates: [] };
    } catch (error) { throw resourceError(error); }
  });
  server.server.setRequestHandler("resources/read", async ({ params }, ctx) => {
    const { principal, sessionContext, session } = context.current(ctx);
    try {
      const checked = await authorize(ctx.mcpReq.signal);
      if (role === "subscriber") {
        if (params.uri !== inboxUri) throw new ApplicationError("not_found", "resource not found");
        return json(params.uri, { items: await delivery.pending(principal, sessionContext, leaseCapability(checked), 100, context.current(ctx).verdict) });
      }
      // The §1 sources besides a board (docs/server-events.md): each what its read tool returns.
      if (params.uri === CLAIMS_URI || params.uri === PEERS_URI) {
        const tool = params.uri === CLAIMS_URI ? "claim_list" : "peer_list";
        return json(params.uri, await hosted.run(principal, sessionContext, tool, (session, tx) => hosted.application.call(tx, session, tool, {})));
      }
      if (params.uri.startsWith(INBOX_ADDRESS_PREFIX)) {
        const source = resourceSource(params.uri);
        if (source.kind !== "address") throw new ApplicationError("not_found", "resource not found");
        return json(params.uri, await hosted.readResource(principal, sessionContext, "dm_inbox", (session, tx) => hosted.application.addressInbox(tx, session, source.address)));
      }
      const read = boardRead(params.uri);
      return json(params.uri, await hosted.readResource(principal, sessionContext, "board_read", (session, tx) => resources.read(tx, session, read.uri, read.options)));
    } catch (error) {
      if (role === "subscriber") throw resourceError(error);
      if (error instanceof CoreError || error instanceof ApplicationError && error.code === "not_found") throw new ResourceNotFoundError(params.uri, "resource not found");
      throw resourceError(error);
    }
  });
  if (role !== "subscriber") return;
  const refused = (error: unknown) => { context.refused?.(error); return toolError(error); };
  // `call` runs synchronously up to its first await, so it may use `checked` there (#881): `checked` was awaited
  // just before it.
  const run = async (ctx: ServerContext, call: (checked: { row: HostedSession | undefined }) => unknown | Promise<unknown>) => {
    try {
      context.current(ctx);
      const value = await call(await authorize(ctx.mcpReq.signal));
      return { content: [{ type: "text" as const, text: JSON.stringify(value ?? { ok: true }) }] };
    } catch (error) {
      return refused(error);
    }
  };
  server.registerTool("whoami", { description: "Current session binding and ownership.", inputSchema: WHOAMI_INPUT }, (args, ctx) => run(ctx, () => {
    const suggested = args.suggested === undefined ? undefined : normalizeIdentityName(args.suggested);
    return hosted.whoami(context.current().principal, context.current().sessionContext, undefined, suggested?.ok && suggested.name !== HUMAN_NAME ? suggested.name : undefined);
  }));
  server.registerTool("session_update", {
    description: "Report this session's model and effort, and its root's launcher flag and delivery. Latest wins; an omitted field is kept.",
    inputSchema: UPDATE_INPUT,
  }, (args, ctx) => run(ctx, () => hosted.update(context.current().principal, context.current().sessionContext, args)));
  server.registerTool("bind", {
    description: "Add a name to this root's holds; never enrolls it for host admission.",
    inputSchema: HOSTED_BIND_INPUT,
  }, async (args, ctx) => {
    try { context.current(ctx); await authorize(ctx.mcpReq.signal); const c = context.current(); return await hosted.bind(c.principal, c.sessionContext, args, undefined, c.verdict); }
    catch (error) { return refused(error); }
  });
  server.registerTool("unbind", {
    description: "Release one of this root's holds.", inputSchema: HOSTED_UNBIND_INPUT,
  }, async (args, ctx) => {
    try { context.current(ctx); await authorize(ctx.mcpReq.signal); return await hosted.unbind(context.current().principal, context.current().sessionContext, args); }
    catch (error) { return refused(error); }
  });
  server.registerTool("session_register", {
    description: "Register a descendant under this top-level root before its native calls.",
    inputSchema: REGISTER_INPUT,
  }, (args, ctx) => run(ctx, () => hosted.register(context.current().principal, context.current().sessionContext, args.child, args.via)));
  server.registerTool("session_end", {
    description: "End this ownership, or remove one registered child without ending its root.",
    inputSchema: END_INPUT,
  }, (args, ctx) => run(ctx, () => hosted.end(context.current().principal, context.current().sessionContext, args.child)));
  server.registerTool("delivery_open", {
    description: "Explicitly acquire delivery ownership for this identity. Reads do not acknowledge items. context: false for a host that starts a turn for every item: non-waking items then wait for a waking one.",
    inputSchema: OPEN_INPUT,
  }, (args, ctx) => run(ctx, async () => {
    const { principal, sessionContext, verdict } = context.current();
    const hooks = context.leaseHooks?.();
    const lease = await delivery.open(principal, sessionContext, hooks, args.context === undefined ? {} : { context: args.context }, verdict);
    hooks?.bind(lease.capability);
    try { await authorize(ctx.mcpReq.signal); delivery.accept(lease); return lease; }
    catch (error) {
      try { await delivery.cancel(lease); } catch {}
      throw error;
    }
  }));
  server.registerTool("delivery_renew", {
    description: "Renew this identity's delivery lease supplied in X-Grayboard-Lease.", inputSchema: EMPTY_INPUT,
  }, (_args, ctx) => run(ctx, checked => delivery.renew(context.current().principal, context.current().sessionContext, leaseCapability(checked), undefined, context.current().verdict)));
  server.registerTool("delivery_receipt", {
    description: "Receipt issued delivery IDs only after durable host admission; not a DM handling acknowledgment.",
    inputSchema: RECEIPT_INPUT,
  }, (args, ctx) => run(ctx, checked => delivery.receipt(context.current().principal, context.current().sessionContext, leaseCapability(checked), args.ids, context.current().verdict)));
  server.registerTool("delivery_release", {
    description: "Release this identity's delivery lease supplied in X-Grayboard-Lease.", inputSchema: EMPTY_INPUT,
  }, (_args, ctx) => run(ctx, checked => delivery.release(context.current().principal, context.current().sessionContext, leaseCapability(checked))));
}
