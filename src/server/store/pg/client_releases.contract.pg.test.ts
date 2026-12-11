// #1735 S4: the client releases' contract (client_releases.contract.ts) on Postgres: the same rows SQLite runs from
// db.test.ts, over makePgClientReleases, with the user, session and grant fixtures as raw SQL on the database's own pool.
// Each row gets its own database. Without GRAYBOARD_TEST_PG_URL it skips (tests/support/pg.ts).
import { describePg, pgDatabase } from "../../../../tests/support/pg.ts";
import { clientReleasesContract, type ClientReleasesBackend, type ClientReleasesHarness } from "../client_releases.contract.ts";
import { makePgClientReleases } from "./client_releases.ts";
import { int8 } from "./sql.ts";
import { makePgTransactions } from "./tx.ts";

const pgClientReleasesBackend: ClientReleasesBackend = {
  kind: "postgres",
  async open(): Promise<ClientReleasesHarness> {
    const db = await pgDatabase({ max: 2 });
    const s = makePgTransactions(db.url, { max: 4, applicationName: "gb-test-client-releases" });
    const sql = db.sql;
    const user = async () => {
      await sql`INSERT INTO users (email, created_at) VALUES ('a@example.com', 0) ON CONFLICT DO NOTHING`;
      const [u] = await sql`SELECT id FROM users WHERE email = 'a@example.com'`;
      return int8(u.id);
    };
    let n = 0;
    return {
      clientReleases: makePgClientReleases(),
      write: fn => s.write(fn),
      read: s.read,
      async session(revokedAt) {
        const u = await user();
        const [r] = await sql`INSERT INTO sessions (user_id, token_hash, created_at, last_used_at, revoked_at)
          VALUES (${u}, ${`h${++n}`}, 0, 0, ${revokedAt}::int8) RETURNING id`;
        return int8(r.id);
      },
      async grant(id, expiresAt, revokedAt) {
        const u = await user();
        await sql`INSERT INTO oauth_grants (id, user_id, expires_at, revoked_at, data) VALUES (${id}, ${u}, ${expiresAt}, ${revokedAt}::int8, '{}'::jsonb)`;
      },
      async rows() {
        const rows: Record<string, unknown>[] = await sql`SELECT credential_kind, credential_id, release, client_id, seen_at
          FROM client_releases ORDER BY credential_kind, credential_id, release`;
        return rows.map(r => ({
          credential_kind: r.credential_kind as string, credential_id: r.credential_id as string, release: r.release as string,
          client_id: r.client_id as string | null, seen_at: int8(r.seen_at),
        }));
      },
      async close() {
        await s.close();
        await db[Symbol.asyncDispose]();
      },
    };
  },
};

describePg("client releases contract (Postgres)", () => clientReleasesContract(pgClientReleasesBackend));
