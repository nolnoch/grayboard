// The "record appended" signal (#1683, docs/server-events.md §5): one per row appended to a stream the events view
// reads, raised where the row is inserted and told after its transaction commits; a rollback drops it with the row.
// It carries the stream, never the row: a listener re-reads from its own cursor and re-judges what its reader may see,
// so a missed or extra signal costs one read, never a wrong answer.
//
// Insert sites skip the rows no stream shows: a team DM (an inbox is `recipient_type = 'user'`), a refused claim or
// binding attempt, and a claim event under `queue:` (the delivery machinery's keyspace).
//
// Backend-neutral, with no runtime imports: SQLite's insert sites raise it through core/appended.ts, Postgres's through
// store/pg/tx.ts appendedOn.

export type Appended =
  | { kind: "post"; board: string }
  | { kind: "dm"; recipient: string }
  | { kind: "claim" }
  | { kind: "binding" };

// A listener runs in the committing write's post-commit flush, before the write queue's next body: it must not write
// and must not await the store there. It schedules work (a hint, a read) and returns.
export type AppendedListener = (a: Appended) => void;

// One store's listeners, told in registration order, each failure logged and contained. `active`: whether any listens,
// so an insert site with none queues nothing.
export type AppendedSignal = { emit(a: Appended): void; subscribe(fn: AppendedListener): () => void; readonly active: boolean };

export function makeAppendedSignal(): AppendedSignal {
  const listeners = new Set<AppendedListener>();
  return {
    emit(a) {
      for (const fn of listeners) {
        try { fn(a); } catch (error) { console.error("appended listener failed", error); }
      }
    },
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get active() { return listeners.size > 0; },
  };
}

// Whether a claim event is in the claims stream.
export const claimEventSignals = (event: string, key: string): boolean => event !== "refused" && !key.startsWith("queue:");
