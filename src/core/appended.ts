// The SQLite half of the "record appended" signal (shared/appended.ts): core's insert sites write on a Database, and
// the server's SQLite store registers its connection's raise here (db.ts), which defers the emit to the commit. Local
// mode registers none, so its inserts signal nothing. Type-only imports: core modules bundle `--target node` (#430).
import type { Database } from "bun:sqlite";
import type { Appended } from "../shared/appended.ts";

const raises = new WeakMap<Database, (a: Appended) => void>();

export function ownAppended(db: Database, raise: (a: Appended) => void): void { raises.set(db, raise); }

// Tells `db`'s listeners, through its registered raise, that `a`'s stream gained a row.
export function appended(db: Database, a: Appended): void { raises.get(db)?.(a); }
