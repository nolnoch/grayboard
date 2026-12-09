// The hosted sessions group's interface (#807 P3 C8a, docs/future/postgres-server.md D2): the live rows of hosted roots
// and children, their ownerships, lost holds, the server's liveness and the hosted facts on `ids`, which Repo (db.ts)
// composes with its write queue and change notices (`write`, `subscribe`) and the Postgres store (pg/) implements. The
// row types stay in hosted-types.ts, which re-exports this interface. Type-only imports, so a module under pg/ may
// import it (pg/isolation.test.ts).
import type { AuthContext, ChildEnd, EndedChild, HandleLookup, HostedEnd, HostedHandle, HostedLost, HostedSession, LostReader } from "../hosted-types.ts";
import type { Read, Tx } from "./tx_base.ts";

// grantExpired's rule on one row, which each store's end re-checks on the row it locked: a root whose attached grant
// expired by `now`, however recently seen (#1690 §2: every call attaches its grant, so an attach since the read keeps it).
export const grantExpiredDue = (row: HostedSession, now: number): boolean =>
  !row.root_session_id && row.grant_expires_at !== null && row.grant_expires_at <= now;

// The columns a row's `update` may change, each written only when the patch names it (#807 P3 C8 decision 2): a caller
// writes what it means to change, so a write from a row read earlier can't undo another writer's column.
export type HostedPatch = Partial<Pick<HostedSession, "grant_id" | "grant_expires_at" | "bind_gen" | "place" | "lease_deadline" | "last_seen_at" | "delivery_mode" | "delivery_source">>;

