// One server per Postgres database (#1754), the counterpart of sqlite_guards.ts's flock (#1752). The server holds a
// session advisory lock on a connection of its own for its lifetime, and a second server is refused at start naming
// the first. The write queue, live delivery and name ownership live in one process's memory (#808), so two servers on
// one database would split deliveries and break name ownership, silently.
//
// - The lock connection is its own Bun.SQL instance (max 1): Bun's LISTEN connection is private to Bun, and a pooled
//   connection can't carry a session lock. Its GUCs bound how long Postgres keeps a dead holder's backend, and so its
//   lock: keepalives (10 s idle, 5 s x 3) and tcp_user_timeout (25 s) reap a silently unreachable backend no sooner
//   than about 25 s after its last traffic. statement_timeout (3 s) sits under the check's 5 s client timeout, so a
//   slow check fails on the same backend, which keeps the lock.
// - The holder row (server_instance, migration 0011) is written by one statement guarded by the lock: it lands only
//   from a backend holding it. A server serves only after that write, so a row naming this instance proves no other
//   server served since it was written. That's what makes a re-take after a dropped connection safe.
// - The lock is checked every 5 s and at once when Bun reports the connection closed. Unverified for more than 15 s,
//   `fence()` throws before every write COMMIT (pg/tx.ts) and /healthz fails: 15 s stays under the 25 s reaping floor,
//   so the server commits nothing once another could hold the lock. A failover only fences; the re-take resumes.
// - `onLost` (main.ts exits 1) when another server holds the lock, or held it while this one was away.
// - A check passes only when this connection's backend holds the lock and, once the row is written, the row names this
//   instance on that backend: a session lock survives a rolled-back re-take, and that alone proves nothing. A check that
//   finds it doesn't fences at once, until a re-take verifies. A pass dates from when the check was sent, not answered,
//   so an answer delivered after a freeze can't vouch for the time since.
// - The connection is never closed while the server isn't fenced: closing it frees the lock. Fenced, a check hung past
//   its timeout or a failing one replaces it (reset); the guarded re-take then decides.
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import pkg from "../../../../package.json" with { type: "json" };
import { errorDiagnostic } from "../../diagnostics.ts";
import { realTimers, type PgTimers } from "./timers.ts";

// The lock's key ("gbinstan"): advisory locks are per database, and this is distinct from migrate.ts's MIGRATE_LOCK.
export const INSTANCE_LOCK = 0x6762696e7374616en;
// How pg_locks shows a one-int8 key: the high and low 32 bits, objsubid 1.
const CLASSID = Number(INSTANCE_LOCK >> 32n), OBJID = Number(INSTANCE_LOCK & 0xffffffffn);

export const CHECK_MS = 5000, CHECK_TIMEOUT_MS = 5000, FENCE_MS = 15_000;
// The lock connection's GUCs (above).
export const LOCK_GUCS = { tcp_keepalives_idle: "10", tcp_keepalives_interval: "5", tcp_keepalives_count: "3", tcp_user_timeout: "25000", statement_timeout: "3000" } as const;

// The lock-holding backend: its pid and backend_start (text), which together name it (a pid alone can be reused).
export type Backend = { pid: number; start: string };
// The holder of a lock this server didn't get, as pg_locks and pg_stat_activity show it, and its row when the row
// describes that backend (absent: a server still starting, or one before #1754).
export type Holder = Backend & { client_addr: string | null; row?: HolderRow };
export type HolderRow = { instance_id: string; pid: number; host: string; release: string; started_at: number };
export type Me = { instance_id: string; pid: number; host: string; release: string; started_at: number };

export type Retake = { kind: "ours"; backend: Backend } | { kind: "other"; row?: HolderRow } | { kind: "held"; holder?: Holder };

// The statements, each run on the lock connection; tests drive the state machine through a stand-in.
export type LockOps = {
  // The start's take: true, or the holder.
  take(): Promise<{ got: true } | { got: false; holder?: Holder }>;
  // The applied GUCs, for the startup line.
  settings(): Promise<Record<string, string>>;
  // The guarded upsert at start: the backend it ran on, or undefined when that backend doesn't hold the lock.
  writeHolder(me: Me, takenAt: number): Promise<Backend | undefined>;
  // Whether this connection's backend holds the lock and, given `me`, the row names `me` on that backend.
  held(me: Me | undefined): Promise<boolean>;
  // One transaction: take, then the guarded update of our own row (ours), or what stopped it.
  retake(me: Me, takenAt: number): Promise<Retake>;
  // pg_terminate_backend(pid, 1000) on our own unreaped backend.
  terminate(b: Backend): Promise<void>;
  // Close the connection and open a fresh one (only while fenced).
  reset(): void;
  close(): Promise<void>;
};

