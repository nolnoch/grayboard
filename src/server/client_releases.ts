// Which client releases are connected (#1735 S4): the client gate's onRelease records each authenticated request's
// declared release in client_releases, at most once an hour per (credential, release), as the actor touch writes
// last_used_at (actors.ts): an in-memory last-write map, whose entry is set when a write starts, so one write per key
// is in flight. The write is housekeeping, so
// its failure is reported and the request goes on; the next request past the hour retries it.
import type { Repo } from "./db.ts";
import type { GateCaller } from "./client_gate.ts";
import { CLIENT_RELEASE_GROUPS_MAX, type ClientReleaseGroup } from "./store/client_releases.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { atSite, background } from "./store/queue.ts";
import { versionOrder } from "../shared/semver.ts";

export const CLIENT_RELEASE_TOUCH_MS = 3_600_000;
// One grant can carry agents on several releases (principle 8): the release is part of the key, up to this many per
// credential; a ninth isn't recorded until an hour after one of the eight was last written.
export const CLIENT_RELEASES_PER_CREDENTIAL = 8;
// Rows not seen for this long are deleted by the retention sweep.
export const CLIENT_RELEASE_RETENTION_MS = 30 * 86_400_000;
// The summary's window.
export const CLIENT_RELEASE_WINDOW_MS = 7 * 86_400_000;

export function createClientReleaseRecorder(repo: Repo, now: () => number = () => repo.now()) {
  // Credential key → release → when its row was last written (or its write started).
  const written = new Map<string, Map<string, number>>();

  // Entries past the hour are dropped as they're found, so the map holds the last hour's keys.
  function due(credential: string, release: string, t: number): boolean {
    let releases = written.get(credential);
    if (releases) {
      for (const [r, at] of releases) if (t - at >= CLIENT_RELEASE_TOUCH_MS) releases.delete(r);
    } else {
      releases = new Map();
      written.set(credential, releases);
    }
    if (releases.has(release) || releases.size >= CLIENT_RELEASES_PER_CREDENTIAL) return false;
    releases.set(release, t);
    return true;
  }

  return {
    // The gate's onRelease: returns the write it started, if any, for tests to await.
    record(caller: GateCaller, release: string): Promise<void> | undefined {
      const t = now();
      const credential = `${caller.kind}:${caller.id}`;
      if (!due(credential, release, t)) return undefined;
      const seen = { kind: caller.kind, id: String(caller.id), release, clientId: caller.kind === "grant" ? caller.clientId : null, at: t };
      // Background (#1293): under another process's SQLite write lock it waits briefly, then is deferred, rather than
      // blocking the request it rides on for the busy timeout.
      return atSite("touch", () => background(() => repo.write(tx => repo.clientReleases.touch(tx, seen)))).then(() => {}, (e) => {
        // Owed again: the next request retries it (at most one attempt per backoff window while a lock is held).
        written.get(credential)?.delete(release);
        hostedFailure("client.release_touch", e);
      });
    },
    // Credentials with nothing written in the last hour leave the map.
    sweep() {
      const t = now();
      for (const [credential, releases] of written) {
        for (const [r, at] of releases) if (t - at >= CLIENT_RELEASE_TOUCH_MS) releases.delete(r);
        if (!releases.size) written.delete(credential);
      }
    },
  };
}
export type ClientReleaseRecorder = ReturnType<typeof createClientReleaseRecorder>;

export type ClientReleasesView = {
  floor: string;
  window_days: number;
  groups: (ClientReleaseGroup & { below_floor: boolean })[];
  // Credentials in groups below the floor (a credential seen on two such releases counts in each).
  below_floor: number;
  // The read stopped at CLIENT_RELEASE_GROUPS_MAX groups.
  truncated: boolean;
};

/** GET /api/admin/client-releases: live credentials seen in the last week, by (client, release), against the floor. */
export async function clientReleasesView(repo: Repo, floor: string, now: number): Promise<ClientReleasesView> {
  const rows = await repo.clientReleases.summary(repo.read, now - CLIENT_RELEASE_WINDOW_MS, now, CLIENT_RELEASE_GROUPS_MAX + 1);
  const truncated = rows.length > CLIENT_RELEASE_GROUPS_MAX;
  const groups = rows.slice(0, CLIENT_RELEASE_GROUPS_MAX).map((g) => ({ ...g, below_floor: versionOrder(g.release, floor) < 0 }));
  return { floor, window_days: CLIENT_RELEASE_WINDOW_MS / 86_400_000, groups, below_floor: groups.reduce((n, g) => n + (g.below_floor ? g.credentials : 0), 0), truncated };
}
