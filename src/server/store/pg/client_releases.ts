// The client releases a server has seen, on Postgres (#1735 S4): store/client_releases.ts's ClientReleasesStore, each
// method on its caller's handle through pgOf. The SQLite store (store/client_releases_sqlite.ts) is the reference; what
// differs: int8 columns arrive as strings (Bun.SQL), and the session join casts the row's credential_id, so the
// sessions primary key is the probe.
//
// Runtime imports stay off bun:sqlite and db.ts (pg/isolation.test.ts).
import type { ClientReleaseGroup, ClientReleasesStore } from "../client_releases.ts";
import { int8 } from "./sql.ts";
import { pgOf } from "./tx.ts";

type Row = Record<string, unknown>;

export function makePgClientReleases(): ClientReleasesStore {
  return {
    async observe(tx, userId, at, version) {
      await pgOf(tx)`INSERT INTO user_activity (user_id, last_activity_at, client_version)
        SELECT id, LEAST(${at}::int8, floor(extract(epoch FROM clock_timestamp()) * 1000)::int8), ${version} FROM users WHERE id = ${userId}
        ON CONFLICT (user_id) DO UPDATE SET last_activity_at = excluded.last_activity_at, client_version = excluded.client_version
        WHERE excluded.last_activity_at > user_activity.last_activity_at`;
    },
    async touch(tx, seen) {
      await pgOf(tx)`INSERT INTO client_releases (credential_kind, credential_id, release, client_id, seen_at)
        VALUES (${seen.kind}, ${seen.id}, ${seen.release}, ${seen.clientId}, ${seen.at})
        ON CONFLICT (credential_kind, credential_id, release) DO UPDATE SET client_id = excluded.client_id, seen_at = excluded.seen_at`;
    },
    async summary(r, since, now, limit) {
      const rows: Row[] = await pgOf(r)`SELECT client_id, release, count(*) AS credentials FROM (
          SELECT c.client_id, c.release FROM client_releases c JOIN sessions s ON s.id = c.credential_id::int8
          WHERE c.seen_at >= ${since} AND c.credential_kind = 'session' AND s.revoked_at IS NULL
          UNION ALL
          SELECT c.client_id, c.release FROM client_releases c JOIN oauth_grants g ON g.id = c.credential_id
          WHERE c.seen_at >= ${since} AND c.credential_kind = 'grant' AND g.revoked_at IS NULL AND g.expires_at > ${now}
        ) w GROUP BY client_id, release ORDER BY credentials DESC, client_id NULLS FIRST, release LIMIT ${limit}`;
      return rows.map((x): ClientReleaseGroup => ({ client_id: x.client_id as string | null, release: x.release as string, credentials: int8(x.credentials) }));
    },
    async prune(tx, before) {
      const res = await pgOf(tx)`DELETE FROM client_releases WHERE seen_at < ${before}`;
      return (res as { count: number }).count;
    },
  };
}
