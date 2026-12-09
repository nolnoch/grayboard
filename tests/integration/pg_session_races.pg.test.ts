// #807 P3 C11a: session races on Postgres through a real server (tests/support/pg_server.ts, its pool gb-test-b): the
// store-level E3/E4 of src/server/session_end.pg.test.ts, with one side a real request. One server can't race itself (one write queue), so the other side is a separate store on the server's
// database (A, gb-test-a) running the server's own composed code over its Repo (`srv.app.repo`) on A's Tx, as a second
// pod would. In tests/support/pg_race.ts raceRequest's shape: A holds its transaction open, the request runs until it
// is blocked on a lock or settles, then A commits. The end state is asserted before `waited`, so a race whose lock is
// gone fails on what it broke (a hold or a child on an ended session), not on a timeout.
// Without GRAYBOARD_TEST_PG_URL they skip.
import { expect, setDefaultTimeout, test } from "bun:test";
import { SubscriberError } from "../../adapters/hosted-core/src/wire.ts";
import { boardAccess } from "../../src/server/access.ts";
import { ApplicationError } from "../../src/server/application.ts";
import type { Repo } from "../../src/server/db.ts";
import { endSessionServer } from "../../src/server/session_end.ts";
import { pgCoreAuditSink } from "../../src/server/store/pg/audit.ts";
import { makePgTransactions } from "../../src/server/store/pg/tx.ts";
import type { Tx } from "../../src/server/store/tx_base.ts";
import { describePg } from "../support/pg.ts";
import { blockedOrSettled, committed, gate, holdCall, outcome, raceRequest, settle, type Settled } from "../support/pg_race.ts";
import { pgServers } from "../support/pg_server.ts";

// Above the pool's 5 s lock_timeout (pg/tx.ts), so a wait a broken lock leaves fails 55P03 or 40P01, not on Bun's timeout.
setDefaultTimeout(30_000);

const W = "w@example.com";
const LIMITS = { hostedRequestLimit: { burst: 10_000, perSec: 10_000 } };

// One server on side b, and A: a store on its database labelled gb-test-a, closed before the server and the drop.
async function world() {
  const pg = await pgServers(1, { sides: ["b"], overrides: LIMITS });
  const a = makePgTransactions(pg.db.url, { max: 2, applicationName: "gb-test-a" });
  const srv = pg.servers[0]!;
  return {
    pg, a, p: { db: pg.db, a }, srv, repo: srv.app.repo, sql: pg.db.sql,
    async [Symbol.asyncDispose]() { try { await a.close(); } finally { await pg[Symbol.asyncDispose](); } },
  };
}

const end = (repo: Repo, id: string) => (tx: Tx) => {
  const now = Date.now();
  return endSessionServer(repo, boardAccess(repo, "team"), tx, id, { why: "revoked", now, audit: pgCoreAuditSink(tx, now) });
};

// A refusal's code: an application session's ApplicationError, a subscriber tool's SubscriberError.
const refused = (s: Settled<unknown>) =>
  !s.ok && (s.error instanceof ApplicationError || s.error instanceof SubscriberError) ? `refused ${s.error.code}` : outcome(s);

