// The hosted rows' types. The group's interface is store/hosted.ts's (#807 P3 C8a), re-exported here for its callers.
import type { MessageRow } from "./store/messages.ts";
export type { HostedPatch, HostedStore } from "./store/hosted.ts";
export type HostedSession = {
  session_id: string; ownership_id: number; user_id: number; client_id: string; grant_id: string;
  source_session_id: string; bind_gen: number; root_session_id: string | null;
  place: string | null; lease_deadline: number | null; created_at: number; last_seen_at: number;
  // A root's declared delivery (#1690 §3, session_update): push or poll, and the channel source its text names. Text
  // only: it words the bind, unbind and bound instructions and grants nothing. Null until declared; a child's is null.
  delivery_mode: "push" | "poll" | null; delivery_source: string | null;
  // When the sweep parked this child for idleness (#566); null while active, and always null for a root.
  parked_at: number | null;
  // When its grant_id's grant expires (#1683 B), written with grant_id: the sweep ends a root past it (grant_expired).
  // Null only on a row an older release inserted after the column's backfill.
  grant_expires_at: number | null;
};
// The key every per-caller rule uses (#1690 §2, #1691 §4): the user, the OAuth client and the request's actor (null
// without one). A session's handle carries its own; handle validation compares all three, so a handle minted under one
// actor is unknown under another or under none. A session row carries no actor, so it compares as actor-less.
export type AuthContext = { user_id: number; client_id: string; actor_id: string | null };
type ContextLike = Pick<AuthContext, "user_id" | "client_id"> & { actor_id?: string | null };
export const sameAuthContext = (a: ContextLike, b: ContextLike): boolean =>
  a.user_id === b.user_id && a.client_id === b.client_id && (a.actor_id ?? null) === (b.actor_id ?? null);
// An authContext's (user, client) prefix as a map key, for the in-memory caps (leases, listens) that count per caller:
// those key on the prefix, so a principal's actors share its caps (#1691 §5).
export const contextKey = (c: Pick<AuthContext, "user_id" | "client_id">): string => `${c.user_id}\u0000${c.client_id}`;
// The listener's idle timeout (app.ts `idleTimeout`): Bun closes a connection silent this long. A handler that hasn't
// answered is silent, so the request deadline (mcp.ts) fires first and the cut is the server's, logged as such (#1591).
export const IDLE_TIMEOUT_S = 75;
export const REQUEST_DEADLINE_MS = (IDLE_TIMEOUT_S - 5) * 1000;
// `unconfirmed` (#1690 §2): a root whose handle was never presented, displaced within a request deadline of its mint by a
// bind of one of its names from its own authContext (a retried bind whose answer was lost; change note 13). `upgrade` (#1690 §10): the 4.0.0 cutover's end of a root with no
// handle, which an older release wrote.
export type HostedEnd = "idle" | "closed" | "revoked" | "disabled" | "expired" | "grant_expired" | "unconfirmed" | "upgrade" | "actor_revoked";
// A session's handle row (#1690 §2), without its hash: the session it names (a root, or a child with its root), the
// authContext that minted it (with its actor, #1691 §4, or null for an actor-less mint), when it was minted and first
// presented, and when and why its session ended.
export type HostedHandle = {
  session_id: string; root_session_id: string | null; user_id: number; client_id: string; actor_id: string | null; created_at: number;
  presented_at: number | null; ended_at: number | null; end_reason: string | null;
};
// A handle's lookup (#1690 §2): its hash, its row and, while its session is live, that session's row, in one query.
export type HandleLookup = { hash: string; handle: HostedHandle; session: HostedSession | undefined };
// Why a child row ended (#584): its own session_end, the parked ceiling evicting it, or its root registering the same
// harness subagent again (#1690 §4).
export type ChildEnd = "closed" | "evicted" | "replaced";
// A child ID a release ended (#475 item 1), and the handles its end woke, for the application to run after commit.
// `bounces`: the end's bounces, read in its transaction, so they're pushed at its commit (#807 P3 A7i).
export type EndedChild = { id: string; at: number; wake: string[]; bounces: MessageRow[] };
// A hold the server took from a hosted root (#453): its address, why, and whether it was the root's primary.
export type HostedLost = { alias: string; reason: string; primary: boolean };
// Who reads a lost hold: the agent (the notice, taken once) and the root's Controller (reported by every
// subscriber whoami until its next delivery_open acknowledges it, so a lost response can't lose it).
export type LostReader = "agent" | "controller";
