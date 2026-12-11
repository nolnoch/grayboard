// The Postgres instance lock's state machine (#1754 spec §8, unit): instance_lock.ts over a stand-in LockOps, a manual
// monotonic clock and manual timers. The statements themselves run against Postgres in instance_lock.pg.test.ts.
import { expect, test } from "bun:test";
import { manualClock } from "../../../../tests/support/manual_clock.ts";
import { CHECK_MS, CHECK_TIMEOUT_MS, FENCE_MS, InstanceLockUnverified, PgInstanceLockHeld, takePgInstanceLock, type Backend, type LockOps, type Me, type Retake } from "./instance_lock.ts";

const ME: Me = { instance_id: "me", pid: 42, host: "box", release: "9.9.9", started_at: 0 };
const OURS: Backend = { pid: 100, start: "2026-12-11 00:00:00+00" };

type Pending<T> = { resolve(v: T): void; reject(e: unknown): void };

// A scriptable LockOps: `held` answers each check (a value, an error, or "hang" until answered by hand), `retakes`
// is the queue of retake results.
function harness(opts: { take?: Awaited<ReturnType<LockOps["take"]>>; writeHolder?: Backend | undefined } = {}) {
  const clock = manualClock();
  const s = {
    held: true as boolean | Error | "hang",
    hung: [] as Pending<boolean>[],
    retakes: [] as Retake[],
    calls: { held: 0, heldWith: [] as (Me | undefined)[], retake: 0, reset: 0, close: 0, terminate: [] as Backend[] },
    lost: [] as Error[],
    logs: [] as string[],
    events: { retake: 0, checkFailed: 0, fencedWrite: 0 },
    onclose: (_e: Error | null) => {},
  };
  const ops = (onclose: (e: Error | null) => void): LockOps => {
    s.onclose = onclose;
    return {
      take: async () => opts.take ?? { got: true },
      settings: async () => ({ backend: String(OURS.pid), tcp_keepalives_idle: "10", tcp_keepalives_interval: "5", tcp_keepalives_count: "3", tcp_user_timeout: "25000" }),
      writeHolder: async () => "writeHolder" in opts ? opts.writeHolder : OURS,
      held: (me) => {
        s.calls.held++;
        s.calls.heldWith.push(me);
        const h = s.held;
        if (h === "hang") return new Promise<boolean>((resolve, reject) => s.hung.push({ resolve, reject }));
        return h instanceof Error ? Promise.reject(h) : Promise.resolve(h);
      },
      retake: async () => { s.calls.retake++; const r = s.retakes.shift(); if (!r) throw new Error("no scripted retake"); return r; },
      terminate: async (b) => { s.calls.terminate.push(b); },
      // As Bun's close does, a reset rejects the statement in flight on the old connection.
      reset: () => { s.calls.reset++; for (const p of s.hung.splice(0)) p.reject(new Error("connection closed")); },
      close: async () => { s.calls.close++; },
    };
  };
  const start = () => takePgInstanceLock("postgres://unused", {
    onLost: e => { s.lost.push(e); }, ops, now: clock.now, timers: clock, me: ME, wallNow: () => 1_000_000,
    log: line => { s.logs.push(line); },
    events: { retake: () => { s.events.retake++; }, checkFailed: () => { s.events.checkFailed++; }, fencedWrite: () => { s.events.fencedWrite++; } },
  });
  return { s, advance: clock.advance, flush: clock.flush, start, setNow: clock.set };
}

test("a held lock stays verified across checks", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  await h.advance(60_000);
  expect(h.s.calls.held).toBe(60_000 / CHECK_MS);
  expect(lock.state()).toBe("held");
  expect(lock.verifiedAgeMs()).toBe(0);
  expect(() => lock.fence()).not.toThrow();
  expect(h.s.lost).toEqual([]);
  await lock.close();
});

test("the start is refused while another server holds the lock, naming the holder, and the connection closes", async () => {
  const h = harness({ take: { got: false, holder: { pid: 7, start: "s", client_addr: "10.0.0.9", row: { instance_id: "x", pid: 99, host: "other-host", release: "4.2.0", started_at: 0 } } } });
  const e = await h.start().then(() => undefined, (err: Error) => err);
  expect(e).toBeInstanceOf(PgInstanceLockHeld);
  expect(e!.message).toContain("pid 99 on host other-host, release 4.2.0");
  expect(e!.message).toContain("Postgres backend 7 from 10.0.0.9");
  expect(h.s.calls.close).toBe(1);
});

