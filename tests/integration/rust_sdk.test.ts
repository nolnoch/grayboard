// The Rust SDK's example (sdk/rust/grayboard/examples/roundtrip.rs) against a
// real server over HTTP, as a service's queue worker (#929 stage 3 and
// criterion 4; docs/sdk-rust.md §2, docs/sdk-rust-credentials.md): an admin creates the service and adds a
// credential through the admin routes; the example mints its own run token with
// that credential (client_credentials, no browser), binds as the service,
// subscribes to the service's queue board in push mode and opens its delivery
// stream; a user holding service_invoke posts a work item and another session of
// the service sends it a DM; the example takes both from the stream, receipts
// them, replies in the item's thread, dm_acks the DM, ends and revokes its token.
// The same run with only GRAYBOARD_RUN_TOKEN, as a launcher hands a static
// service run token to a process (#1313): no credential, so no mint and no
// revoke, and the token still works afterwards. And the same run as a CI job
// with no secret (#1691 §6b, test 18's Federated): the credential holds a
// federation rule for the fake issuer, and the example mints with the job's
// OIDC token, requested GitHub Actions' way, a fresh one per mint; nothing to
// revoke. Under its actor each run also manages a team through the typed `team`
// methods (#1727): it creates one, reads its members and its whoami teams, is
// refused leaving as the last owner (`conflict`), and a session of the same
// credential with no actor is refused `team` (`not_service_actor`).
// Asserted on server state, not the example's output, except what the example read
// through the typed team methods (members, whoami teams, the refusal codes), which
// is the SDK's side; the team's member row and the refusal's audit are server state. Cargo isn't on dev boxes or
// in the pre-push hook, so this runs only when GRAYBOARD_RUST_EXAMPLE names the
// built example; `scripts/e2e.sh rust-sdk` builds it and sets it.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { HostedSession } from "../support/hosted_session.ts";
import { hostedServer, type HostedServer } from "../support/hosted_oauth.ts";
import { startFakeOidc, type FakeOidc } from "../support/fake_oidc.ts";
import { holderOf } from "../support/hosted_rows.ts";
import { accessAudits } from "../support/audit.ts";
import { drained, rows as repoRows } from "../support/repo_sql.ts";
import { until } from "../support/until.ts";

const example = process.env.GRAYBOARD_RUST_EXAMPLE;
const EMAIL = "alice@example.com", ROOT = "root@example.com", SVC = "ingest";
// The example's local label for its session (`stable_id`); the server mints the session's ID and handle.
const SESSION = "rust-roundtrip-1";
const RUST = `${SVC}/w-1`;
const ACTOR = "ci:rust-roundtrip.worker-1";
const TEAM = "w-1-team";

if (!example) console.log("rust_sdk: skipped (set GRAYBOARD_RUST_EXAMPLE to the built roundtrip example, or run scripts/e2e.sh rust-sdk)");

let srv: HostedServer | undefined;
let oidc: FakeOidc | undefined;
const sessions: HostedSession[] = [];
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(s => s.close()));
  await srv?.stop();
  oidc?.stop();
  oidc = undefined;
});

