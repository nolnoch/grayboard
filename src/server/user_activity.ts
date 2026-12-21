// #1784: unlike the hourly fleet sample, this pair follows the user across credentials and version switches.
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { Repo } from "./db.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { atSite, background } from "./store/queue.ts";

const WINDOW_MS = 60_000;
const MAX_WRITES = 8;
type Sample = {
  until: number; writes: number; at: number; version: string | null; dirty: boolean; failures: number; pending: number;
};

export function createUserActivity(repo: Repo, monotonic = () => performance.now()) {
  const samples = new Map<number, Sample>();

  // Capture both values before joining the write queue. A delayed failure can't invalidate a newer observation.
  function flush(id: number, sample: Sample) {
    const { at, version } = sample;
    sample.dirty = false;
    sample.writes++;
    sample.pending++;
    return atSite("touch", () => background(() => repo.writeKeyed([`activity:${id}`], tx => repo.clientReleases.observe(tx, id, at, version))))
      .then(() => {
        sample.pending--;
        if (sample.at === at) sample.failures = 0;
      }, error => {
        sample.pending--;
        hostedFailure("client.activity_touch", error);
        if (sample.at === at && ++sample.failures < 3) sample.dirty = true;
      });
  }

  return {
    record(id: number, version: string | null) {
      const now = monotonic(), at = repo.now();
      const sample = samples.get(id);
      // A backwards wall-clock jump cannot displace a newer pending pair, even at window rollover.
      if (sample && at <= sample.at) return;
      if (!sample || now >= sample.until) {
        const next = { until: now + WINDOW_MS, writes: 0, at, version, dirty: true, failures: 0, pending: 0 };
        samples.set(id, next);
        return flush(id, next);
      }

      const changed = version !== sample.version;
      sample.at = at;
      sample.version = version;
      sample.dirty = true;
      if ((changed || sample.failures) && sample.writes < MAX_WRITES) {
        sample.failures = 0;
        return flush(id, sample);
      }
    },
    // Keep the trailing request even if two clients alternate faster than the immediate write budget.
    async sweep(stopping = false, cancelled = () => false) {
      const now = monotonic();
      let visited = 0;
      for (const [id, sample] of samples) {
        // SQLite writes can settle entirely in microtasks. Give timers and other requests a turn.
        if (++visited % 32 === 0) await yieldTurn();
        if (cancelled()) break;
        if (sample.pending || (!stopping && now < sample.until)) continue;
        if (sample.dirty) await flush(id, sample);
        if (samples.get(id) === sample && !sample.dirty) samples.delete(id);
      }
    },
  };
}
