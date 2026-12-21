// #1735 S4: the client-release recorder's cadence, its per-credential cap and retry after a failed write, and the admin
// view's floor marking and truncation, on SQLite. The store's rows are client_releases.contract.ts's.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GateCaller } from "./client_gate.ts";
import { createUserActivity } from "./user_activity.ts";
import {
  CLIENT_RELEASE_TOUCH_MS, CLIENT_RELEASES_PER_CREDENTIAL, clientReleasesView, createClientReleaseRecorder,
} from "./client_releases.ts";
import { openDatabase, type Repo } from "./db.ts";
import { CLIENT_RELEASE_GROUPS_MAX } from "./store/client_releases.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";

const T0 = 1_800_000_000_000;
function open() {
  const { db, repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
  const rows = () => db.query("SELECT credential_kind, credential_id, release, client_id, seen_at FROM client_releases ORDER BY credential_id, release").all() as
    { credential_kind: string; credential_id: string; release: string; client_id: string | null; seen_at: number }[];
  return { db, repo, rows };
}
const cli: GateCaller = { userId: 1, kind: "session", id: 7, email: "a@example.com", service: false };
const pi: GateCaller = { userId: 1, kind: "grant", id: "g1", clientId: "grayboard-pi", email: "a@example.com" };

test("activity coalesces repeats, bounds alternating versions and flushes the trailing pair after failure", async () => {
  const { db, repo } = open();
  try {
    await seed(db, () => { db.run("INSERT INTO users (email, created_at) VALUES ('a@example.com', 0)"); });
    const read = async () => (await repo.admin.users(repo.read, 0, 1))[0]!;
    const { id } = await read();
    let t = 1000, fail = true;
    const clocked = new Proxy(repo, {
      get: (target, key, receiver) => key === "now" ? () => t : key === "writeKeyed" && fail ? () => Promise.reject(new Error("disk full")) : Reflect.get(target, key, receiver),
    });
    let elapsed = 0;
    const activity = createUserActivity(clocked, () => elapsed);
    await activity.record(id, "4.2.0");
    expect((await read()).last_activity_at).toBeNull();
    fail = false;
    elapsed += 60_000;
    await activity.sweep();
    expect(await read()).toMatchObject({ last_activity_at: 1000, client_version: "4.2.0" });
    for (let i = 0; i < 9; i++) {
      t++;
      await activity.record(id, i % 2 ? "4.3.0" : "4.2.0");
    }
    expect(await read()).toMatchObject({ last_activity_at: t - 1, client_version: "4.3.0" });
    const last = t;
    elapsed += 60_000;
    t -= 5;
    await activity.record(id, "4.3.0");
    await activity.sweep(false, () => true);
    expect((await read()).last_activity_at).toBe(last - 1);
    await activity.sweep();
    t = last + 1;
    expect(await read()).toMatchObject({ last_activity_at: last, client_version: "4.2.0" });
    await activity.record(id, null);
    t++;
    await activity.record(id, null);
    expect((await read()).last_activity_at).toBe(t - 1);
    await activity.sweep(true);
    expect(await read()).toMatchObject({ last_activity_at: t, client_version: null });
  } finally { await repo.close(); }
});

test("one write per (credential, release) an hour: a repeat inside the hour writes nothing, the next past it moves seen_at", async () => {
  const { repo, rows } = open();
  const clock = { t: T0 };
  const r = createClientReleaseRecorder(repo, () => clock.t);
  await r.record(cli, "4.1.0");
  await r.record(pi, "4.1.0");
  clock.t += CLIENT_RELEASE_TOUCH_MS - 1;
  expect(r.record(cli, "4.1.0")).toBeUndefined();
  expect(rows()).toEqual([
    { credential_kind: "session", credential_id: "7", release: "4.1.0", client_id: null, seen_at: T0 },
    { credential_kind: "grant", credential_id: "g1", release: "4.1.0", client_id: "grayboard-pi", seen_at: T0 },
  ]);
  clock.t = T0 + CLIENT_RELEASE_TOUCH_MS;
  await r.record(cli, "4.1.0");
  expect(rows()[0]!.seen_at).toBe(T0 + CLIENT_RELEASE_TOUCH_MS);
  await repo.close();
});

test("a credential records at most eight releases an hour; a ninth waits until one of them ages out", async () => {
  const { repo, rows } = open();
  const clock = { t: T0 };
  const r = createClientReleaseRecorder(repo, () => clock.t);
  for (let i = 0; i < CLIENT_RELEASES_PER_CREDENTIAL; i++) {
    await r.record(pi, `4.1.${i}`);
    clock.t += 1;
  }
  expect(r.record(pi, "4.2.0")).toBeUndefined();
  // Another credential is not held by this one's cap.
  await r.record(cli, "4.2.0");
  expect(rows().length).toBe(CLIENT_RELEASES_PER_CREDENTIAL + 1);
  // The first of the eight is an hour old: one slot frees.
  clock.t = T0 + CLIENT_RELEASE_TOUCH_MS;
  await r.record(pi, "4.2.0");
  expect(rows().some(x => x.credential_id === "g1" && x.release === "4.2.0")).toBe(true);
  await repo.close();
});

test("a failed write is owed again: the next request retries it rather than waiting out the hour", async () => {
  const { repo, rows } = open();
  let fail = true;
  const flaky = new Proxy(repo, {
    get: (target, key, receiver) => key === "write" && fail ? () => Promise.reject(new Error("disk full")) : Reflect.get(target, key, receiver),
  }) as Repo;
  const r = createClientReleaseRecorder(flaky, () => T0);
  await r.record(cli, "4.1.0");
  expect(rows()).toEqual([]);
  fail = false;
  await r.record(cli, "4.1.0");
  expect(rows().map(x => x.release)).toEqual(["4.1.0"]);
  await repo.close();
});

test("sweep forgets credentials with nothing written in the last hour", async () => {
  const { repo } = open();
  const clock = { t: T0 };
  const r = createClientReleaseRecorder(repo, () => clock.t);
  await r.record(cli, "4.1.0");
  r.sweep();
  expect(r.record(cli, "4.1.0")).toBeUndefined();
  clock.t += CLIENT_RELEASE_TOUCH_MS;
  r.sweep();
  const again = r.record(cli, "4.1.0");
  expect(again).toBeInstanceOf(Promise);
  await again;
  await repo.close();
});

test("the view marks groups below the floor, counts their credentials, and says when it was cut at the group cap", async () => {
  const { db, repo } = open();
  const grant = (id: string, release: string) => {
    db.run("INSERT INTO oauth_grants (id, user_id, expires_at, data) VALUES (?, 1, ?, '{}')", [id, T0 + 1e9]);
    db.run("INSERT INTO client_releases (credential_kind, credential_id, release, client_id, seen_at) VALUES ('grant', ?, ?, 'grayboard-pi', ?)", [id, release, T0]);
  };
  await seed(db, () => {
    db.run("INSERT INTO users (email, created_at) VALUES ('a@example.com', 0)");
    grant("a", "4.0.1"); grant("b", "4.0.1"); grant("c", "4.1.0"); grant("d", "4.2.0-rc1");
  });
  expect(await clientReleasesView(repo, "4.1.0", T0)).toEqual({
    floor: "4.1.0", window_days: 7, below_floor: 2, truncated: false,
    groups: [
      { client_id: "grayboard-pi", release: "4.0.1", credentials: 2, below_floor: true },
      { client_id: "grayboard-pi", release: "4.1.0", credentials: 1, below_floor: false },
      { client_id: "grayboard-pi", release: "4.2.0-rc1", credentials: 1, below_floor: false },
    ],
  });
  await seed(db, () => { for (let i = 0; i < CLIENT_RELEASE_GROUPS_MAX; i++) grant(`x${i}`, `5.0.${i}`); });
  const cut = await clientReleasesView(repo, "4.1.0", T0);
  expect(cut.truncated).toBe(true);
  expect(cut.groups.length).toBe(CLIENT_RELEASE_GROUPS_MAX);
  await repo.close();
});