describePg("session end races through the server (Postgres)", () => {
  // E4 through the server, end first: an ID's end (revoke's endIdsIn runs endSessionServer, held on A) against that
  // session's own bind request. Mutation: take without its lockLive (pg/bindings.ts; the hold lands on the ended ID and
  // outlives it). The reverse order has no request to drive it: an ID's end is never a request of its own (startup's
  // leftovers and a revoke's endIdsIn), and session_end.pg.test.ts E4 covers it at the store.
  test("E4: a session's bind while its ID's end is in flight waits on the ids row, then takes nothing", async () => {
    await using w = await world();
    const s = await w.srv.connected(await w.srv.login(W), "be");
    const r = await raceRequest(w.p, end(w.repo, s.id), () => s.bind("fe"));
    expect(committed(r.a)).toMatchObject({ ended: true, held: [`${W}/be`] });
    // take answers null on the ended ID, and the bind names the end, not a holder.
    expect(refused(r.b)).toBe("refused id_ended");
    expect(await w.sql`SELECT address, id FROM alias_holds`).toEqual([]);
    expect((await w.sql`SELECT ended_at FROM ids WHERE id = ${s.id}`)[0]!.ended_at).not.toBeNull();
    expect(r.waited).toBe(true);
  });

  // E3's server shape. No server path registers a child under an ids-level root (registerId's rootId is the local
  // mode's): a hosted child registers through its root's session_register, and a hosted root's ID is never ended (its
  // ownership is the store's), so the root's end here is the hosted store's (store/pg/hosted.ts end), on A. End first:
  // the request's own settle (hosted.ts withGate) waits on the root's row, then finds it gone: only bind and
  // session_register's own body mint a session (#1690 §4), so the request is refused session_ended and nothing is
  // re-created. No mutation of its own (no lock here decides it; the next test's does): it pins that no child lands
  // under the ended ownership.
  test("E3: a root's session_register behind its ownership's end waits, then is refused session_ended; no child lands", async () => {
    await using w = await world();
    const root = await w.srv.hosted(W, "be");
    const R = root.id!;
    const old = (await w.repo.hosted.get(w.repo.read, R))!.ownership_id;
    const r = await raceRequest(w.p, tx => w.repo.hosted.end(tx, R, "closed", Date.now()), () => root.subscriberCall("session_register", { child: "kid-1" }));
    expect(committed(r.a)).toBe(true);
    expect(refused(r.b)).toBe("refused session_ended");
    expect(await w.sql`SELECT session_id FROM hosted_sessions`).toEqual([]);
    expect(await w.sql`SELECT id FROM ids WHERE root_id IS NOT NULL`).toEqual([]);
    expect((await w.sql`SELECT ended_at FROM hosted_ownerships WHERE id = ${old}`)[0]!.ended_at).not.toBeNull();
    expect(r.waited).toBe(true);
  });

  // The end lands inside the registration: the request is held at its transaction's first grant read (after it read
  // the root's ownership), the end commits on A, and the registration's root lock waits for it. Mutation: register
  // without the root's lock (hosted.ts attach `store.lock`: the child registers under the root the end deleted).
  test("E3: an ownership's end between a session_register's read of its root and its root lock: the lock waits, then the registration is refused session_ended", async () => {
    await using w = await world();
    const root = await w.srv.hosted(W, "be");
    const R = root.id!;
    // The request's second grantLive is its registration body's (the first is its settle's).
    const held = holdCall(w.repo.hosted, "grantLive", { skip: 1 });
    const ended = gate(), release = gate();
    let done = false, waitEvent: string | null = null, a: Promise<Settled<boolean>> | undefined;
    const b = settle(root.subscriberCall("session_register", { child: "kid-1" })).finally(() => { done = true; });
    try {
      await Promise.race([held.reached, b]);
      a = settle(w.a.write(async tx => {
        const v = await w.repo.hosted.end(tx, R, "closed", Date.now());
        ended.open();
        await release.wait;
        return v;
      }));
      await Promise.race([ended.wait, a]);
      held.open();
      waitEvent = await blockedOrSettled(w.pg, () => done, "the registration blocked on the root's row, or settled");
    } finally {
      held.open();
      release.open();
      held.undo();
    }
    expect(committed(await a!)).toBe(true);
    // hosted.ts attach: the locked root is gone, so it ended after the gate read it (#1690 §2).
    expect(refused(await b)).toBe("refused session_ended");
    expect(await w.sql`SELECT session_id FROM hosted_sessions WHERE root_session_id IS NOT NULL`).toEqual([]);
    expect(await w.sql`SELECT id FROM ids WHERE root_id IS NOT NULL`).toEqual([]);
    expect(waitEvent).not.toBeNull();
  });
});
