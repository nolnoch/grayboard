import type { Client } from "@modelcontextprotocol/client";

// A connected client's hosted session (#1690 §2): unset until its first bind mints it; withSession then passes the
// handle as every tool call's `session`. Connections that share one object act as one session.
export type ClientSession = { handle?: string; id?: string };

// `request` (a POST) with its JSON-RPC params edited in place.
async function editParams(request: Request, edit: (params: Record<string, unknown>, method: unknown) => void): Promise<Request> {
  if (request.method !== "POST") return request;
  const body = await request.clone().json() as { method?: unknown; params?: Record<string, unknown> };
  const params = { ...body.params };
  edit(params, body.method);
  body.params = params;
  return new Request(request, { body: JSON.stringify(body) });
}

// `key` is a `_meta` request fact (the launcher declaration, #473) or a delivery declaration (#429), whose value is an
// object; neither routes to a session.
export function withMeta(request: Request, key: string, value: unknown): Promise<Request> {
  return editParams(request, params => { params._meta = { ...(params._meta as Record<string, unknown> | undefined), [key]: value }; });
}

// `request` with the session's handle as a tool call's `session` argument, unless the call names its own.
export async function withSession(request: Request, session: ClientSession): Promise<Request> {
  const handle = session.handle;
  if (handle === undefined) return request;
  return editParams(request, (params, method) => {
    const args = params.arguments as Record<string, unknown> | undefined;
    if (method === "tools/call" && !(args && "session" in args)) params.arguments = { session: handle, ...args };
  });
}

// Presents the client's minted handle with one `whoami {session}` (#1690 §2): the first call carrying a handle writes
// `presented_at` through the write queue, so a test that holds the queue for a later call presents first, or that
// write, not the call's own, is what waits.
export async function presentFixture(client: Client): Promise<void> {
  const r = await client.callTool({ name: "whoami", arguments: {} });
  if (r.isError) throw new Error(JSON.stringify(r));
}

// Binds `name` (created) on the client's session, minting it on its first bind and keeping the handle and ID it
// returned; a session already minted binds nothing. A name another session holds (alias_held) leaves it unminted.
export async function bindFixture(client: Client, session: ClientSession, name: string): Promise<void> {
  if (session.handle !== undefined) return;
  const bound = await client.callTool({ name: "bind", arguments: { name, create: true } });
  if (bound.isError) {
    if (JSON.stringify(bound).includes("alias_held")) return;
    throw new Error(JSON.stringify(bound));
  }
  const minted = bound.structuredContent as { session?: unknown; id?: unknown } | undefined;
  if (typeof minted?.session !== "string" || typeof minted.id !== "string") throw new Error(`bind ${name} minted no session: ${JSON.stringify(bound)}`);
  session.handle = minted.session;
  session.id = minted.id;
}