export interface HostedStore {
  // The store's reads all return promises, on the caller's handle (#807 P3 A7h1).
  get(r: Read, id: string): Promise<HostedSession | undefined>;
  // The rows of `ids` that exist, parked ones too, in one statement whatever the count (#1572: the backstop reconcile's
  // read of every watched row); in no particular order, each once however often its ID repeats. No IDs, no statement.
  getMany(r: Read, ids: readonly string[]): Promise<HostedSession[]>;
  // Lock order (#807 P3 C8, amended by the C8a audit): grant (`grantLive`), then the actor (`actorLive`), then a root's row, then a child's, then the
  // capacity lock, which is taken last and held the shortest. `lock(child)` locks its root first, so a body that locks
  // a child has its root too. register locks its root before the child; a parked child's wake locks it (settle) before
  // unpark's admit; a create takes only the capacity lock. The nested sweep inside `full()` runs while holding the
  // capacity lock, so on Postgres its end, childEnd and park skip a busy row rather than wait (`FOR UPDATE SKIP
  // LOCKED`; left to the next tick): the target row, and an end's child, hold and ids rows (pg/hosted.ts). Locks the
  // session-end port takes past those ids rows are not bounded and may still wait. Lockers of many roots (the queued
  // sweep, creditDowntime) are #808's. On SQLite the single writer serializes every body, so the three seams below take
  // no lock there (each still refuses a handle that isn't a live store Tx, a pool Read included); on Postgres they are
  // FOR SHARE, FOR UPDATE and an advisory lock. Each is taken in the body whose write it guards, before the read it
  // guards, and the guarded value is read again after it. Never inside a savepoint that may roll back unless what it
  // guards rolls back with it: on Postgres ROLLBACK TO frees the lock.
  // The row, locked for the rest of the body: a child's root first, then the child. What a caller that reads a row and
  // then writes it (or ends it, or inserts a child under it) reads it with.
  lock(tx: Tx, id: string): Promise<HostedSession | undefined>;
  // Admission's lock (`full()`): one for every count-then-insert, taken before the first count. A creating request
  // reads its row again after it, so a racer that inserted the same ID first is found rather than inserted twice.
  lockCapacity(tx: Tx): Promise<void>;
  // The grant's expires_at when it is unrevoked and unexpired at `now`, read so that its revoke waits for this body (or
  // this body for the revoke, then reads it revoked): a session written under it can't outlive the revoke's end. What
  // a row written under it records as grant_expires_at (#1683 B). Undefined for a missing or ended grant.
  grantLive(tx: Tx, grantId: string, now: number): Promise<number | undefined>;
  // Whether the actor is unrevoked (#1691 §2), read so that its revoke waits for this body (or this body for the
  // revoke, then reads it revoked), as grantLive: a root minted under it can't outlive the revoke's end.
  actorLive(tx: Tx, actorId: string): Promise<boolean>;
  // Whether the session ID is a hosted session's: a root's ownership row
  // stays after it ends; a child's row only while it is registered.
  owned(r: Read, id: string): Promise<boolean>;
  // Every row but parked children (#566): the row set the limits count (`counts`) and the sweeps scan. `get` still returns a
  // parked row, and `children` lists a root's children, parked or not.
  all(r: Read): Promise<HostedSession[]>;
  // What admission counts, without loading rows (#805): unparked rows on the server and the authContext's (user, client)
  // prefix's (#1690 §2): a principal's actors share its cap (#1691 §5).
  // The authContext's is O(the user's rows) on idx_hosted_user; the server's walks idx_hosted_parked, bounded by the
  // global row cap.
  counts(r: Read, context: Pick<AuthContext, "user_id" | "client_id">): Promise<{ total: number; context: number }>;
  // An ownership's unparked rows (idx_hosted_ownership): what a grant re-attach moves.
  ofOwnership(r: Read, ownership: number): Promise<HostedSession[]>;
  children(r: Read, root: string): Promise<HostedSession[]>;
  // A user's live roots, oldest first (#475): peer_list's unbound sessions are those holding nothing.
  roots(r: Read, user: number): Promise<HostedSession[]>;
  // Park an idle child (#566) last seen before `idleBefore`, so a touch committed after the sweep's read keeps it
  // active; whether it parked. Or make a parked one active again under its root's current grant and its expiry.
  park(tx: Tx, session: string, now: number, idleBefore: number): Promise<boolean>;
  unpark(tx: Tx, session: string, grant: string, grantExpiresAt: number | null, now: number): Promise<void>;
  insert(tx: Tx, row: HostedSession): Promise<void>;
  // The patch's columns only; an empty patch writes nothing.
  update(tx: Tx, id: string, patch: HostedPatch): Promise<void>;
  // Activity only: `last_seen_at`, observed by no one (#399).
  touch(tx: Tx, session: string, now: number): Promise<void>;
  // The sweep's candidates by query, not by scanning every row (#399): roots whose lease lapsed by `now`; idle
  // unparked rows (children, and roots with no lease, names held or not: #1690 §2's one clock) last seen before `cutoff`; disabled users' roots.
  expired(r: Read, now: number): Promise<HostedSession[]>;
  idle(r: Read, cutoff: number): Promise<HostedSession[]>;
  disabled(r: Read): Promise<HostedSession[]>;
  // Roots whose grant expired by `now` and that were last seen before `cutoff` (#1683 B, idx_hosted_grant_expiry): a
  // root's row keeps the old grant until its next attach while its calls run under the caller's live grant, so only an
  // idle one is gone.
  grantExpired(r: Read, now: number): Promise<HostedSession[]>;
  // The 4.0.0 cutover's (#1690 §10), at each start: roots with no hosted_handles row, which only an older release writes
  // (it minted none), and `clearWritesAs`, which clears every ids row's writes_as (only a removed tools-only hosted root
  // set it) and says how many it cleared, so no server reader of it remains.
  unhandled(r: Read): Promise<HostedSession[]>;
  clearWritesAs(tx: Tx): Promise<number>;
  start(tx: Tx, session: string, user: number, client: string, now: number): Promise<number>;
  // Session handles (#1690 §2), keyed by the SHA-256 of the secret (`hash`, hex). `mintHandle` records a new one, never
  // ended or presented; `handle` reads one with its session's row (absent once the session ended) in one indexed
  // query; `presentHandle` sets presented_at on a live one's first presentation, whether it did; `pruneHandles` deletes
  // the handles whose session ended before `endedBefore`, and says how many. `end` and `childEnd` end the handles of the rows they end.
  mintHandle(tx: Tx, hash: string, handle: Omit<HostedHandle, "presented_at" | "ended_at" | "end_reason">): Promise<void>;
  handle(r: Read, hash: string): Promise<HandleLookup | undefined>;
  presentHandle(tx: Tx, hash: string, now: number): Promise<boolean>;
  // An actor's root (#1691 §4): its live root's handle and row through the one-root index, else the handle of its
  // latest ended root while retained (pruneHandles), else undefined. One indexed query.
  actorRoot(r: Read, actorId: string): Promise<HandleLookup | undefined>;
  // Of `sessions`, the actor each one's handle was minted under (#1691 §4, peer_list's `actor`); a session minted
  // actor-less, or with no retained handle, is absent. One read on the handles' session_id key.
  actorsOf(r: Read, sessions: readonly string[]): Promise<Map<string, string>>;
  pruneHandles(tx: Tx, endedBefore: number): Promise<number>;
  // The authContext of the root whose idle end last released `address` (#1690 §7, hosted_idle_rebind_total): when the
  // name's latest bound, moved or released binding event is a release with reason idle at or after `since`, and that
  // root's handle is still retained. One read on the name's binding_events, joined to hosted_handles by session.
  idleReleaser(r: Read, address: string, since: number): Promise<{ user_id: number; client_id: string } | undefined>;
  // A root's end: its rows, its ownership, its holds and its children's IDs; false for a missing row, a child, or when
  // a guard fails on the row as the end locked it: `deadline` (an expiry) that the lease is still that deadline,
  // `idleBefore` (an idle end) that the row was last seen before it, and for a grant_expired end that the row is still
  // grantExpired's candidate at `now`, and for an unconfirmed end that the root's handle is live and still unpresented
  // (#1690 §2; on Postgres the handle row is locked first, so a presentation waits or is seen). Every end audits hosted.session_ended and ends
  // the handles of the root and its children with its reason.
  end(tx: Tx, session: string, reason: HostedEnd, now: number, deadline?: number, idleBefore?: number): Promise<boolean>;
  // A child's release, or a root's end (each of its children), ends the child's ID and its handle in the same
  // transaction. An eviction ends only a child still parked.
  childEnd(tx: Tx, session: string, now: number, reason: ChildEnd): Promise<void>;
  // The child IDs ended since the last take: the application's post-commit wakes and bounce deliveries.
  takeEnded(): EndedChild[];
  // A root's lost holds `reader` hasn't taken, oldest first (#453). `lose` records one in the revocation's
  // transaction (restating an alias already pending, for both readers); `lost` reads them; `tellLost` takes the
  // agent's; `reportLost` returns the Controller's, marking them reported; `seeLost` takes the reported ones (its
  // delivery_open: the Controller applied them before opening); `forgetLost` drops an alias the root bound again.
  // A take is one conditional statement, so two takers get each row once between them. A hold both readers took is
  // deleted.
  lose(tx: Tx, session: string, lost: HostedLost, now: number): Promise<void>;
  lost(r: Read, session: string, reader: LostReader): Promise<HostedLost[]>;
  tellLost(tx: Tx, session: string, now: number): Promise<HostedLost[]>;
  reportLost(tx: Tx, session: string, now: number): Promise<HostedLost[]>;
  seeLost(tx: Tx, session: string, now: number): Promise<HostedLost[]>;
  forgetLost(tx: Tx, session: string, alias: string): Promise<void>;
  // The server's last recorded liveness (epoch ms), absent before the first
  // heartbeat on this schema. A restart credits leases with the downtime (#423).
  aliveAt(r: Read): Promise<number | undefined>;
  heartbeat(tx: Tx, now: number): Promise<void>;
  // The hosted facts on a session's `ids` row (#807 P1c-15a): a child's root (#523) and its ownership's launcher flag
  // (#473, #520). `declareLauncher`: whether it turned the flag on.
  setRoot(tx: Tx, id: string, root: string | null): Promise<void>;
  declareLauncher(tx: Tx, id: string): Promise<boolean>;
  launcher(r: Read, id: string): Promise<boolean>;
  // Every session's holds, oldest first: the hosted sweep's and reconcile's.
  holds(r: Read): Promise<{ id: string; address: string }[]>;
  // Of `addresses`, each held one's holder's hosted row's last_seen_at, in one statement (#1640, presence.ts): a name
  // held by a non-hosted session, or by none, is absent. No addresses, no statement.
  heldSight(r: Read, addresses: readonly string[]): Promise<Map<string, number>>;
}
