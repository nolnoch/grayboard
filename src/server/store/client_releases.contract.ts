// The client releases' contract (#1735 S4, store/client_releases.ts): every ClientReleasesStore method, written once over a
// harness so both stores run the same rows. Not a *.test.ts file, so Bun doesn't discover it:
// client_releases.contract.sqlite.ts registers it through db.test.ts for SQLite, pg/client_releases.contract.pg.test.ts
// for Postgres.
//
// Portability rules the rows follow:
// - Each row opens a fresh store and asserts no absolute id: a session id is one the harness's fixture returned.
// - Every time is a fixed epoch passed in; nothing reads a wall clock.
// - Fixture writes the store doesn't offer (a user, a CLI session, an OAuth grant, raw rows) are the harness's.
import { expect, test } from "bun:test";
import type { ClientReleasesStore } from "./client_releases.ts";
import type { Read, Tx } from "./tx_base.ts";

export type ClientReleasesHarness = {
  clientReleases: ClientReleasesStore;
  write<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  read: Read;
  // Fixtures, each in its own transaction: a CLI session (its id), an OAuth grant under the id given.
  session(revokedAt: number | null): Promise<number>;
  grant(id: string, expiresAt: number, revokedAt: number | null): Promise<void>;
  // Every client_releases row, ordered by its key.
  rows(): Promise<{ credential_kind: string; credential_id: string; release: string; client_id: string | null; seen_at: number }[]>;
  close(): void | Promise<void>;
};

export type ClientReleasesBackend = { kind: "sqlite" | "postgres"; open(): Promise<ClientReleasesHarness> };

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

export function clientReleasesContract(backend: ClientReleasesBackend): void {
  const it = (name: string, fn: (h: ClientReleasesHarness) => Promise<void>) => test(name, async () => {
    const h = await backend.open();
    try { await fn(h); } finally { await h.close(); }
  });

  it("touch inserts a row, then moves seen_at and client_id on the same (kind, id, release); another release is another row", async h => {
    const s = String(await h.session(null));
    const c = h.clientReleases;
    await h.write(tx => c.touch(tx, { kind: "session", id: s, release: "4.1.0", clientId: null, at: T0 }));
    await h.write(tx => c.touch(tx, { kind: "grant", id: "g1", release: "4.1.0", clientId: "opencode", at: T0 }));
    await h.write(tx => c.touch(tx, { kind: "grant", id: "g1", release: "4.1.0", clientId: "pi", at: T0 + HOUR }));
    await h.write(tx => c.touch(tx, { kind: "grant", id: "g1", release: "4.0.1", clientId: "pi", at: T0 + 2 * HOUR }));
    expect(await h.rows()).toEqual([
      { credential_kind: "grant", credential_id: "g1", release: "4.0.1", client_id: "pi", seen_at: T0 + 2 * HOUR },
      { credential_kind: "grant", credential_id: "g1", release: "4.1.0", client_id: "pi", seen_at: T0 + HOUR },
      { credential_kind: "session", credential_id: s, release: "4.1.0", client_id: null, seen_at: T0 },
    ]);
  });

  it("summary counts live credentials in the window by (client, release), most first, and skips revoked, expired and old ones", async h => {
    const c = h.clientReleases;
    const live1 = String(await h.session(null)), live2 = String(await h.session(null)), revoked = String(await h.session(T0 - 1));
    await h.grant("g-live", T0 + 10 * HOUR, null);
    await h.grant("g-live2", T0 + 10 * HOUR, null);
    await h.grant("g-revoked", T0 + 10 * HOUR, T0 - 1);
    await h.grant("g-expired", T0 + HOUR, null);
    const since = T0 - 24 * HOUR, now = T0 + 2 * HOUR;
    const touch = (kind: "session" | "grant", id: string, release: string, clientId: string | null, at: number) =>
      h.write(tx => c.touch(tx, { kind, id, release, clientId, at }));
    await touch("session", live1, "4.1.0", null, T0);
    await touch("session", live2, "4.1.0", null, since);           // at the window's edge: in
    await touch("session", live2, "4.0.1", null, since - 1);       // before it: out
    await touch("session", revoked, "4.1.0", null, T0);            // revoked session: out
    await touch("session", "999999", "4.1.0", null, T0);           // no such session: out
    await touch("grant", "g-live", "4.0.1", "opencode", T0);
    await touch("grant", "g-live", "4.1.0", "opencode", T0);       // one grant on two releases: one in each group
    await touch("grant", "g-live2", "4.0.1", "opencode", T0);
    await touch("grant", "g-revoked", "4.0.1", "opencode", T0);    // revoked grant: out
    await touch("grant", "g-expired", "4.0.1", "opencode", T0);    // expired at `now`: out
    expect(await c.summary(h.read, since, now, 10)).toEqual([
      { client_id: null, release: "4.1.0", credentials: 2 },
      { client_id: "opencode", release: "4.0.1", credentials: 2 },
      { client_id: "opencode", release: "4.1.0", credentials: 1 },
    ]);
    // The limit cuts after the order.
    expect(await c.summary(h.read, since, now, 1)).toEqual([{ client_id: null, release: "4.1.0", credentials: 2 }]);
    // Nothing in the window: no groups.
    expect(await c.summary(h.read, now + 1, now, 10)).toEqual([]);
  });

  it("prune deletes rows seen before the cutoff, keeps the rest, and returns the count", async h => {
    const c = h.clientReleases;
    for (const [id, at] of [["a", T0 - 2], ["b", T0 - 1], ["c", T0]] as const) {
      await h.write(tx => c.touch(tx, { kind: "grant", id, release: "4.1.0", clientId: null, at }));
    }
    expect(await h.write(tx => c.prune(tx, T0))).toBe(2);
    expect((await h.rows()).map(r => r.credential_id)).toEqual(["c"]);
    expect(await h.write(tx => c.prune(tx, T0))).toBe(0);
  });
}
