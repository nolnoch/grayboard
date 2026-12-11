import type { Repo } from "./db.ts";
import { sweepStoredBlobs } from "./attachments.ts";
import type { Tx } from "./store/tx.ts";
import type { Config } from "./config.ts";
import { UNBOUND_TTL_MS } from "../shared/attachments.ts";
import { WRITE_DEDUP_WINDOW_MS } from "../shared/dedup.ts";
import { isBusy, logReclaimed, RECLAIM_PAGES_PER_RUN } from "../core/sqlite.ts";
import { testPauseAsync } from "../shared/testpause.ts";
import { atSite, background } from "./store/queue.ts";
import { BACKOFF_FIRST_MS, BACKOFF_MAX_MS, isDeferred } from "./store/busy_backoff.ts";
import { CLIENT_RELEASE_RETENTION_MS } from "./client_releases.ts";

export { RECLAIM_PAGES_PER_RUN };

// How many times a retention step deferred by another process's write lock is tried before the pass gives it up
// (#1293): with the waits doubling from BACKOFF_FIRST_MS to BACKOFF_MAX_MS, about half a minute in all.
export const RETENTION_DEFER_ATTEMPTS = 10;
const STOP_SLICE_MS = 100;

// How long an ended session's handle is kept (#1690 §2): a handle presented after its session ended answers
// session_ended until then, session_unknown after. GRAYBOARD_HOSTED_HANDLE_RETENTION_SECONDS overrides it.
export const DEFAULT_HANDLE_RETENTION_SECONDS = 86_400;

export function pruneMessages(repo: Repo, tx: Tx, cutoffMs: number): Promise<void> {
  return repo.messages.prune(tx, cutoffMs);
}

export function pruneAudit(repo: Repo, tx: Tx, cutoffMs: number): Promise<void> {
  return repo.audit.prune(tx, cutoffMs);
}

function msUntilMidnightUTC(): number {
  const now = new Date();
  const midnight = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  return midnight.getTime() - Date.now();
}

// Shrinks the file by the pages retention freed (#137). A database created
// before #170 has auto_vacuum=NONE and reclaims nothing: say so, with the fix,
// while it has free pages to reclaim.
export async function reclaimFreePages(repo: Repo, maxPages = RECLAIM_PAGES_PER_RUN): Promise<void> {
  logReclaimed(await repo.storage.reclaimFreePages(maxPages), "docs/guide/server.md §Reclaiming disk space");
}

