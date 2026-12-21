// The client releases a server has seen (#1735 S4): one row per (credential, declared release), touched at most hourly
// by client_releases.ts's recorder, which Repo (db.ts) composes and the Postgres store (pg/client_releases.ts)
// implements. Type-only imports, so a module under pg/ may import it (pg/isolation.test.ts).
import type { Read, Tx } from "./tx_base.ts";

// A CLI session (its sessions.id, as text) or an OAuth grant (oauth_grants.id).
export type CredentialKind = "session" | "grant";
export type ClientReleaseSeen = { kind: CredentialKind; id: string; release: string; clientId: string | null; at: number };
// Live credentials seen on one (client, release) since a time: client_id null is a CLI session.
export type ClientReleaseGroup = { client_id: string | null; release: string; credentials: number };

// The summary's group cap: past it the read says it was cut.
export const CLIENT_RELEASE_GROUPS_MAX = 500;

export interface ClientReleasesStore {
  // Pair the timestamp with that request's version, including a permitted missing header.
  observe(tx: Tx, userId: number, at: number, version: string | null): Promise<void>;
  // Upserts the (kind, id, release) row's seen_at and client_id.
  touch(tx: Tx, seen: ClientReleaseSeen): Promise<void>;
  // Counts the live credentials (a session not revoked, a grant neither revoked nor expired at `now`) seen at or after
  // `since`, by (client_id, release), most credentials first, at most `limit` groups. idx_client_releases_seen bounds
  // the rows to the window.
  summary(r: Read, since: number, now: number, limit: number): Promise<ClientReleaseGroup[]>;
  // Deletes rows last seen before `before`; returns how many.
  prune(tx: Tx, before: number): Promise<number>;
}