// The lock connection, labelled in pg_stat_activity, with LOCK_GUCS; `onclose` runs whenever its connection closes.
export function openLockConnection(url: string, applicationName: string, onclose: (error: Error | null) => void): SQL {
  return new SQL({ url, max: 1, idleTimeout: 0, maxLifetime: 0, connectionTimeout: 5, connection: { ...LOCK_GUCS, application_name: applicationName }, onclose });
}

// How long close() waits for the unlock before closing the connection anyway: closing it frees the lock too, and a
// shutdown during a partition must not hang on it.
const UNLOCK_TIMEOUT_MS = 3000;

export function pgLockOps(url: string, applicationName: string, onclose: (error: Error | null) => void): LockOps {
  const open = () => openLockConnection(url, applicationName, onclose);
  let sql = open();
  type Q = SQL;
  const holderOf = async (q: Q): Promise<Holder | undefined> => {
    const [h] = await q`SELECT l.pid, a.backend_start::text AS start, host(a.client_addr) AS client_addr, to_regclass('server_instance') IS NOT NULL AS has_table
      FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.classid = ${CLASSID}::oid AND l.objid = ${OBJID}::oid AND l.objsubid = 1 AND l.granted`;
    if (!h || h.pid === null) return undefined;
    const holder: Holder = { pid: h.pid, start: h.start, client_addr: h.client_addr };
    if (h.has_table) {
      const [r] = await q`SELECT instance_id, pid, host, release, started_at FROM server_instance WHERE id = 1 AND backend_pid = ${h.pid} AND backend_start::text = ${h.start}`;
      if (r) holder.row = { instance_id: r.instance_id, pid: r.pid, host: r.host, release: r.release, started_at: Number(r.started_at) };
    }
    return holder;
  };
  const rowOf = async (q: Q): Promise<HolderRow | undefined> => {
    const [r] = await q`SELECT instance_id, pid, host, release, started_at FROM server_instance WHERE id = 1`;
    return r ? { instance_id: r.instance_id, pid: r.pid, host: r.host, release: r.release, started_at: Number(r.started_at) } : undefined;
  };
  const tryLock = async (q: Q): Promise<boolean> => (await q`SELECT pg_try_advisory_lock(${INSTANCE_LOCK.toString()}::int8) AS got`)[0].got === true;
  return {
    take: () => sql.begin(async tx => (await tryLock(tx)) ? { got: true as const } : { got: false as const, holder: await holderOf(tx) }),
    async settings() {
      const [s] = await sql`SELECT current_setting('tcp_keepalives_idle') AS tcp_keepalives_idle, current_setting('tcp_keepalives_interval') AS tcp_keepalives_interval,
        current_setting('tcp_keepalives_count') AS tcp_keepalives_count, current_setting('tcp_user_timeout') AS tcp_user_timeout, pg_backend_pid()::text AS backend`;
      return s;
    },
    async writeHolder(me, takenAt) {
      const [r] = await sql`INSERT INTO server_instance (id, instance_id, pid, host, release, started_at, backend_pid, backend_start, taken_at)
        SELECT 1, ${me.instance_id}, ${me.pid}, ${me.host}, ${me.release}, ${me.started_at}, a.pid, a.backend_start, ${takenAt}
        FROM pg_stat_activity a
        WHERE a.pid = pg_backend_pid() AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.classid = ${CLASSID}::oid
          AND l.objid = ${OBJID}::oid AND l.objsubid = 1 AND l.granted AND l.pid = pg_backend_pid())
        ON CONFLICT (id) DO UPDATE SET instance_id = EXCLUDED.instance_id, pid = EXCLUDED.pid, host = EXCLUDED.host, release = EXCLUDED.release,
          started_at = EXCLUDED.started_at, backend_pid = EXCLUDED.backend_pid, backend_start = EXCLUDED.backend_start, taken_at = EXCLUDED.taken_at
        RETURNING backend_pid, backend_start::text AS start`;
      return r ? { pid: r.backend_pid, start: r.start } : undefined;
    },
    async held(me) {
      // Without `me` (before migrate, server_instance may not exist yet) the lock alone.
      const [r] = me
        ? await sql`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = ${CLASSID}::oid AND objid = ${OBJID}::oid
              AND objsubid = 1 AND granted AND pid = pg_backend_pid())
            AND EXISTS (SELECT 1 FROM server_instance s JOIN pg_stat_activity a ON a.pid = pg_backend_pid()
              WHERE s.id = 1 AND s.instance_id = ${me.instance_id} AND s.backend_pid = a.pid AND s.backend_start = a.backend_start) AS held`
        : await sql`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = ${CLASSID}::oid AND objid = ${OBJID}::oid
              AND objsubid = 1 AND granted AND pid = pg_backend_pid()) AS held`;
      return r.held === true;
    },
    retake: (me, takenAt) => sql.begin(async (tx): Promise<Retake> => {
      if (!(await tryLock(tx))) return { kind: "held", holder: await holderOf(tx) };
      // Our own row only: one another server wrote means it served, and a missing one proves nothing.
      const [r] = await tx`UPDATE server_instance s SET backend_pid = a.pid, backend_start = a.backend_start, taken_at = ${takenAt}
        FROM pg_stat_activity a
        WHERE s.id = 1 AND s.instance_id = ${me.instance_id} AND a.pid = pg_backend_pid() AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory'
          AND l.classid = ${CLASSID}::oid AND l.objid = ${OBJID}::oid AND l.objsubid = 1 AND l.granted AND l.pid = pg_backend_pid())
        RETURNING s.backend_pid, s.backend_start::text AS start`;
      return r ? { kind: "ours", backend: { pid: r.backend_pid, start: r.start } } : { kind: "other", row: await rowOf(tx) };
    }),
    async terminate(b) {
      // Matched again here by backend_start too: the pid may have been reused since the holder was read.
      await sql`SELECT pg_terminate_backend(pid, 1000) FROM pg_stat_activity WHERE pid = ${b.pid} AND backend_start::text = ${b.start}`;
    },
    reset() {
      const old = sql;
      sql = open();
      old.close({ timeout: 0 }).catch(() => {});
    },
    async close() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([sql`SELECT pg_advisory_unlock_all()`, new Promise(resolve => { timer = setTimeout(resolve, UNLOCK_TIMEOUT_MS); })]);
      } catch {} finally { clearTimeout(timer); }
      await sql.close({ timeout: 0 });
    },
  };
}

