// A hosted session as a test opens one (#1690 §2): a bind without a session mints the root and returns its handle
// once; the handle resolves, as every later call's `session` argument does, to the context the service's calls take.
import { UNBOUND_HINT, type createHostedSessions, type SessionContext } from "../../src/server/hosted.ts";
import type { OAuthPrincipal } from "../../src/server/oauth.ts";

type Hosted = Pick<ReturnType<typeof createHostedSessions>, "bind" | "register" | "resolve">;
// A resolved context and the handle it came from: `session` is what a call passes as its `session` argument.
export type Minted = Extract<SessionContext, { id: string }> & { session: string };

// The context of a call that names no session: what a minting bind, or a refused unbound call, sees.
export const UNBOUND: SessionContext = { missing: UNBOUND_HINT };

// A new root bound to `name` (created unless `create: false`), resolved through its handle.
export async function mint(hosted: Hosted, p: OAuthPrincipal, name: string, args: { create?: boolean; where?: string; meta?: Record<string, unknown> } = {}, context: SessionContext = UNBOUND): Promise<Minted> {
  const bound = await hosted.bind(p, context, { name, create: args.create ?? true, ...(args.where === undefined ? {} : { where: args.where }), ...(args.meta === undefined ? {} : { meta: args.meta }) });
  const session = bound.structuredContent.session;
  if (session === undefined) throw new Error(`bind ${name} minted no session: ${JSON.stringify(bound.structuredContent)}`);
  return resolved(hosted, p, session);
}

// A child registered under `root` as the harness's `child`, resolved through its handle.
export async function child(hosted: Hosted, p: OAuthPrincipal, root: SessionContext, source: string, via: string[] = []): Promise<Minted> {
  return resolved(hosted, p, (await hosted.register(p, root, source, via)).session);
}

// `session`'s context for `p`, as a call naming it resolves.
export async function resolved(hosted: Pick<Hosted, "resolve">, p: OAuthPrincipal, session: string): Promise<Minted> {
  const context = await hosted.resolve(p, session, "whoami");
  if (!("id" in context)) throw new Error(`session ${session} did not resolve: ${context.missing}`);
  return { ...context, session };
}