test("writeHolder refuses the start when the lock's backend no longer holds the lock", async () => {
  const h = harness({ writeHolder: undefined });
  const lock = await h.start();
  await expect(lock.writeHolder()).rejects.toThrow("no longer holds the lock");
  await lock.close();
});

test("a re-take whose row is ours resumes; one whose row is another server's calls onLost", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = false;
  h.s.retakes.push({ kind: "ours", backend: { pid: 101, start: "later" } });
  await h.advance(CHECK_MS);
  expect(h.s.events.retake).toBe(1);
  expect(h.s.logs.some(l => l.includes("re-took the instance lock after its connection dropped (backend 100 -> 101)"))).toBe(true);
  expect(lock.state()).toBe("held");
  expect(h.s.lost).toEqual([]);

  h.s.retakes.push({ kind: "other", row: { instance_id: "x", pid: 99, host: "other-host", release: "4.2.0", started_at: 0 } });
  await h.advance(CHECK_MS);
  expect(h.s.lost.length).toBe(1);
  expect(h.s.lost[0]!.message).toContain("another server (pid 99 on host other-host");
  expect(h.s.lost[0]!.message).toContain("(this server: instance me)");
  expect(() => lock.fence()).toThrow(InstanceLockUnverified);
  await lock.close();
});

test("our own unreaped backend is terminated, then re-taken in the same check", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = false;
  h.s.retakes.push({ kind: "held", holder: { ...OURS, client_addr: null } }, { kind: "ours", backend: { pid: 102, start: "later" } });
  await h.advance(CHECK_MS);
  expect(h.s.calls.terminate.map(b => ({ pid: b.pid, start: b.start }))).toEqual([OURS]);
  expect(h.s.calls.retake).toBe(2);
  expect(h.s.events.retake).toBe(1);
  expect(lock.state()).toBe("held");
  expect(h.s.lost).toEqual([]);
  await lock.close();
});

test("a lock held by another backend calls onLost, naming the holder; a pid match alone isn't ours", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = false;
  // Our pid, reused by another backend: backend_start tells them apart.
  h.s.retakes.push({ kind: "held", holder: { pid: OURS.pid, start: "another start", client_addr: "10.0.0.9" } });
  await h.advance(CHECK_MS);
  expect(h.s.calls.terminate).toEqual([]);
  expect(h.s.lost.length).toBe(1);
  expect(h.s.lost[0]!.message).toContain("another server holds the instance lock");
  expect(h.s.lost[0]!.message).toContain("Postgres backend 100 from 10.0.0.9");
  await lock.close();
});

test("writes are fenced past 15 s unverified, /healthz's state follows, and a good check lifts it", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = new Error("connection refused");
  await h.advance(FENCE_MS);
  expect(h.s.events.checkFailed).toBe(3);
  // Exactly at the boundary still passes: the fence is strictly past it.
  expect(() => lock.fence()).not.toThrow();
  expect(lock.state()).toBe("held");
  h.setNow(FENCE_MS + 1);
  expect(() => lock.fence()).toThrow(InstanceLockUnverified);
  expect(h.s.events.fencedWrite).toBe(1);
  expect(lock.state()).toBe("unverified");
  // Logged once per unverified period, not per failure.
  expect(h.s.logs.filter(l => l.includes("instance lock check failed")).length).toBe(1);

  h.s.held = true;
  await h.advance(CHECK_MS);
  expect(lock.state()).toBe("held");
  expect(() => lock.fence()).not.toThrow();
  expect(h.s.logs.some(l => l.includes("verified again; writes resume"))).toBe(true);
  expect(h.s.lost).toEqual([]);
  await lock.close();
});

test("a paused process is fenced on resume before any tick runs", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.setNow(FENCE_MS * 4);
  expect(() => lock.fence()).toThrow(InstanceLockUnverified);
  await lock.close();
});

test("a timed-out check leaves the connection alone until fenced; a check hung past the fence replaces it", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = "hang";
  await h.advance(CHECK_MS + CHECK_TIMEOUT_MS);
  expect(h.s.events.checkFailed).toBe(1);
  expect(h.s.logs.some(l => l.includes(`not answered within ${CHECK_TIMEOUT_MS / 1000} s`))).toBe(true);
  expect(h.s.calls.reset).toBe(0);
  expect(h.s.calls.close).toBe(0);
  // At most one check in flight: the 10 s and 15 s ticks start none.
  await h.advance(FENCE_MS - CHECK_MS - CHECK_TIMEOUT_MS);
  expect(h.s.calls.held).toBe(1);
  expect(h.s.calls.reset).toBe(0);
  // The 20 s tick: fenced, and the check hung past its timeout.
  await h.advance(CHECK_MS);
  expect(h.s.calls.reset).toBe(1);
  // The next tick checks on the fresh connection.
  h.s.held = true;
  await h.advance(CHECK_MS);
  expect(h.s.calls.held).toBe(2);
  expect(lock.state()).toBe("held");
  await lock.close();
});

