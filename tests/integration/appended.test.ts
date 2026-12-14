// The "record appended" signal (#1683, src/shared/appended.ts, docs/server-events.md §5): each row appended to a
// stream the events view reads raises one signal after its commit, and none for a row that rolled back or that no
// stream shows (a team DM, a refused claim or binding, a `queue:` claim). Through TestServer, so CI's test-pg job runs
// it on the Postgres store too.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { claimEventSignals, type Appended } from "../../src/shared/appended.ts";
import type { AppSession } from "../support/app_session.ts";
import { endId } from "../support/end_id.ts";
import { drained, rows } from "../support/repo_sql.ts";
import { seed } from "../support/seed.ts";
import { TestServer } from "../support/server.ts";

const A = "alice@example.com";
let srv: TestServer;
let alice: string;
let seen: Appended[];
let unsubscribe: () => void;

beforeEach(async () => {
  srv = await TestServer.open({ hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  alice = await srv.login(A);
  seen = [];
  unsubscribe = srv.app.repo.onAppended(a => { seen.push(a); });
});
afterEach(async () => {
  unsubscribe();
  await srv.stop();
});

// The signals `act` raised, once every queued write has committed.
async function signals(act: () => Promise<unknown>): Promise<Appended[]> {
  await drained(srv);
  seen = [];
  await act();
  await drained(srv);
  return seen;
}

test("a post, a DM, a claim event and a binding event each signal their stream once, after commit", async () => {
  const be = await srv.connected(alice, "be");
  const fe = await srv.connected(alice, "fe");
  await be.call("board_create", { name: "e2e", purpose: "fixtures" });

  expect(await signals(() => be.call("board_post", { board: "e2e", body: "hello" }))).toEqual([{ kind: "post", board: "e2e" }]);
  expect(await signals(() => be.send(`${A}/fe`, "hi"))).toEqual([{ kind: "dm", recipient: `${A}/fe` }]);
  expect(await signals(() => be.call("claim_take", { key: "ticket:ENG-142", ttl_minutes: 60 }))).toEqual([{ kind: "claim" }]);
  expect(await signals(() => be.call("claim_release", { key: "ticket:ENG-142" }))).toEqual([{ kind: "claim" }]);
  expect(await signals(() => fe.bind("qa", { create: true }))).toEqual([{ kind: "binding" }]);
});

test("a session's end signals one per row it appends: each binding release and the bounce", async () => {
  const be = await srv.connected(alice, "be");
  const fe = await srv.connected(alice, "fe");
  // Unread mail to be's session ID bounces to fe when be ends (mail to its name stays queued for the name).
  await fe.send(be.id, "still there?");
  const count = async (sql: string) => Number((await rows<{ n: number }>(srv, sql))[0]!.n);
  const streams = async () => ({
    binding: await count(`SELECT COUNT(*) AS n FROM binding_events WHERE event <> 'refused'`),
    claim: await count(`SELECT COUNT(*) AS n FROM claim_events WHERE event <> 'refused' AND key NOT LIKE 'queue:%'`),
    dm: await count(`SELECT COUNT(*) AS n FROM messages WHERE recipient_type = 'user'`),
  });
  const before = await streams();

  const got = await signals(() => endIt(be));
  const after = await streams();
  const n = (kind: Appended["kind"]) => got.filter(a => a.kind === kind).length;
  expect(n("binding")).toBe(after.binding - before.binding);
  expect(n("claim")).toBe(after.claim - before.claim);
  expect(n("post")).toBe(0);
  expect(got.filter(a => a.kind === "dm")).toEqual([{ kind: "dm", recipient: `${A}/fe` }]);
  expect(after.dm - before.dm).toBe(1);
  // be's own name release is among them.
  expect(n("binding")).toBeGreaterThanOrEqual(1);
});

test("a rolled-back write signals nothing", async () => {
  const be = await srv.connected(alice, "be");
  await be.call("board_create", { name: "e2e", purpose: "fixtures" });
  const rollback = new Error("rollback");
  const got = await signals(async () => {
    await expect(srv.app.repo.write(async tx => {
      await srv.app.repo.messages.insert(tx, `${A}/be`, "user", `${A}/fe`, "never sent", null);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  expect(got).toEqual([]);
});

test("rows no stream shows signal nothing: a team DM, a refused claim, a refused binding", async () => {
  const be = await srv.connected(alice, "be");
  const fe = await srv.connected(alice, "fe");
  await be.call("claim_take", { key: "ticket:ENG-142", ttl_minutes: 60 });

  expect(await signals(() => seed(srv.app.repo, tx => srv.app.repo.messages.insert(tx, `${A}/be`, "team", "eng", "to the team", null)))).toEqual([]);

  const refusedClaims = async () => Number((await rows<{ n: number }>(srv, `SELECT COUNT(*) AS n FROM claim_events WHERE event = 'refused'`))[0]!.n);
  const before = await refusedClaims();
  expect(await signals(() => fe.call("claim_take", { key: "ticket:ENG-142", ttl_minutes: 60 }).catch(() => undefined))).toEqual([]);
  // The refusal was recorded, so the empty list above is the filter's doing.
  expect(await refusedClaims()).toBeGreaterThan(before);

  const refusedBinds = async () => Number((await rows<{ n: number }>(srv, `SELECT COUNT(*) AS n FROM binding_events WHERE event = 'refused'`))[0]!.n);
  const binds = await refusedBinds();
  expect(await signals(() => fe.bind("be").catch(() => undefined))).toEqual([]);
  expect(await refusedBinds()).toBeGreaterThan(binds);
});

test("the claims stream leaves out refusals and the queue: keyspace", () => {
  expect(claimEventSignals("take", "ticket:ENG-142")).toBe(true);
  expect(claimEventSignals("release", "ticket:ENG-142")).toBe(true);
  expect(claimEventSignals("refused", "ticket:ENG-142")).toBe(false);
  expect(claimEventSignals("take", "queue:e2e")).toBe(false);
});

async function endIt(s: AppSession): Promise<void> {
  s.close();
  await seed(srv.app.repo, tx => endId(srv.app.repo, tx, s.id, "exit"));
}