export class PgInstanceLockHeld extends Error {
  constructor(readonly holder: Holder | undefined) {
    super(`another grayboard-server holds this database's instance lock (${describeHolder(holder)}): one server per database; stop it before starting another. A holder whose host died is reaped by Postgres in about 25 s, after which a retry succeeds`);
    this.name = "PgInstanceLockHeld";
  }
}

// A write refused before COMMIT: the lock isn't verified, so another server may hold it.
export class InstanceLockUnverified extends Error {
  constructor(why: string) {
    super(`write refused: ${why}; this server can't show it is the only one on the database (#1754)`);
    this.name = "InstanceLockUnverified";
  }
}

function describeRow(r: HolderRow): string {
  return `pid ${r.pid} on host ${r.host}, release ${r.release}, since ${new Date(r.started_at).toISOString()}`;
}

export function describeHolder(h: Holder | undefined): string {
  if (!h) return "holder unknown";
  const backend = `Postgres backend ${h.pid} from ${h.client_addr ?? "an address hidden from this role"}, connected ${h.start}`;
  return h.row ? `${describeRow(h.row)}; ${backend}` : `a server that is still starting, or one before this release; ${backend}`;
}

export type LockEvents = { retake?(): void; checkFailed?(): void; fencedWrite?(): void };


export type PgInstanceLock = {
  // The guarded holder row, after migrate and before serving. Throws when the lock's backend no longer holds it.
  writeHolder(): Promise<void>;
  // Throws InstanceLockUnverified while the lock is unverified or lost; pg/tx.ts calls it before every write COMMIT.
  fence(): void;
  state(): "held" | "unverified";
  // Milliseconds since the last successful check.
  verifiedAgeMs(): number;
  close(): Promise<void>;
};