test("onclose runs a check at once, and only one is ever in flight", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = "hang";
  h.s.onclose(new Error("connection closed"));
  await h.flush();
  expect(h.s.calls.held).toBe(1);
  h.s.onclose(new Error("connection closed"));
  await h.flush();
  expect(h.s.calls.held).toBe(1);
  // The onclose that arrived in flight checks again as that check settles.
  h.s.held = true;
  h.s.hung.shift()!.resolve(true);
  await h.flush();
  expect(h.s.calls.held).toBe(2);
  h.s.onclose(null);
  await h.flush();
  expect(h.s.calls.held).toBe(3);
  // A tick during a flight doesn't queue another.
  h.s.held = "hang";
  await h.advance(CHECK_MS);
  expect(h.s.calls.held).toBe(4);
  await h.advance(CHECK_MS);
  h.s.held = true;
  h.s.hung.shift()!.resolve(true);
  await h.flush();
  expect(h.s.calls.held).toBe(4);
  await lock.close();
});

test("a check passes only on the row too once written: it asks with this instance, before the row without", async () => {
  const h = harness();
  const lock = await h.start();
  await h.advance(CHECK_MS);
  await lock.writeHolder();
  await h.advance(CHECK_MS);
  expect(h.s.calls.heldWith).toEqual([undefined, ME]);
  await lock.close();
});

test("a pass dates from when its check was sent: one answered after a freeze leaves the server fenced", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = "hang";
  await h.advance(CHECK_MS);
  // Frozen with the answer in hand; resumed a minute later, it arrives.
  h.setNow(CHECK_MS + 60_000);
  h.s.hung.shift()!.resolve(true);
  await h.flush();
  expect(() => lock.fence()).toThrow(InstanceLockUnverified);
  expect(lock.verifiedAgeMs()).toBe(60_000);
  await lock.close();
});

test("a check that finds the lock not held fences at once, until a re-take verifies", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = false;
  // No scripted retake: it fails.
  await h.advance(CHECK_MS);
  expect(h.s.calls.retake).toBe(1);
  expect(() => lock.fence()).toThrow("doesn't hold the instance lock");
  expect(h.s.events.fencedWrite).toBe(1);
  expect(lock.state()).toBe("unverified");
  // A failed re-take while fenced replaces the connection.
  expect(h.s.calls.reset).toBe(1);
  h.s.retakes.push({ kind: "ours", backend: { pid: 103, start: "later" } });
  await h.advance(CHECK_MS);
  expect(lock.state()).toBe("held");
  expect(() => lock.fence()).not.toThrow();
  expect(h.s.lost).toEqual([]);
  await lock.close();
});

test("onLost fires once and the checks stop; close stops them too and closes the connection", async () => {
  const h = harness();
  const lock = await h.start();
  await lock.writeHolder();
  h.s.held = false;
  h.s.retakes.push({ kind: "held", holder: { pid: 7, start: "s", client_addr: null } });
  await h.advance(CHECK_MS);
  expect(h.s.lost.length).toBe(1);
  const checks = h.s.calls.held;
  h.s.onclose(new Error("gone"));
  await h.advance(CHECK_MS * 6);
  expect(h.s.calls.held).toBe(checks);
  expect(h.s.lost.length).toBe(1);
  await lock.close();
  expect(h.s.calls.close).toBe(1);

  const h2 = harness();
  const lock2 = await h2.start();
  await lock2.writeHolder();
  await lock2.close();
  await lock2.close();
  expect(h2.s.calls.close).toBe(1);
  await h2.advance(CHECK_MS * 6);
  expect(h2.s.calls.held).toBe(0);
});

test("before the row is written a dropped lock isn't re-taken: writeHolder decides", async () => {
  const h = harness();
  const lock = await h.start();
  h.s.held = false;
  await h.advance(CHECK_MS * 2);
  expect(h.s.calls.retake).toBe(0);
  expect(h.s.lost).toEqual([]);
  await lock.close();
});
