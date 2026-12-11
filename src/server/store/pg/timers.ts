// The Postgres store's background clocks (the auth generation's heartbeat and retry, the instance lock's checks), each
// returning its cancel. A test drives them by hand; the real ones don't keep the process alive.
export type PgTimers = {
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): () => void;
};
export const realTimers: PgTimers = {
  every(ms, fn) { const t = setInterval(fn, ms); t.unref(); return () => clearInterval(t); },
  after(ms, fn) { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); },
};
