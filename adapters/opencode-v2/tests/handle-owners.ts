import { Database } from "bun:sqlite";

// The OpenCode session a session handle belongs to (#1690 §2). The server mints a root's session ID at bind and never
// sees OpenCode's, so the host fixtures read the plugin's own storage, where hosted-core's Handles keeps them:
// `handle:<OpenCode ID>` a root's handle, `child:<OpenCode ID>` a registered child's {handle, id, root}.
export type HandleOwners = {
  // The OpenCode session whose handle this is now, or null (none, or one the plugin has dropped).
  owner(handle: string | null | undefined): Promise<string | null>;
  // The handle the plugin holds now for an OpenCode session, root or child.
  handle(sessionID: string): Promise<string | undefined>;
};

// OpenCode keeps each plugin's storage in its database's `kv` table, under `plugin:<the plugin ID's UTF-16 code units
// as 4-digit hex>:` (OpenCode 2.1.4, which every host fixture pins). A fixture plugin's own ctx.storage sees only its
// own keys, so the grayboard plugin's are read from the database, read-only.
const prefix = (plugin: string) => `plugin:${[...plugin].map(c => c.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:`;
const opened = new Map<string, Database>();

export function handleOwners(hostDatabase: string, plugin = "grayboard"): HandleOwners {
  let db = opened.get(hostDatabase);
  if (!db) { db = new Database(hostDatabase, { readonly: true }); db.run("PRAGMA busy_timeout = 5000"); opened.set(hostDatabase, db); }
  const base = prefix(plugin), read = db;
  const entries = (kind: "handle:" | "child:") => read.query<{ key: string; value: string }, [string]>("SELECT key, value FROM kv WHERE substr(key, 1, length(?1)) = ?1")
    .all(base + kind).map(r => ({ id: r.key.slice(base.length + kind.length), value: JSON.parse(r.value) as unknown }));
  const get = (key: string) => { const r = read.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(base + key); return r ? JSON.parse(r.value) as unknown : undefined; };
  const childHandle = (value: unknown) => value && typeof value === "object" && typeof (value as { handle?: unknown }).handle === "string" ? (value as { handle: string }).handle : undefined;
  return {
    async owner(handle) {
      if (!handle) return null;
      return entries("handle:").find(e => e.value === handle)?.id ?? entries("child:").find(e => childHandle(e.value) === handle)?.id ?? null;
    },
    async handle(sessionID) {
      const root = get(`handle:${sessionID}`);
      return typeof root === "string" ? root : childHandle(get(`child:${sessionID}`));
    },
  };
}
