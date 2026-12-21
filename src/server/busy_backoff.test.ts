import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openDatabase, type Repo } from "./db.ts";
import type { Config } from "./config.ts";
import { atSite, background, isBackground } from "./store/queue.ts";
import { createClientReleaseRecorder } from "./client_releases.ts";
import type { GateCaller } from "./client_gate.ts";
import { BACKGROUND_BUSY_MS, BACKOFF_FIRST_MS, BACKOFF_MAX_MS, BackgroundDeferredError, createBusyBackoff, isDeferred } from "./store/busy_backoff.ts";
import { beginWaitTotals, queueDeferredCount } from "./metrics.ts";
import { RETENTION_DEFER_ATTEMPTS, runRetention } from "./retention.ts";
import { seed } from "../../tests/support/seed.ts";
import { isBusy } from "../core/sqlite.ts";
import { describeSqlite, TestServer } from "../../tests/support/server.ts";
import { until } from "../../tests/support/until.ts";

// #1293: a SQLite server's background writes under another process's write lock.

function warnings(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = spyOn(console, "warn").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
  return { lines, restore: () => spy.mockRestore() };
}

// A real SQLITE_BUSY: a second connection's BEGIN IMMEDIATE, with no wait, under the first's.
function realBusy(): unknown {
  const dir = mkdtempSync(join(tmpdir(), "gb-busy-unit-"));
  const a = new Database(join(dir, "x.db")), b = new Database(join(dir, "x.db"));
  try {
    a.exec("PRAGMA journal_mode = WAL");
    b.exec("PRAGMA busy_timeout = 0");
    a.exec("BEGIN IMMEDIATE");
    try { b.exec("BEGIN IMMEDIATE"); } catch (e) { return e; }
    throw new Error("no busy error");
  } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); }
}

describe("busy backoff window", () => {
  test("opens on a busy failure, doubles to its cap, closes on any success, and logs each edge once", () => {
    let t = 1_000;
    const w = warnings();
    try {
      const b = createBusyBackoff(() => t);
      const busy = realBusy();
      expect(isBusy(busy)).toBe(true);
      b.failed("retention", new Error("not busy"));
      expect(b.open()).toBe(false);
      b.failed("retention", busy);
      expect(b.open()).toBe(true);
      t += BACKOFF_FIRST_MS - 1;
      expect(b.open()).toBe(true);
      t += 1;
      expect(b.open()).toBe(false);
      const widths: number[] = [];
      for (let i = 0; i < 6; i++) {
        const from = t;
        b.failed("retention", busy);
        while (b.open()) t += 50;
        widths.push(t - from);
      }
      expect(widths).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
      expect(b.defer("retention")).toBeInstanceOf(BackgroundDeferredError);
      b.succeeded("retention");
      expect(b.open()).toBe(false);
      b.succeeded("retention");
      expect(w.lines.filter(l => l.includes("db.background_deferred"))).toHaveLength(1);
      const resumed = w.lines.filter(l => l.includes("db.background_resumed"));
      expect(resumed).toHaveLength(1);
      expect(JSON.parse(resumed[0].slice(resumed[0].indexOf("{")))).toMatchObject({ deferred: 1, site: "retention", opened_site: "retention" });
    } finally { w.restore(); }
  });
});

