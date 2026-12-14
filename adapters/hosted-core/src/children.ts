// A descendant session's registration under its top-level root, and its end (#1690 §4). Both run over a temporary
// subscriber wire carrying the root's handle: session_register exists only on the subscriber role, and returns the
// child's public ID, its handle (returned once) and its own instructions.
import type { Wire } from "./wire.js";

// Opens a subscriber wire whose calls carry `handle` (none: the first bind mints one), runs `call` on it, and closes it.
export type Temporary = <T>(handle: string | undefined, call: (wire: Wire) => Promise<T>) => Promise<T>;
export type Registered = { handle: string; id: string; instructions?: string };

// `child` is the harness's raw subagent id; `via` lists the intermediate raw ids from the root down, empty for a
// direct child (sent as no `via`). A repeat under the same root replaces the earlier child server-side.
export async function register(temporary: Temporary, rootHandle: string, path: { via: string[]; child: string }): Promise<Registered> {
  const result = await temporary(rootHandle, wire => wire.call("session_register", { child: path.child, ...(path.via.length ? { via: path.via } : {}) })) as { child?: unknown; session?: unknown; instructions?: unknown };
  if (typeof result?.child !== "string" || typeof result.session !== "string") throw new Error("Invalid session_register response");
  return { handle: result.session, id: result.child, ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}) };
}

// session_end {child} over the root's handle: `childId` is the child's public ID.
export async function end(temporary: Temporary, rootHandle: string, childId: string): Promise<void> {
  await temporary(rootHandle, wire => wire.call("session_end", { child: childId }));
}