export type TakeOptions = {
  onLost(error: Error): void;
  applicationName?: string;
  events?: LockEvents;
  log?: (line: string, detail?: object) => void;
  // For tests: the statements (given the connection's onclose), a monotonic clock, the timers and the instance.
  ops?: (onclose: (error: Error | null) => void) => LockOps;
  now?: () => number;
  timers?: PgTimers;
  me?: Me;
  wallNow?: () => number;
};

// Takes the lock, or throws PgInstanceLockHeld (another server holds it) or the failure itself: a server that can't
// show it's alone doesn't start. The checks start here, so a drop during migrate is seen.
export async function takePgInstanceLock(url: string, opts: TakeOptions): Promise<PgInstanceLock> {
  const now = opts.now ?? (() => performance.now());
  const wallNow = opts.wallNow ?? Date.now;
  const timers = opts.timers ?? realTimers;
  const log = opts.log ?? ((line: string, detail?: object) => detail ? console.error(line, detail) : console.error(line));
  const events = opts.events ?? {};
  const me: Me = opts.me ?? { instance_id: randomUUID(), pid: process.pid, host: hostname(), release: pkg.version, started_at: wallNow() };
  let check = (_onclose?: boolean) => {};
  const ops = (opts.ops ?? (onclose => pgLockOps(url, opts.applicationName ?? "grayboard-lock", onclose)))(() => { check(true); });
  let taken: Awaited<ReturnType<LockOps["take"]>>;
  try {
    taken = await ops.take();
  } catch (e) {
    await ops.close().catch(() => {});
    throw e;
  }
  if (!taken.got) {
    await ops.close().catch(() => {});
    throw new PgInstanceLockHeld(taken.holder);
  }
  let lastVerified = now();
  // released: a check found this server's connection doesn't hold the lock, and no re-take has verified it since.
  let written = false, lost = false, closed = false, released = false;
  // Our backend, once the row names it: a holder matching it is our own connection's unreaped backend.
  let mine: Backend | undefined;
  // The check in flight, cleared only when its statement settles, and when it started. `again`: an onclose arrived
  // while it was in flight, so another check runs as it settles.
  let inflight: { since: number } | undefined;
  let again = false;
  // Logged once per unverified period, and once per fence.
  let unverifiedLogged = false, fenceLogged = false;

  const fenced = () => lost || released || now() - lastVerified > FENCE_MS;
  // `at`: when the statement that verified was sent; the backend answered for that moment or later.
  const verified = (at: number) => {
    lastVerified = Math.max(lastVerified, at);
    released = false;
    if (unverifiedLogged || fenceLogged) log("[grayboard] instance lock verified again; writes resume");
    unverifiedLogged = fenceLogged = false;
  };
  const unverified = (why: string, error?: unknown) => {
    events.checkFailed?.();
    if (unverifiedLogged) return;
    unverifiedLogged = true;
    log(`[grayboard] instance lock check ${why}; writes are refused if it stays unverified for ${FENCE_MS / 1000} s`, error ? errorDiagnostic(error) : undefined);
  };
  const lose = (why: string) => {
    if (lost || closed) return;
    lost = true;
    stop();
    opts.onLost(new Error(`${why} (this server: instance ${me.instance_id})`));
  };

  async function retake(at: number): Promise<void> {
    const r = await ops.retake(me, wallNow());
    if (r.kind === "ours") {
      log(`[grayboard] re-took the instance lock after its connection dropped (backend ${mine?.pid ?? "?"} -> ${r.backend.pid})`);
      mine = r.backend;
      events.retake?.();
      verified(at);
      return;
    }
    if (r.kind === "other") return lose(r.row ? `another server (${describeRow(r.row)}) held the instance lock while this one's connection was down` : "the instance lock's holder row is gone, so this server can't show no other served meanwhile");
    const h = r.holder;
    if (!h) return unverified("found the lock free but couldn't take it");
    if (!(mine && h.pid === mine.pid && h.start === mine.start)) return lose(`another server holds the instance lock (${describeHolder(h)})`);
    // Our own dropped connection's backend, not yet reaped: end it and take the lock back in this check.
    log(`[grayboard] ending this server's own unreaped lock backend ${h.pid} to take the instance lock back`);
    await ops.terminate(h);
    const again = await ops.retake(me, wallNow());
    if (again.kind === "ours") {
      mine = again.backend;
      events.retake?.();
      log(`[grayboard] re-took the instance lock (backend ${again.backend.pid})`);
      verified(at);
    } else if (again.kind === "other") {
      lose(again.row ? `another server (${describeRow(again.row)}) held the instance lock while this one's connection was down` : "the instance lock's holder row is gone");
    } else if (again.holder && !(again.holder.pid === h.pid && again.holder.start === h.start)) {
      lose(`another server holds the instance lock (${describeHolder(again.holder)})`);
    } else {
      unverified("is waiting for this server's own old backend to end");
    }
  }

  check = (onclose = false) => {
    if (lost || closed) return;
    if (inflight) {
      // A check hung past the fence: the connection is replaced. Safe only now, fenced: closing it frees the lock.
      if (fenced() && now() - inflight.since >= CHECK_TIMEOUT_MS) {
        log("[grayboard] instance lock check hung while writes are refused; reconnecting the lock connection");
        inflight = undefined;
        ops.reset();
      } else if (onclose) {
        again = true;
      }
      return;
    }
    const mark = inflight = { since: now() };
    let timedOut = false;
    const timer = timers.after(CHECK_TIMEOUT_MS, () => { timedOut = true; unverified(`not answered within ${CHECK_TIMEOUT_MS / 1000} s`); });
    void (async () => {
      try {
        const held = await ops.held(written ? me : undefined);
        if (lost || closed) return;
        if (held) verified(mark.since);
        // Before the row is written, a lost lock only fails writeHolder: there's no row to re-take against.
        else if (written) {
          released = true;
          await retake(mark.since);
        }
      } catch (e) {
        if (!timedOut && !lost && !closed) unverified("failed", e);
        // Fenced, a failing connection may be replaced (closing it frees a lock it may still hold), so the next
        // check opens a fresh one and the guarded re-take decides. Not when this check was already abandoned and its
        // connection replaced: it failed because of that reset, and the current connection is another.
        if (inflight === mark && !lost && !closed && fenced()) ops.reset();
      } finally {
        timer();
        if (inflight === mark) {
          inflight = undefined;
          if (again) {
            again = false;
            check();
          }
        }
      }
    })();
  };
  const stopTicks = timers.every(CHECK_MS, () => {
    if (!fenceLogged && !lost && !closed && now() - lastVerified > FENCE_MS) {
      fenceLogged = true;
      log(`[grayboard] instance lock unverified for over ${FENCE_MS / 1000} s: refusing writes, and /healthz fails, until it is verified again`);
    }
    check();
  });
  const stop = () => { stopTicks(); };

  try {
    const s = await ops.settings();
    log(`grayboard server: instance lock postgres advisory lock (instance ${me.instance_id}, backend ${s.backend}; keepalives ${s.tcp_keepalives_idle}/${s.tcp_keepalives_interval}/${s.tcp_keepalives_count}, tcp_user_timeout ${s.tcp_user_timeout})`);
  } catch (e) {
    closed = true;
    stop();
    await ops.close().catch(() => {});
    throw e;
  }

  return {
    async writeHolder() {
      const at = now();
      const b = await ops.writeHolder(me, wallNow());
      if (!b) throw new Error("the instance lock's connection no longer holds the lock (it reconnected after the take): refusing to start");
      mine = b;
      written = true;
      verified(at);
    },
    fence() {
      if (lost || released) {
        events.fencedWrite?.();
        throw new InstanceLockUnverified(lost ? "the instance lock was lost" : "this server's lock connection doesn't hold the instance lock");
      }
      if (now() - lastVerified > FENCE_MS) {
        events.fencedWrite?.();
        throw new InstanceLockUnverified(`the instance lock is unverified for ${Math.round((now() - lastVerified) / 1000)} s`);
      }
    },
    state: () => fenced() ? "unverified" : "held",
    verifiedAgeMs: () => now() - lastVerified,
    async close() {
      if (closed) return;
      closed = true;
      stop();
      await ops.close();
    },
  };
}
