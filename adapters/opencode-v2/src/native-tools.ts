import { z } from "zod";
import type { AuthProvider } from "@modelcontextprotocol/client";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { HostedAttachments } from "./core/attachments.js";
import { ATTACHMENTS_PARAM, ATTACHMENT_GET_TOOL, DEFAULT_ATTACHMENT_LIMITS, attachRoots, publishedLimits, SendLanded, type AttachmentLimits } from "./core/attachment-files.js";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { NativeWire, unreachable } from "./core/wire.js";
import { outputOf } from "./core/results.js";
import { sessionCall, withoutSession } from "./core/handles.js";
import type { OpenCodeController } from "./lifecycle.js";
import { SIGN_IN } from "./binding.js";

type InputSchema = { type: "object"; properties?: Record<string, unknown>; required?: string[] };
type Native = { key: string; wire: NativeWire; auth: AuthProvider; ready: Promise<AttachmentLimits>; users: number; retired: boolean };

// An error result the attachment send refused with, so the uploads are released and the call answers with it.
class Refused extends Error { constructor(readonly result: CallToolResult) { super("refused"); } }

// Every grayboard tool OpenCode lists from the native MCP entry, replaced through tool.transform (#1690 §9): its schema
// loses `session`, and its execute sends the call over the plugin's own native wire with the handle the Controller
// keeps for the OpenCode session (a subagent's registers first). The handle never enters OpenCode's tool input,
// permission records or transcript; OpenCode's own `_meta` session stamp travels only on its native connection, which
// these tools no longer use. dm_send and board_post also take local paths (`attachments`), and attachment_get saves
// one locally.
export async function nativeTools(ctx: Context, controller: OpenCodeController, Transport = NativeWire) {
  const namespace = controller.options.mcpName.replace(/[^a-zA-Z0-9_-]/g, "_");
  // Native MCP's execute checks this; the replacement does the same, and path tools check before any bytes leave or
  // are saved.
  const authorize = (name: string, input: unknown, context: ToolContext) => ctx.permission.assert({
    action: `${namespace}_${name}`, resources: ["*"], save: ["*"], metadata: { input },
    sessionID: context.sessionID, agent: context.agent, source: { type: "tool", messageID: context.messageID, id: context.id },
  });
  // Sessionless native connections share capabilities and calls; each call names
  // its own session's handle. A changed endpoint/grant retires, rather than retargets,
  // the previous connection; its in-flight transfers finish before it closes.
  const closing = new AbortController(), connections = new Set<Native>();
  let current: Native | undefined;
  const retire = (native: Native) => {
    native.retired = true;
    if (native.users || !connections.delete(native)) return;
    void native.ready.catch(() => {}).then(() => native.wire.close()).catch(() => controller.backgroundFailure("hook_dispose"));
  };
  async function transfer<T>(sessionID: string, signal: AbortSignal, run: (attachments: HostedAttachments, wire: NativeWire) => Promise<T>): Promise<T> {
    closing.signal.throwIfAborted();
    const path = await controller.childRoot(sessionID);
    const enrollment = controller.enrollment(path?.root ?? sessionID) ?? await controller.binding.capture(sessionID);
    const key = JSON.stringify([enrollment.configuration, enrollment.integrationID, enrollment.connectionID]);
    if (!current || current.key !== key) {
      if (current) retire(current);
      let access: string | undefined;
      const auth: AuthProvider = {
        token: async () => (access = await controller.binding.token(enrollment)),
        onUnauthorized: async () => controller.binding.unauthorized(enrollment, access ?? ""),
      };
      const wire = new Transport({ url: enrollment.configuration.url, client: controller.port.client }, auth, closing.signal);
      const native: Native = { key, wire, auth, users: 0, retired: false, ready: wire.connect().then(() => publishedLimits(wire.client.getServerCapabilities()?.experimental) ?? DEFAULT_ATTACHMENT_LIMITS) };
      current = native;
      connections.add(native);
      void native.ready.catch(() => { if (current === native) current = undefined; retire(native); });
    }
    const native = current;
    native.users++;
    try {
      // A new connection's first call waits for its connect: the MCP client refuses a call before it ("Not connected").
      await native.ready;
      const attachments = new HostedAttachments({
        resource: new URL(enrollment.configuration.url), auth: native.auth, harness: "OpenCode", release: controller.port.client.version, update: controller.port.client.update, loginAction: SIGN_IN,
        signal: AbortSignal.any([signal, closing.signal]), roots: attachRoots(process.env, ctx.location.directory), cwd: ctx.location.directory,
        limits: () => native.ready, unreleased: () => controller.backgroundFailure("release_upload"),
      });
      return await run(attachments, native.wire);
    } catch (error) {
      if (unreachable(error)) { if (current === native) current = undefined; retire(native); }
      throw error;
    } finally {
      native.users--;
      if (native.retired) retire(native);
    }
  }
  // One server tool call for the OpenCode session, under its handle; a refused handle is recovered once (sessionCall).
  const call = (name: string, args: Record<string, unknown>, context: ToolContext) => transfer(context.sessionID, context.signal, (transfers, wire) =>
    sessionCall(controller, context.sessionID, name, async (handle, actor) => {
      const timeout = await controller.binding.executionTimeout();
      const forward = (forwarded: Record<string, unknown>) => wire.callTool(name, forwarded, handle, actor, context.signal, timeout).catch(error => {
        // sendWithUploads may turn a lost answer into SendLanded, so retire a
        // broken wire before that recovery hides its cause.
        if (unreachable(error) && current?.wire === wire) { retire(current); current = undefined; }
        throw error;
      });
      if (args.attachments === undefined) return forward(args);
      const { attachments, ...rest } = args;
      try {
        return await transfers.send(attachments, { handle, actor }, async ids => {
          await transfers.options.auth.token();
          context.signal.throwIfAborted();
          const result = await forward(ids.length ? { ...rest, attachment_ids: ids } : rest);
          if (result.isError) throw new Refused(result);
          return result;
        });
      } catch (error) {
        if (error instanceof Refused) return error.result;
        throw error;
      }
    }, () => context.signal.aborted));
  // A server answer as OpenCode's native execute gives it: an error result fails the tool with its text.
  const answer = (result: CallToolResult) => {
    if (result.isError) throw new Error(result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim() || "MCP tool returned an error");
    return { output: outputOf(result), content: result.content.filter(part => part.type === "text") };
  };
  const registration = await ctx.tool.transform(editor => {
    const native = editor.list().filter(tool => tool.options?.namespace === namespace);
    for (const source of native) {
      const name = source.id.startsWith(`${namespace}_`) ? source.id.slice(namespace.length + 1) : source.id;
      if (name === ATTACHMENT_GET_TOOL.name) continue;
      const paths = name === "dm_send" || name === "board_post";
      editor.update(source.id, tool => {
        const input = tool.input as InputSchema;
        if (input.type !== "object") throw new Error("Grayboard native tool must have an object input schema");
        const stripped = withoutSession(input);
        tool.input = paths ? { ...stripped, properties: { ...stripped.properties, attachments: ATTACHMENTS_PARAM } } : stripped;
        if (paths) tool.description = tool.description.replace("attachment_ids?", "attachments?, attachment_ids?") + " attachments takes local file paths; attachment_ids takes already uploaded IDs. Use one, not both.";
        tool.execute = async (raw: unknown, context: ToolContext) => {
          // A model-supplied `session` is never forwarded: the wire names the handle (withHandle).
          const args = { ...(raw as Record<string, unknown> | undefined ?? {}) };
          delete args.session;
          if (args.attachments !== undefined && args.attachment_ids !== undefined) throw new Error("Use attachments or attachment_ids, not both");
          await authorize(name, args, context);
          try { return answer(await call(name, args, context)); }
          catch (error) {
            if (error instanceof SendLanded) { const output = { sent: true, attachment_ids: error.attachments, note: error.message }; return { output, content: JSON.stringify(output) }; }
            throw error;
          }
        };
      });
    }
    const source = native.find(tool => tool.id === `${namespace}_dm_send`);
    if (!source) return;
    editor.add({
      name: ATTACHMENT_GET_TOOL.name, options: source.options, description: ATTACHMENT_GET_TOOL.description,
      input: ATTACHMENT_GET_TOOL.inputSchema,
      execute: async (args: unknown, context: ToolContext) => {
        await authorize(ATTACHMENT_GET_TOOL.name, args, context);
        const output = await transfer(context.sessionID, context.signal, async transfers => transfers.get(args as { id: unknown; dir?: unknown }, { handle: await controller.handle(context.sessionID, ATTACHMENT_GET_TOOL.name), actor: controller.actor(context.sessionID) }));
        return { output, content: JSON.stringify(output) };
      },
      output: z.object({ path: z.string(), filename: z.string(), type: z.string(), size: z.number(), sha256: z.string() }),
    });
  });
  return { async dispose() {
    closing.abort();
    try { await registration.dispose(); }
    finally {
      await Promise.allSettled([...connections].map(async native => { await native.ready.catch(() => {}); await native.wire.close(); }));
      connections.clear();
      current = undefined;
    }
  } };
}