async function roundtrip(auth: "credentials" | "static" | "federated") {
  expect(existsSync(example!)).toBe(true);
  // The CI platform's issuer, which the server trusts by configuration.
  if (auth === "federated") oidc = await startFakeOidc({ clientId: "unused", clientSecret: "s", user: { sub: "repo:o/r:ref:refs/heads/main" } });
  srv = await hostedServer({ admins: [ROOT], ...(oidc ? { federation: { issuers: [oidc.issuer], maxAssertionSeconds: 600 } } : {}) }, EMAIL);
  const s = srv;
  // Through repo_sql, so the run asserts the same rows on a SQLite or a Postgres server (GRAYBOARD_TEST_BACKEND).
  const rows = <T>(sql: string, ...args: (string | number)[]) => repoRows<T>(s, sql, ...args);
  const root = await s.login(ROOT);
  await s.login(EMAIL);
  const admin = async (path: string, body: unknown, status = 201) => {
    const r = await s.api(root, "POST", path, body);
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body as Record<string, any>;
  };
  await admin("/api/admin/services", { name: SVC, owners: [EMAIL] });
  // Two credentials: the example's, and the one the TS session of the service mints with, so the example's tokens are told apart.
  const rust = await admin(`/api/services/${SVC}/credentials`, {});
  const other = await admin(`/api/services/${SVC}/credentials`, {});
  expect(rust.source).toBe("generic");
  await admin("/api/admin/roles/grant", { role: "service_invoke", principal: EMAIL, scope: SVC });
  if (oidc) await admin(`/api/services/${SVC}/credentials/federations`, { client_id: rust.client_id, issuer: oidc.issuer, subject: "repo:o/r:ref:refs/heads/main", claims: {} });

  // The service's other session creates its queue board (so the board is the service's) and later sends the DM.
  const mint = async (c: Record<string, any>) => {
    const minted = await fetch(`${s.base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${c.client_id}:${c.client_secret}`)}` },
      body: new URLSearchParams({ grant_type: "client_credentials" }),
    });
    expect(minted.status).toBe(200);
    return ((await minted.json()) as { access_token: string }).access_token;
  };
  const svcPeer = new HostedSession(`${s.base}/mcp`, await mint(other), "w-0", { delivery: false });
  sessions.push(svcPeer);
  await svcPeer.connect();
  await svcPeer.call("board_create", { name: "work", purpose: "rust sdk queue", kind: "queue" });
  const invoker = await s.hosted(EMAIL, "ts-peer");

  const env: Record<string, string | undefined> = { ...process.env, GRAYBOARD_URL: s.resource, GRAYBOARD_SESSION: SESSION };
  for (const name of ["GRAYBOARD_ISSUER", "GRAYBOARD_CLIENT_ID", "GRAYBOARD_CLIENT_SECRET", "GRAYBOARD_RUN_TOKEN", "GRAYBOARD_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) delete env[name];
  // #1691 test 18: the run names its agent under either credential.
  env.GRAYBOARD_ACTOR = ACTOR;
  // The launcher's static run token, minted with the example's credential, which the example itself never sees.
  if (auth === "static") env.GRAYBOARD_RUN_TOKEN = await mint(rust);
  else if (oidc) Object.assign(env, { GRAYBOARD_ISSUER: s.issuer, GRAYBOARD_CLIENT_ID: rust.client_id, ACTIONS_ID_TOKEN_REQUEST_URL: oidc.workload.url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc.workload.token });
  else Object.assign(env, { GRAYBOARD_ISSUER: s.issuer, GRAYBOARD_CLIENT_ID: rust.client_id, GRAYBOARD_CLIENT_SECRET: rust.client_secret });
  const run = Bun.spawn([example!, "w-1", "work"], { env, stdout: "pipe", stderr: "pipe" });
  const killer = setTimeout(() => run.kill(), 60_000);
  const output = Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);

  // Post only once the Rust session is subscribed and holds an open lease, so the item reaches it through its stream.
  // Its session is the one its bind minted (#1690 §2), found through the name it holds; its grant is the example's credential.
  // An example that exited early (a missing variable, a refused token) fails here with its exit code and stderr.
  let id: string | null = null;
  await until(async () => run.exitCode !== null || (await rows(`SELECT 1 FROM subscriptions WHERE board = 'work' AND handle = ? AND mode = 'push'`, RUST)).length === 1
    && (id = await holderOf(s, RUST)) !== null
    && (await rows(`SELECT 1 FROM hosted_sessions WHERE session_id = ? AND client_id = ? AND lease_deadline IS NOT NULL`, id, rust.client_id)).length === 1, 30_000, "the Rust session subscribed with an open lease");
  if (run.exitCode !== null) { const [code, out, err] = await output; expect({ code, out, err }).toBeUndefined(); }
  // Its session is its actor's root: the handle its bind minted carries the actor its label created, under its credential.
  expect(await rows(`SELECT a.label, a.client_id FROM hosted_handles h JOIN oauth_actors a ON a.id = h.actor_id WHERE h.session_id = ? AND h.root_session_id IS NULL`, id!))
    .toEqual([{ label: ACTOR, client_id: rust.client_id }]);
  const posted = await invoker.call<{ post_id: number }>("board_post", { board: "work", body: "work item" });
  const key = `queue:work:${posted.post_id}`;
  expect(await rows(`SELECT holder FROM claims WHERE key = ?`, key)).toEqual([{ holder: RUST }]);
  const sent = await svcPeer.call<{ message_id: number }>("dm_send", { to: RUST, body: "a direct message" });

  const [code, out, err] = await output;
  clearTimeout(killer);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  expect(out).toContain(`acked ${sent.message_id}`);
  if (auth === "credentials") expect(out).toContain("revoked the run token");
  else expect(out).not.toContain("revoked");
  expect(out).not.toContain(rust.client_secret);

  // The typed team methods: the team exists with the example's agent as its one member, still there after the refused
  // leave; the example read the same through team_members and whoami; the actor-less call was refused and audited.
  expect(await rows(`SELECT a.label FROM teams t JOIN team_actor_members m ON m.team_id = t.id JOIN oauth_actors a ON a.id = m.actor_id WHERE t.name = ?`, TEAM))
    .toEqual([{ label: ACTOR }]);
  expect(out).toContain(`created team ${TEAM} with 1 agent(s), 1 owner`);
  expect(out).toContain(`whoami teams ["${TEAM}"]`);
  expect(out).toContain("team_leave refused: conflict");
  expect(out).toContain("actorless team_create refused: not_service_actor");
  expect(await rows(`SELECT 1 FROM teams WHERE name = 'w-1-other'`)).toEqual([]);
  await drained(s);
  expect((await accessAudits(s, "hosted.tool_refused")).map(a => [a.detail.tool, a.detail.reason, a.detail.client_id])).toEqual([["team", "not_service_actor", rust.client_id]]);

  // The reply is in the item's thread, written as the service's name, and released the queue claim.
  expect(await rows(`SELECT author, body FROM posts WHERE parent_id = ?`, posted.post_id)).toEqual([{ author: RUST, body: "done" }]);
  expect(await rows(`SELECT holder FROM claims WHERE key = ?`, key)).toEqual([]);
  // The DM was acked by its reader.
  expect(await rows(`SELECT reader FROM dm_acks WHERE message_id = ?`, sent.message_id)).toEqual([{ reader: RUST }]);
  // The session ended: its hosted row is gone.
  expect(await rows(`SELECT 1 FROM hosted_sessions WHERE session_id = ?`, id!)).toEqual([]);
  // With its credential the example minted one run token and revoked it at the end; with a static token it revokes
  // nothing (the launcher holds the token). The other credential's token is untouched either way.
  const tokens = (clientId: string) => rows<{ revoked: number }>(`SELECT t.revoked_at IS NOT NULL AS revoked FROM oauth_tokens t JOIN service_credentials c ON c.grant_id = t.grant_id WHERE c.client_id = ?`, clientId);
  expect(await tokens(rust.client_id)).toEqual([{ revoked: auth === "credentials" ? 1 : 0 }]);
  // Federated: its one run token was minted under the rule, from one job token, and no secret was involved.
  if (oidc) {
    expect(await rows(`SELECT t.federation_id IS NOT NULL AS federated, t.secret_id IS NULL AS secretless FROM oauth_tokens t JOIN service_credentials c ON c.grant_id = t.grant_id WHERE c.client_id = ?`, rust.client_id))
      .toEqual([{ federated: 1, secretless: 1 }]);
    expect(oidc.hits.workload).toBe(1);
  }
  expect(await tokens(other.client_id)).toEqual([{ revoked: 0 }]);
}

test.skipIf(!example)("the Rust roundtrip example mints its own token as a service and works a queue item and a DM from its delivery stream", () => roundtrip("credentials"), 90_000);

test.skipIf(!example)("the Rust roundtrip example works the same with only a launcher's static run token (GRAYBOARD_RUN_TOKEN)", () => roundtrip("static"), 90_000);

test.skipIf(!example)("the Rust roundtrip example mints with a CI job's OIDC token and no secret (Federated)", () => roundtrip("federated"), 90_000);
