// The SQLite store as a client-releases-contract backend (client_releases.contract.ts), registered by db.test.ts: the
// Repo's clientReleases group, with the harness's user, session and grant fixtures on its connection.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db.ts";
import { scratchDbPath } from "../../../tests/support/scratch_db.ts";
import type { ClientReleasesBackend, ClientReleasesHarness } from "./client_releases.contract.ts";
import { sqliteOf } from "./tx.ts";

export const sqliteClientReleasesBackend: ClientReleasesBackend = {
  kind: "sqlite",
  async open(): Promise<ClientReleasesHarness> {
    const { repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
    const user = () => repo.write(async tx => {
      const db = sqliteOf(tx);
      db.run("INSERT OR IGNORE INTO users (email, created_at) VALUES ('a@example.com', 0)");
      return db.query<{ id: number }, []>("SELECT id FROM users WHERE email = 'a@example.com'").get()!.id;
    });
    let n = 0;
    return {
      clientReleases: repo.clientReleases,
      write: fn => repo.write(fn),
      read: repo.read,
      session: async (revokedAt) => {
        const u = await user();
        return repo.write(async tx => sqliteOf(tx).query<{ id: number }, [number, string, number | null]>(
          "INSERT INTO sessions (user_id, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, 0, 0, ?) RETURNING id",
        ).get(u, `h${++n}`, revokedAt)!.id);
      },
      grant: async (id, expiresAt, revokedAt) => {
        const u = await user();
        await repo.write(async tx => {
          sqliteOf(tx).run("INSERT INTO oauth_grants (id, user_id, expires_at, revoked_at, data) VALUES (?, ?, ?, ?, '{}')", [id, u, expiresAt, revokedAt]);
        });
      },
      rows: async () => sqliteOf(repo.read).query<Awaited<ReturnType<ClientReleasesHarness["rows"]>>[number], []>(
        "SELECT credential_kind, credential_id, release, client_id, seen_at FROM client_releases ORDER BY credential_kind, credential_id, release",
      ).all(),
      close: () => repo.close(),
    };
  },
};