// The nightly job: messages, posts, ended sessions, ended sessions' handles and audit rows past retention, uploads
// left unbound, write receipts past the dedup window (each write prunes its
// own session's; this is the backstop for sessions that stopped writing),
// then the bytes nothing names any more, then the free pages that left. `stopped`: the server's stop has begun, so
// the steps not yet started are skipped and the pass settles before the store closes (#1489); each step is its own
// transaction, so stopping between two leaves nothing half done.
type BoardsChanged = (boards: string[]) => void | Promise<void>;
export async function runRetention(repo: Repo, config: Config, now = Date.now(), onBoardsChanged?: BoardsChanged, stopped: () => boolean = () => false): Promise<void> {
  // Each prune is its own transaction through the write queue (#807 D4), short as the separate statements were,
  // so requests interleave between them rather than wait out the whole run. Each has its own try (#1387): one that
  // fails (on Postgres, a deadlock victim) is logged and the rest still run. Each runs as a background write (#1293):
  // while another process holds a SQLite server's write lock, it is deferred or fails busy, and the step retries it
  // after a doubling wait, a bounded number of times, then gives up until the next night's pass.
  const step = async (name: string, run: () => Promise<unknown>) => {
    let wait = BACKOFF_FIRST_MS;
    for (let attempt = 1; ; attempt++) {
      if (stopped()) return;
      try {
        await background(run);
        return;
      } catch (e) {
        if (!isDeferred(e) && !isBusy(e)) {
          console.error(`[grayboard] retention failed (${name}):`, e);
          return;
        }
        if (attempt >= RETENTION_DEFER_ATTEMPTS) {
          console.error(`[grayboard] retention gave up (${name}) after ${attempt} deferred attempts`);
          return;
        }
      }
      // In short slices, so a server's stop, which awaits this pass, isn't held for a whole wait.
      for (let left = wait; left > 0 && !stopped(); left -= STOP_SLICE_MS) await new Promise(resolve => setTimeout(resolve, Math.min(STOP_SLICE_MS, left)));
      wait = Math.min(wait * 2, BACKOFF_MAX_MS);
    }
  };
  const cutoff = now - config.messageRetentionDays * 86_400_000;
  // Board posts share the message retention window.
  await step("messages", () => atSite("retention", () => repo.write(tx => pruneMessages(repo, tx, cutoff))));
  await testPauseAsync("retention:between");
  await step("posts", () => atSite("retention", () => repo.write((tx: Tx) => repo.boards.prunePosts(tx, cutoff), boards => {
    if (boards.length) {
      try { void Promise.resolve(onBoardsChanged?.(boards)).catch(() => {}); } catch {}
    }
  })));
  // Ended sessions' rows share it too (#328): a keyed one leaves a
  // tombstone, so its key coming back is audited as reused.
  await step("ended sessions", () => atSite("retention", () => repo.write(tx => repo.sessionEnd.pruneEnded(tx, cutoff, now))));
  await step("session handles", () => atSite("retention", () => repo.write(tx => repo.hosted.pruneHandles(tx, now - (config.hostedHandleRetentionSeconds ?? DEFAULT_HANDLE_RETENTION_SECONDS) * 1000))));
  await step("audit", () => atSite("retention", () => repo.write((tx) => pruneAudit(repo, tx, now - config.auditRetentionDays * 86_400_000))));
  // Decided team invitations share the audit window: their decision rows are audited, so nothing outlives its trail.
  await step("team invitations", () => atSite("retention", () => repo.write(tx => repo.actorTeams.pruneDecided(tx, now - config.auditRetentionDays * 86_400_000))));
  await step("unbound uploads", () => atSite("retention", () => repo.write(tx => repo.attachments.pruneUnbound(tx, now - UNBOUND_TTL_MS))));
  await step("write receipts", () => atSite("retention", () => repo.write(tx => repo.writeReceipts.prune(tx, now - WRITE_DEDUP_WINDOW_MS))));
  // Client releases (#1735 S4) not seen for 30 days.
  await step("client releases", () => atSite("retention", () => repo.write(tx => repo.clientReleases.prune(tx, now - CLIENT_RELEASE_RETENTION_MS))));
  if (stopped()) return;
  // Also finishes any sweep a crash or a failed delete left.
  const swept = await sweepStoredBlobs(repo, stopped);
  if (swept) console.error(`[grayboard] retention: deleted ${swept} attachment blobs`);
  if (stopped()) return;
  try {
    // As the queue's holder: no other write is mid-transaction while the pages go. Background (#1293): under another
    // process's lock it is left to the next night's pass, which reclaims what this one would have.
    await atSite("retention", () => background(() => repo.write(() => reclaimFreePages(repo))));
  } catch (e) {
    if (isDeferred(e) || isBusy(e)) console.error("[grayboard] retention: reclaiming free pages deferred to the next pass (another process holds the write lock)");
    else console.error("[grayboard] retention: reclaiming free pages failed:", e);
  }
}

// The returned stop clears the timers and resolves once a pass already running has settled (#1489): the server's
// stop awaits it before it closes the store, so the pass never resumes onto a closed database.
export function startRetentionJobs(repo: Repo, config: Config, opts: { firstDelayMs?: number } = {}, onBoardsChanged?: BoardsChanged): () => Promise<void> {
  let stopped = false;
  let running: Promise<void> | undefined;
  const runNightly = () => {
    // One pass at a time: a day-long pass (it never is) skips the next tick rather than overlapping it.
    if (stopped || running) return;
    const pass = runRetention(repo, config, repo.now(), onBoardsChanged, () => stopped)
      .catch(e => console.error("[grayboard] retention failed:", e))
      .finally(() => { if (running === pass) running = undefined; });
    running = pass;
  };

  let nightly: ReturnType<typeof setTimeout> | undefined;
  let daily: ReturnType<typeof setInterval> | undefined;

  const scheduleNightly = () => {
    const delay = opts.firstDelayMs ?? msUntilMidnightUTC();
    nightly = setTimeout(() => {
      nightly = undefined;
      runNightly();
      daily = setInterval(runNightly, 86_400_000);
    }, delay);
  };

  scheduleNightly();
  return () => {
    stopped = true;
    if (nightly) clearTimeout(nightly);
    if (daily) clearInterval(daily);
    return running ?? Promise.resolve();
  };
}
