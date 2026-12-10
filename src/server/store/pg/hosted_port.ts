// The hosted-session ends the OAuth and identity stores call on Postgres (#807 P3 C4b, c4-scope decisions 2 and 3):
// a revoked grant ends every hosted session on it, and a disable or revoke-all ends every session of the user, in the
// caller's transaction, as db.ts endHostedWhere does on SQLite. `makePgHostedEnds` implements it over the Postgres
// hosted store (pg/hosted.ts, #807 P3 C8b1); a store whose tests don't need it passes `noHosted`. Each call runs on
// the `tx` it is given, after the statement that revoked the grant or locked the user, so a hosted session inserted
// under that grant or user by a transaction that committed first is seen.
//
// Order: both ends run after the grant revoke. revokeGrant updates the grant, then calls endForGrant; a disable or
// revoke-all (pg/identity.ts revokeUser) updates the user's grants, then calls endForUser. One lock order, grant row
// before hosted rows, so a token revoke racing a disable can't deadlock (40P01) the way grant-then-hosted against
// hosted-then-grant does; and the hosted insert, which reads its grant FOR SHARE first (`grantLive`), waits for either
// revoke and then sees the grant revoked rather than ending up behind a hosted end that already ran. SQLite's single
// writer orders the two whatever db.ts does.
//
// Also the hosted store's own port: a released child's ID end (PgSessionEndPort).
import type { HostedEnd } from "../../hosted-types.ts";
import type { HostedStore } from "../hosted.ts";
import type { SessionEndPort } from "../session_end.ts";
import type { Tx } from "../tx_base.ts";
import { pgOf } from "./tx.ts";

export type PgHostedEnds = {
  endForGrant(tx: Tx, grantId: string, now: number): Promise<void>;
  endForUser(tx: Tx, userId: number, reason: Extract<HostedEnd, "revoked" | "disabled">, now: number): Promise<void>;
  // An actor's revoke (#1691 §2): its live roots, found by their handles, after the revoke locked the actor row.
  endForActor(tx: Tx, actorId: string, now: number): Promise<void>;
};

// For stores whose tests don't exercise hosted sessions: ends nothing.
export const noHosted: PgHostedEnds = { endForGrant: async () => {}, endForUser: async () => {}, endForActor: async () => {} };

// The session end the Postgres hosted store ends a released child's ID through (#807 P3 C8 decision 7): the server's
// end composed over the Repo's groups (src/server/session_end.ts sessionEndPort), injected so the store imports no
// application code; the same port SQLite's hosted store takes (store/session_end.ts SessionEndPort). Its `audit` is
// awaited (#807 P3 C10 Q3): the store passes the sink that writes id.ended to access_log on the end's Tx (pg/audit.ts
// pgCoreAuditSink). It may wait on row locks held by in-flight writes for the ended IDs, bounded by the pool's
// `lock_timeout` (pg/tx.ts); it takes nothing SKIP LOCKED, which would leave a claim or hold on an ended ID (#807 P3
// C10 Q9). The lock order is session_end.ts's.
export type PgSessionEndPort = SessionEndPort;

// The port for makePgHosted({ sessionEnd }) before its Repo exists (#807 P3 C10d2-b): the hosted store is one of the
// Repo's groups and the end closes over the Repo, so the composition (C11's makePgRepo) passes
// `deferredSessionEnd(() => port ??= sessionEndPort(humanReach)(repo))`, as db.ts openDatabase does on SQLite.
export function deferredSessionEnd(get: () => SessionEndPort): PgSessionEndPort {
  return { end: (tx, id, opts) => get().end(tx, id, opts) };
}

// The revokes' ends over the hosted store's `end`: every root on the grant, or of the user, locked in session_id order
// (one order against another revoke), then each ended with its children. Roots only: a child's grant is its root's
// (attach rewrites every row of an ownership), and only children park, so SQLite's `parked_at IS NULL` adds nothing.
export function makePgHostedEnds(store: HostedStore): PgHostedEnds {
  const endAll = async (tx: Tx, rows: { session_id: string }[], reason: HostedEnd, now: number) => {
    for (const { session_id } of rows) await store.end(tx, session_id, reason, now);
  };
  return {
    async endForGrant(tx, grantId, now) {
      await endAll(tx, await pgOf(tx)`SELECT session_id FROM hosted_sessions
        WHERE grant_id = ${grantId} AND root_session_id IS NULL ORDER BY session_id FOR UPDATE`, "revoked", now);
    },
    async endForUser(tx, userId, reason, now) {
      await endAll(tx, await pgOf(tx)`SELECT session_id FROM hosted_sessions
        WHERE user_id = ${userId} AND root_session_id IS NULL ORDER BY session_id FOR UPDATE`, reason, now);
    },
    async endForActor(tx, actorId, now) {
      await endAll(tx, await pgOf(tx)`SELECT s.session_id FROM hosted_sessions s JOIN hosted_handles h ON h.session_id = s.session_id
        WHERE h.actor_id = ${actorId} AND h.ended_at IS NULL AND h.root_session_id IS NULL ORDER BY s.session_id FOR UPDATE OF s`, "actor_revoked", now);
    },
  };
}
