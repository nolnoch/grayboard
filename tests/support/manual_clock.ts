// A monotonic clock and the timers on it, moved by hand (PgTimers, src/server/store/pg/timers.ts): `advance` fires each
// due timer in time order, letting its async work settle before the next, so a state machine's ticks and timeouts
// interleave as they would in real time without waiting for it. Work that waits on real I/O needs `until()` after.
import type { PgTimers } from "../../src/server/store/pg/timers.ts";

export type ManualClock = PgTimers & {
  now(): number;
  // Moves the clock without firing anything: a paused process resuming.
  set(ms: number): void;
  advance(ms: number): Promise<void>;
  // Lets pending promise callbacks and immediates run.
  flush(): Promise<void>;
};

export function manualClock(): ManualClock {
  let t = 0;
  type Timer = { due: number; every?: number; fn: () => void; live: boolean };
  const timers: Timer[] = [];
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r)); };
  return {
    now: () => t,
    set(ms) { t = ms; },
    every(ms, fn) { const x: Timer = { due: t + ms, every: ms, fn, live: true }; timers.push(x); return () => { x.live = false; }; },
    after(ms, fn) { const x: Timer = { due: t + ms, fn, live: true }; timers.push(x); return () => { x.live = false; }; },
    flush,
    async advance(ms) {
      const target = t + ms;
      for (;;) {
        const next = timers.filter(x => x.live && x.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        t = next.due;
        if (next.every) next.due += next.every; else next.live = false;
        next.fn();
        await flush();
      }
      t = target;
      await flush();
    },
  };
}
