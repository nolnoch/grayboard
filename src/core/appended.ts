// The SQLite half of the "record appended" signal (shared/appended.ts): core's insert sites write on a Database, and
// the server's SQLite store registers its connection's signal here (db.ts). Local mode registers none, so its inserts
// signal nothing.
import type { Database } from "bun:sqlite";
import type { Appended, AppendedSignal } from "../shared/appended.ts";
import { afterCommit } from "./sqlite.ts";

const signals = new WeakMap<Database, AppendedSignal>();

export function ownAppended(db: Database, signal: AppendedSignal): void { signals.set(db, signal); }

// Tells `db`'s listeners after the caller's transaction commits (now, outside one) that `a`'s stream gained a row.
export function appended(db: Database, a: Appended): void {
  const signal = signals.get(db);
  if (signal?.active) afterCommit(db, () => signal.emit(a));
}