describe("background writes under another process's write lock (SQLite)", () => {
  let dir: string;
  let opened: ReturnType<typeof openDatabase>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gb-busy-"));
    opened = openDatabase(join(dir, "bus.db"), { blobDir: join(dir, "blobs") });
  });
  afterEach(async () => {
    await opened.repo.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // A child process that holds the file's write lock for `ms`, then releases it. Resolves once it holds it.
  async function holdLock(ms: number) {
    const script = `import { Database } from "bun:sqlite";
      const db = new Database(process.argv[1]); db.exec("PRAGMA busy_timeout = 5000"); db.exec("BEGIN IMMEDIATE"); console.log("locked");
      await Bun.sleep(Number(process.argv[2])); db.exec("ROLLBACK"); db.close();`;
    const child = Bun.spawn([process.execPath, "-e", script, join(dir, "bus.db"), String(ms)], { stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(ready.value)).toContain("locked");
    return { done: async () => { expect(await child.exited).toBe(0); expect(await new Response(child.stderr).text()).toBe(""); }, kill: () => child.kill() };
  }

  const write = (repo: Repo) => repo.write(tx => repo.messages.insert(tx, "a@example.com/fe", "user", "b@example.com/be", "x", null));

  test("a background write fails in its short wait, the next is deferred before BEGIN, and a success closes the window", async () => {
    const { repo } = opened;
    const w = warnings();
    const lock = await holdLock(800);
    try {
      const before = queueDeferredCount("retention");
      const began = performance.now();
      const first = await atSite("retention", () => background(() => write(repo))).then(() => null, (e: unknown) => e);
      expect(isBusy(first)).toBe(true);
      expect(performance.now() - began).toBeLessThan(BACKGROUND_BUSY_MS + 200);
      const second = await atSite("retention", () => background(() => write(repo))).then(() => null, (e: unknown) => e);
      expect(isDeferred(second)).toBe(true);
      expect(queueDeferredCount("retention")).toBe(before + 1);
      await lock.done();
      // A request write's BEGIN succeeds and closes the window; the next background write runs.
      await write(repo);
      await atSite("retention", () => background(() => write(repo)));
      expect(w.lines.filter(l => l.includes("db.background_deferred"))).toHaveLength(1);
      expect(w.lines.filter(l => l.includes("db.background_resumed"))).toHaveLength(1);
    } finally { lock.kill(); w.restore(); }
  });

  // A second connection on the same file, in this process: SQLite's own lock table makes it contend as another
  // process's would. Holds the write lock until released.
  function inProcessLock() {
    const other = new Database(join(dir, "bus.db"));
    other.exec("BEGIN IMMEDIATE");
    return { release: () => { other.exec("ROLLBACK"); other.close(); } };
  }
  const timeout = () => (opened.db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
  // BEGIN attempts at a site, success or failure: every one is observed in the BEGIN-wait histogram.
  const begins = (site: Parameters<typeof beginWaitTotals>[0]) => beginWaitTotals(site).count;

  test("the busy timeout reads 5000 after a background BEGIN that succeeded and one that failed", async () => {
    const { repo } = opened;
    expect(timeout()).toBe(5000);
    await atSite("retention", () => background(() => write(repo)));
    expect(timeout()).toBe(5000);
    const lock = inProcessLock();
    try {
      expect(isBusy(await atSite("retention", () => background(() => write(repo))).then(() => null, (e: unknown) => e))).toBe(true);
      expect(timeout()).toBe(5000);
    } finally { lock.release(); }
  });

  test("a request write under the lock still waits, and its wait goes to the histogram and the slow-BEGIN line", async () => {
    const { repo } = opened;
    const w = warnings();
    const lock = await holdLock(400);
    try {
      const before = beginWaitTotals("alias");
      const began = performance.now();
      await atSite("alias", () => write(repo));
      expect(performance.now() - began).toBeGreaterThanOrEqual(300);
      const after = beginWaitTotals("alias");
      expect(after.count).toBe(before.count + 1);
      expect(after.sum - before.sum).toBeGreaterThanOrEqual(0.3);
      const slow = w.lines.filter(l => l.includes("db.begin_wait"));
      expect(slow).toHaveLength(1);
      expect(JSON.parse(slow[0].slice(slow[0].indexOf("{")))).toMatchObject({ site: "alias", category: "contention" });
      await lock.done();
    } finally { lock.kill(); w.restore(); }
  });

  test("a deferred background post returns false without throwing or logging, idle and waited; the holder's post gets the short wait", async () => {
    const { repo } = opened;
    const errors = spyOn(console, "error");
    const w = warnings();
    const insert = (tx: Parameters<Parameters<Repo["write"]>[0]>[0]) => repo.messages.insert(tx, "a@example.com/fe", "user", "b@example.com/be", "p", null);
    try {
      const lock = inProcessLock();
      try {
        // Idle queue: the probe fails busy and returns false; inside the window the next is refused before BEGIN.
        expect(atSite("settle", () => background(() => repo.post(insert)))).toBe(false);
        const n = begins("settle");
        expect(atSite("settle", () => background(() => repo.post(insert)))).toBe(false);
        expect(begins("settle")).toBe(n);
      } finally { lock.release(); }
      // Close the window with a request write. Then a waited post and a background write queue behind a body; the
      // lock is taken as the body commits, so the post's probe fails busy (quietly) and the write behind it is refused
      // at its start.
      await write(repo);
      let releaseBody!: () => void;
      const gate = new Promise<void>(r => { releaseBody = r; });
      let lock2: { release: () => void } | undefined;
      const blocker = repo.write(async () => { await gate; }, () => { lock2 = inProcessLock(); });
      expect(atSite("settle", () => background(() => repo.post(insert)))).toBe(false);
      const behind = atSite("settle", () => background(() => write(repo))).then(() => null, (e: unknown) => e);
      releaseBody();
      await blocker;
      try { expect(isDeferred(await behind)).toBe(true); } finally { lock2?.release(); }
      // The holder's post (from a committed callback): a background one waits BACKGROUND_BUSY_MS, not the timeout.
      await write(repo);
      await Bun.sleep(BACKOFF_FIRST_MS + 50);
      let holder: { ran: boolean; ms: number } | undefined;
      await repo.write(() => undefined, () => {
        const lock3 = inProcessLock();
        const began = performance.now();
        try { holder = { ran: atSite("settle", () => background(() => repo.post(insert))), ms: performance.now() - began }; } finally { lock3.release(); }
      });
      expect(holder!.ran).toBe(false);
      expect(holder!.ms).toBeLessThan(BACKGROUND_BUSY_MS + 200);
      await Bun.sleep(10);
      expect(errors.mock.calls.map(c => String(c[0])).filter(l => l.includes("failed"))).toEqual([]);
      expect(opened.db.query("SELECT COUNT(*) AS n FROM messages WHERE body = 'p'").get()).toEqual({ n: 0 });
    } finally { errors.mockRestore(); w.restore(); }
  });

  test("the mark covers the call only: a background write's body, its committed and what they queue are unmarked", async () => {
    const { repo } = opened;
    const seen: Record<string, boolean> = {};
    let nested: Promise<unknown> | undefined;
    await atSite("retention", () => background(() => repo.write(tx => {
      seen.body = isBackground();
      return repo.messages.insert(tx, "a@example.com/fe", "user", "b@example.com/be", "m", null);
    }, () => {
      seen.committed = isBackground();
      nested = repo.write(() => { seen.nested = isBackground(); expect(timeout()).toBe(5000); });
    })));
    await nested;
    expect(seen).toEqual({ body: false, committed: false, nested: false });
    // Under a lock, the write queued from that committed is a request write: it is not refused inside the window.
    const lock = inProcessLock();
    try {
      expect(isBusy(await atSite("retention", () => background(() => write(repo))).then(() => null, (e: unknown) => e))).toBe(true);
    } finally { lock.release(); }
    let inner: Promise<unknown> | undefined;
    const err = await atSite("retention", () => background(() => repo.write(() => undefined, () => { inner = write(repo); }))).then(() => null, (e: unknown) => e);
    expect(isDeferred(err)).toBe(true);
    expect(inner).toBeUndefined();
    await write(repo);
    await atSite("retention", () => background(() => repo.write(() => undefined, () => { inner = write(repo); })));
    await expect(inner!).resolves.toBeDefined();
  });

  test("the release touch under a lock makes at most one BEGIN attempt per window, and lands after the release", async () => {
    const { repo } = opened;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const w = warnings();
    try {
      const r = createClientReleaseRecorder(repo);
      const callers = Array.from({ length: 20 }, (_, i): GateCaller => ({ userId: 1, kind: "session", id: i + 1, email: "a@example.com", service: false }));
      const lock = inProcessLock();
      const n = begins("touch");
      try {
        for (const c of callers) await r.record(c, "4.1.0");
      } finally { lock.release(); }
      expect(begins("touch") - n).toBe(1);
      expect(opened.db.query("SELECT COUNT(*) AS n FROM client_releases").get()).toEqual({ n: 0 });
      // Owed still: once the window has passed, the next request's touch writes it.
      await Bun.sleep(BACKOFF_FIRST_MS + 50);
      for (const c of callers) await r.record(c, "4.1.0");
      expect(opened.db.query("SELECT COUNT(*) AS n FROM client_releases").get()).toEqual({ n: 20 });
    } finally { errors.mockRestore(); w.restore(); }
  });

  // Old and new messages, the old ones dated past a one-day window.
  async function seedMessages(repo: Repo, db: ReturnType<typeof openDatabase>["db"]) {
    await seed(repo, async tx => {
      for (let i = 0; i < 6; i++) {
        const m = await repo.messages.insert(tx, "a@example.com/fe", "user", "b@example.com/be", `m${i}`, null);
        if (i % 2 === 0) db.run("UPDATE messages SET created_at = 0 WHERE id = ?", [m.id]);
      }
    });
    return () => (db.query("SELECT body FROM messages ORDER BY body").all() as { body: string }[]).map(r => r.body);
  }
  const config = { messageRetentionDays: 1, auditRetentionDays: 1 } as Config;

  test("a retention step deferred by the lock retries and deletes exactly the rows a clean run deletes", async () => {
    const clean = openDatabase(join(dir, "clean.db"), { blobDir: join(dir, "clean-blobs") });
    const errors = spyOn(console, "error");
    const w = warnings();
    try {
      const cleanRows = await seedMessages(clean.repo, clean.db);
      await runRetention(clean.repo, config);
      const expected = cleanRows();
      expect(expected).toEqual(["m1", "m3", "m5"]);

      const rows = await seedMessages(opened.repo, opened.db);
      const before = queueDeferredCount("retention");
      const lock = await holdLock(600);
      try {
        await runRetention(opened.repo, config);
        await lock.done();
      } finally { lock.kill(); }
      expect(rows()).toEqual(expected);
      expect(queueDeferredCount("retention") - before + w.lines.filter(l => l.includes("db.background_deferred")).length).toBeGreaterThan(0);
      expect(w.lines.filter(l => l.includes("db.background_resumed"))).toHaveLength(1);
      expect(errors.mock.calls.map(c => String(c[0])).filter(l => l.includes("retention"))).toEqual([]);
    } finally {
      errors.mockRestore();
      w.restore();
      await clean.repo.close();
    }
  });
});

describe("retention's bounded retry", () => {
  test("a step deferred every time is tried RETENTION_DEFER_ATTEMPTS times on doubling waits, then given up; the rest still run", async () => {
    const waits: number[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => { waits.push(ms ?? 0); queueMicrotask(fn); return 0; }) as unknown as typeof setTimeout);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const attempts = new Map<string, number>();
    let step = 0;
    // The first step (messages) is deferred every time; every other step's write succeeds.
    const repo = new Proxy({} as Repo, {
      get: (_, key) => key === "write" ? (_fn: unknown) => {
        // The step retries before the pass moves on, so the first RETENTION_DEFER_ATTEMPTS writes are all its own.
        const n = ++step <= RETENTION_DEFER_ATTEMPTS ? "messages" : "other";
        attempts.set(n, (attempts.get(n) ?? 0) + 1);
        return n === "messages" ? Promise.reject(new BackgroundDeferredError()) : Promise.resolve();
      } : key === "storage" ? { reclaimFreePages: () => Promise.resolve({ reclaimed: 0, free: 0, autoVacuum: true }) } : undefined,
    });
    try {
      await runRetention(repo, { messageRetentionDays: 1, auditRetentionDays: 1 } as Config, Date.now(), undefined, () => false).catch(() => {});
      expect(attempts.get("messages")).toBe(RETENTION_DEFER_ATTEMPTS);
      // The waits double from BACKOFF_FIRST_MS to BACKOFF_MAX_MS, slept in slices a stop can cut short.
      const total = [BACKOFF_FIRST_MS, 500, 1000, 2000, 4000, BACKOFF_MAX_MS, BACKOFF_MAX_MS, BACKOFF_MAX_MS, BACKOFF_MAX_MS].reduce((a, b) => a + b);
      expect(waits.reduce((a, b) => a + b, 0)).toBe(total);
      expect(Math.max(...waits)).toBeLessThanOrEqual(100);
      expect(attempts.get("other")).toBeGreaterThanOrEqual(8);
      const lines = errors.mock.calls.map(c => String(c[0]));
      expect(lines).toContain(`[grayboard] retention gave up (messages) after ${RETENTION_DEFER_ATTEMPTS} deferred attempts`);
    } finally {
      timer.mockRestore();
      errors.mockRestore();
    }
  });
});

describe("retention's wait under a stop", () => {
  test("a stop during a deferred step's wait ends the pass within a slice, not the whole wait", async () => {
    let stop = false, calls = 0;
    const repo = new Proxy({} as Repo, {
      get: (_, key) => key === "write" ? () => { calls++; return Promise.reject(new BackgroundDeferredError()); } : undefined,
    });
    const began = performance.now();
    // The stop lands 30 ms into the first 250 ms wait.
    setTimeout(() => { stop = true; }, 30);
    await runRetention(repo, { messageRetentionDays: 1, auditRetentionDays: 1 } as Config, Date.now(), undefined, () => stop);
    expect(calls).toBe(1);
    expect(performance.now() - began).toBeLessThan(200);
  });
});

describeSqlite("a hosted server under another process's write lock", () => {
  test("its timer makes no more than one BEGIN attempt per window, an unauthenticated route answers throughout, and the heartbeat lands after", async () => {
    const srv = await TestServer.open();
    const w = warnings();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const sites = ["heartbeat", "sweep", "reconcile"] as const;
      const attempts = () => sites.reduce((n, s) => n + beginWaitTotals(s).count, 0);
      const alive = () => {
        const db = new Database(srv.dbPath, { readonly: true });
        try { return (db.query("SELECT value FROM server_state WHERE key = 'alive_at'").get() as { value: number } | null)?.value ?? 0; } finally { db.close(); }
      };
      const script = `import { Database } from "bun:sqlite";
        const db = new Database(process.argv[1]); db.exec("PRAGMA busy_timeout = 5000"); db.exec("BEGIN IMMEDIATE"); console.log("locked");
        await Bun.sleep(3000); db.exec("ROLLBACK"); db.close();`;
      const child = Bun.spawn([process.execPath, "-e", script, srv.dbPath], { stdout: "pipe", stderr: "pipe" });
      try {
        const reader = child.stdout.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
        reader.releaseLock();
        const before = attempts();
        let slowest = 0;
        while (child.exitCode === null) {
          const began = performance.now();
          expect((await fetch(`${srv.base}/healthz`)).status).toBe(200);
          slowest = Math.max(slowest, performance.now() - began);
          await Bun.sleep(100);
        }
        expect(await child.exited).toBe(0);
        // Windows of 250 ms doubling to 5 s cover a 3 s hold in five probes; without the backoff the timer's 250 ms
        // ticks and 1 s heartbeat would each have waited out the 5 s busy timeout.
        expect(attempts() - before).toBeLessThanOrEqual(6);
        expect(slowest).toBeLessThan(1000);
        const released = Date.now();
        await until(() => alive() >= released, 10_000, "a heartbeat after the release");
      } finally { child.kill(); await child.exited; }
    } finally {
      errors.mockRestore();
      w.restore();
      await srv.stop();
    }
  }, 30_000);
});
