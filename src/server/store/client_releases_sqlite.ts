// The client releases a server has seen, on SQLite (#1735 S4): store/client_releases.ts's ClientReleasesStore, the
// reference the Postgres store (pg/client_releases.ts) follows, and the table's schema step, which openDatabase runs.
import type { ClientReleaseGroup, ClientReleasesStore } from "./client_releases.ts";
import { sqliteOf } from "./tx.ts";

// Additive, as every server table: a database a release without it wrote opens and gains it.
// The connection is typed by what the step uses, so this module stays off bun:sqlite (db.test.ts).
export function clientReleaseSchema(db: { exec(sql: string): void }): void {
  db.exec(`
    -- credential_id: a CLI session's sessions.id as text, or an OAuth grant's oauth_grants.id. No foreign key: a
    -- credential's rows outlive it until the prune, and the summary joins only live ones.
    CREATE TABLE IF NOT EXISTS client_releases (
      credential_kind TEXT NOT NULL CHECK (credential_kind IN ('session','grant')), credential_id TEXT NOT NULL,
      release TEXT NOT NULL, client_id TEXT, seen_at INTEGER NOT NULL,
      PRIMARY KEY (credential_kind, credential_id, release)
    );
    CREATE INDEX IF NOT EXISTS idx_client_releases_seen ON client_releases(seen_at);
    CREATE TABLE IF NOT EXISTS user_activity (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_activity_at INTEGER NOT NULL, client_version TEXT
    );
  `);
}

// The live credentials in the window: each (credential, release) is one row, so a group's row count is its credentials.
export const CLIENT_RELEASES_SUMMARY = `SELECT client_id, release, COUNT(*) AS credentials FROM (
    SELECT c.client_id, c.release FROM client_releases c JOIN sessions s ON s.id = CAST(c.credential_id AS INTEGER)
    WHERE c.seen_at >= ? AND c.credential_kind = 'session' AND s.revoked_at IS NULL
    UNION ALL
    SELECT c.client_id, c.release FROM client_releases c JOIN oauth_grants g ON g.id = c.credential_id
    WHERE c.seen_at >= ? AND c.credential_kind = 'grant' AND g.revoked_at IS NULL AND g.expires_at > ?
  ) GROUP BY client_id, release ORDER BY credentials DESC, client_id NULLS FIRST, release LIMIT ?`;

export function makeSqliteClientReleases(): ClientReleasesStore {
  return {
    async observe(tx, userId, at, version) {
      sqliteOf(tx).run(
        `INSERT INTO user_activity (user_id, last_activity_at, client_version) SELECT id, ?, ? FROM users WHERE id = ?
         ON CONFLICT(user_id) DO UPDATE SET last_activity_at = excluded.last_activity_at, client_version = excluded.client_version
         WHERE excluded.last_activity_at > user_activity.last_activity_at`, [at, version, userId]);
    },
    async touch(tx, seen) {
      sqliteOf(tx).run(
        `INSERT INTO client_releases (credential_kind, credential_id, release, client_id, seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(credential_kind, credential_id, release) DO UPDATE SET client_id = excluded.client_id, seen_at = excluded.seen_at`,
        [seen.kind, seen.id, seen.release, seen.clientId, seen.at],
      );
    },
    async summary(r, since, now, limit) {
      return sqliteOf(r).query<ClientReleaseGroup, [number, number, number, number]>(CLIENT_RELEASES_SUMMARY).all(since, since, now, limit);
    },
    async prune(tx, before) {
      return sqliteOf(tx).run("DELETE FROM client_releases WHERE seen_at < ?", [before]).changes;
    },
  };
}
