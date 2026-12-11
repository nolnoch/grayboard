// A SQLite server's backoff for background writes while another process holds the write lock (#1293). On SQLite every
// write runs BEGIN IMMEDIATE on the one writer connection, synchronously, so a busy wait there blocks the server's
// thread; the server's own writers can't contend (its write queue is exclusive), so SQLITE_BUSY at BEGIN always means
// another process. A background write (store/queue.ts `background`) waits BACKGROUND_BUSY_MS at BEGIN, not the busy
// timeout. One that fails busy opens a window in which every background write is refused before its BEGIN, with
// BackgroundDeferredError; its caller retries it later. The window starts at 250 ms and doubles at each further busy
// probe up to 5 s, so a long hold costs one short probe per window. Any BEGIN that succeeds, a request's included,
// closes it. A window's opening and closing are logged once each; the refusals between are counted, not logged.
import { isBusy } from "../../core/sqlite.ts";
import { errorDiagnostic } from "../diagnostics.ts";
import { queueDeferredBody, type QueueSite } from "../metrics.ts";

// A background BEGIN's wait: long enough to ride out a millisecond external write (and SQLite's BUSY_SNAPSHOT retry,
// which goes through the busy handler), short enough that a probe under a long hold costs nothing worth noticing.
export const BACKGROUND_BUSY_MS = 25;
export const BACKOFF_FIRST_MS = 250;
export const BACKOFF_MAX_MS = 5000;
// A BEGIN that waited longer than this is logged with its site, a request's included (D4).
export const SLOW_BEGIN_MS = 100;

// What a deferred background write's caller sees: nothing ran and nothing was written; retry later.
export class BackgroundDeferredError extends Error {
  override name = "BackgroundDeferredError";
  constructor() { super("background write deferred: another process holds the database's write lock"); }
}
export const isDeferred = (e: unknown): e is BackgroundDeferredError => e instanceof BackgroundDeferredError;

function line(fields: Record<string, unknown>) {
  console.warn(`[grayboard] ${JSON.stringify({ level: "warning", ...fields })}`);
}

export type BusyBackoff = ReturnType<typeof createBusyBackoff>;

export function createBusyBackoff(now: () => number = Date.now) {
  let until = 0, delay = 0, since = 0, deferred = 0, openedAt: QueueSite = "other";
  const held = () => since !== 0;
  return {
    // Whether a background write must be refused now.
    open(): boolean { return held() && now() < until; },
    // A background write refused inside the window: counted, and the error its caller sees.
    defer(site: QueueSite): BackgroundDeferredError {
      deferred++;
      queueDeferredBody(site);
      return new BackgroundDeferredError();
    },
    // A background BEGIN failed. Busy opens the window, or doubles it; anything else leaves it.
    failed(site: QueueSite, error: unknown): void {
      if (!isBusy(error)) return;
      const t = now();
      if (!held()) {
        since = t;
        openedAt = site;
        delay = BACKOFF_FIRST_MS;
        line({ operation: "db.background_deferred", category: "contention", site, ...errorDiagnostic(error) });
      } else delay = Math.min(delay * 2, BACKOFF_MAX_MS);
      until = t + delay;
    },
    // A BEGIN succeeded, background or request: the lock is free, so the window closes.
    succeeded(site: QueueSite): void {
      if (!held()) return;
      // `site` closed it; `opened_site` pairs it with its db.background_deferred line.
      line({ operation: "db.background_resumed", category: "contention", site, opened_site: openedAt, deferred, held_ms: now() - since });
      until = delay = since = deferred = 0;
    },
  };
}

// A BEGIN's wait, logged when it was long (a request write under another process's lock, #1759).
export function slowBegin(site: QueueSite, waitMs: number): void {
  if (waitMs > SLOW_BEGIN_MS) line({ operation: "db.begin_wait", category: "contention", site, wait_ms: Math.round(waitMs) });
}
