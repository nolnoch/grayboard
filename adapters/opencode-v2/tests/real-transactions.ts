// #226 §7's hosted races forced against the real pinned OpenCode host (#383). The server runs as its own
// process (real-server.ts), so a pause inside one of its transactions holds that server only; the OpenCode
// host, an out-of-band MCP client on the plugin's own grant (as real-races.ts's rebind) and a second writer
// process (tests/support/hosted-operation.ts, the way an out-of-process admin revoke writes) make the
// overlapping call. Every outcome is read from the server's database: hosted rows, holds, cursors, the
// access_log audit rows and the binding_events `released` reasons.
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { FixtureHost } from "./effect-host.js";
import type { NativeInput } from "./effect-instrument.js";
import type { RealServer } from "./real-server.ts";
import { bounded } from "./reload-state.ts";
import { assertWrote, audits, hostedRow, releases } from "./server-db.ts";
import type { HandleOwners } from "./handle-owners.ts";
import { actorLabel } from "../src/core/wire.js";
import { OPENCODE_CLIENT } from "../../../src/server/oauth-config.ts";
import type { OAuthPrincipal } from "../../../src/server/oauth.ts";
import { transactionProcess } from "../../../tests/support/transaction-process.ts";
import { until } from "./until.ts";

export const transactionScenarios = ["pending-gate", "bind-commit", "register-txn", "attach-revoke", "lease-expire"];

// A plugin request host.ts's fetch shim forwarded: its JSON-RPC method (a new connection's `server/discover`
// included; the HTTP method for one without a body) and the session its `_meta` names, a tool call, or an inbox read
// with its answer.
export type SeenMethod = { method: string; subscriber: boolean; session: string | null };
export type SeenCall = { name: string; session: string | null; subscriber: boolean; args: Record<string, unknown>; cap: string | null };
// A delivery lease the plugin opened, from delivery_open's answer.
export type SeenOpen = { capability: string; ownership: number; bind_gen: number };
export type SeenRead = { uri: string; lease: string | null; text?: string };

export interface TransactionRace {
  scenario: string; boundary: "before" | "after";
  host: FixtureHost; location: { directory: string };
  server: RealServer; db: Database; dbPath: string; blobDir: string; pauses: string; resource: string;
  calls: SeenCall[]; methods: SeenMethod[]; reads: SeenRead[]; admissions: NativeInput[]; opens: SeenOpen[];
  // The plugin's session handles by OpenCode session (#1690 §2): the server never sees a root's OpenCode ID.
  owners: HandleOwners;
  access(): Promise<string>;
  invoke(sessionID: string, tool: string, args: Record<string, unknown>): Promise<void>;
  enroll(sessionID: string, name: string): Promise<unknown>;
  rootState(sessionID: string): Promise<string | undefined>;
  signIn(): Promise<void>;
  outage(value: boolean): void;
}

type ToolResult = { isError?: boolean; content?: unknown };
const RACE = "you@example.com/race";

// The plugin's grant, used out of band: tool calls as any of its sessions, on the same MCP endpoint and server. A
// session is named by handle (#1690 §2): an OpenCode session's is the plugin's; any other label's is the one its own
// bind minted here.
async function outOfBand(f: TransactionRace) {
  const client = new Client({ name: "transaction-race", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.resource), { requestInit: { headers: { Authorization: "Bearer " + await f.access() } } }));
  const minted = new Map<string, string>();
  const call = async (session: string, name: string, args: Record<string, unknown>) => {
    // An OpenCode root's handle is its agent's (#1691 §4): the call names that agent, as the plugin's do. A label this
    // client bound itself has no agent.
    const own = await f.owners.handle(session), handle = minted.get(session) ?? own;
    const result = await client.callTool({ name, arguments: { ...args, ...(handle ? { session: handle } : {}) } }, own ? { headers: { "X-Grayboard-Actor": actorLabel("grayboard-opencode", session) } } : undefined) as ToolResult & { structuredContent?: { session?: unknown } };
    if (name === "bind" && !result.isError && typeof result.structuredContent?.session === "string" && !await f.owners.handle(session)) minted.set(session, result.structuredContent.session);
    return result;
  };
  const ok = async (session: string, name: string, args: Record<string, unknown>) => {
    const result = await call(session, name, args);
    assert(!result.isError, `${name} as ${session} succeeds: ${JSON.stringify(result.content)}`);
    return result;
  };
  return { call, ok, close: () => client.close() };
}

export async function transactionRace(f: TransactionRace) {
  const { db, host, location, server, scenario } = f;
  // A session's row, through the handle the plugin holds for it now.
  const row = async (sessionID: string) => hostedRow(db, await f.owners.handle(sessionID));
  const cursor = (address: string) => db.query<{ last_seen_id: number }, [string, string]>("SELECT last_seen_id FROM mailbox_cursors WHERE address = ? AND stream_type = 'direct' AND stream_ref = ?").get(address, address)?.last_seen_id ?? 0;
  const message = (body: string) => db.query<{ id: number; recipient: string }, [string]>("SELECT id, recipient FROM messages WHERE body = ?").get(body);
  const auditOf = (action: string, session: string, test: (detail: Record<string, unknown>) => boolean = () => true) => audits(db, action).filter(r => r.target === session && test(r.detail));
  const create = async (title: string, parentID?: string) => {
    const s = await host.session.create({ location, title, permissions: [{ action: "*", resource: "*", effect: "allow" }], ...(parentID ? { parentID } : {}) });
    await host.session.switchModel({ sessionID: s.id, model: { providerID: "fixture", id: "fixture" } }); return s.id;
  };
  const root = await create("Transaction race root");
  await f.enroll(root, "race"); await until(async () => (await row(root))?.lease_deadline != null, 20_000, "approved root's lease");
  const oob = await outOfBand(f);
  const sender = "transaction-race-sender";
  await oob.ok(sender, "bind", { name: "sender", create: true });
  try {
    switch (scenario) {
      case "pending-gate": {
        // A pending held at hosted:pending:in-gate makes the bind wait (§7 delivery-safe rebind): the bind
        // reaches the root's gate while the read is in flight, commits nothing until the read answers, and the
        // read answers its batch under the lease it started with.
        const before = (await row(root))!;
        const held = await server.pause("hosted:pending:in-gate");
        await oob.ok(sender, "dm_send", { to: "race", body: "Transaction race pending" });
        await held.hit();
        const paused = f.reads.findLast(r => r.uri === "grayboard://inbox"); assert(paused && paused.text === undefined, "The held pending is the plugin's in-flight inbox read");
        const waiting = await server.trace("bindgate:bind:drain");
        const binding = oob.ok(root, "bind", { name: "be", create: true });
        await waiting.hit();
        assert.deepEqual((await row(root))!.held, ["race"], "The waiting bind holds no new name");
        assert.equal((await row(root))!.bind_gen, before.bind_gen, "The waiting bind moves no bind_gen");
        assert.deepEqual(auditOf("hosted.lease_closed", before.session_id), [], "The waiting bind closes no lease");
        held.release();
        await bounded(binding, 20_000, "The bind runs once the pending answers");
        await until(() => paused.text !== undefined, 20_000, "The held pending answers");
        assert(!paused.text!.includes('"isError":true') && !paused.text!.includes('"error"'), "The held pending answers its batch, not a refusal: " + paused.text);
        assert(paused.text!.includes("Transaction race pending"), "The held pending's batch carries the DM queued before it answered");
        assert.deepEqual((await row(root))!.held, ["race", "be"]);
        assert.equal((await row(root))!.bind_gen, before.bind_gen + 1);
        assert.equal(auditOf("hosted.lease_closed", before.session_id, d => d.reason === "rebound").length, 1, "The bind then closes the read's lease");
        console.log("REAL_TXN_PENDING_GATE_OK", JSON.stringify({ bindGen: [before.bind_gen, (await row(root))!.bind_gen], lease: paused.lease !== null }));
        break;
      }
      case "bind-commit": {
        // A DM sent while the binder is at hosted:bind:after-commit (§7): the new hold is published, the old
        // hold is kept (#451), so the DM is queued for the old name and reaches the root once, under the lease
        // the plugin reopens after the bind: every receipt sent since the bind began carries that lease's
        // capability, so nothing consumed it in the window under the old one.
        const before = (await row(root))!, mark = f.calls.length;
        const held = await server.pause("hosted:bind:after-commit");
        const binding = f.invoke(root, "bind", { name: "be", create: true });
        await held.hit();
        assert.deepEqual((await row(root))!.held, ["race", "be"], "Committed: the bind's hold is published, the old one kept");
        await oob.ok(sender, "dm_send", { to: "race", body: "Transaction race after commit" });
        const dm = message("Transaction race after commit")!;
        assert.equal(dm.recipient, RACE, "Queued for the old name");
        held.release();
        await bounded(binding, 30_000, "The native bind completes");
        await until(() => cursor(RACE) === dm.id, 30_000, "The DM reaches the root under the reopened lease");
        const admitted = f.admissions.filter(a => a.sessionID === root && a.text.includes("Transaction race after commit"));
        assert(admitted.length >= 1 && admitted.every(a => a.id === admitted[0]!.id), "Admitted to the root under one stable id");
        assert.equal((await row(root))!.bind_gen, before.bind_gen + 1);
        const reopened = new Set(f.opens.filter(o => o.bind_gen === before.bind_gen + 1).map(o => o.capability));
        const receipts = f.calls.slice(mark).filter(c => c.name === "delivery_receipt" && c.session === root);
        assert(receipts.length >= 1 && receipts.every(c => c.cap !== null && reopened.has(c.cap)), "Every receipt since the bind is under the reopened lease: " + JSON.stringify(receipts.map(c => c.cap)));
        console.log("REAL_TXN_BIND_COMMIT_OK", JSON.stringify({ message: dm.id, admissions: admitted.length }));
        break;
      }
      case "register-txn": {
        // A registration and the root's bind, each arriving while the other holds the root's gate (§7): the
        // second waits at the gate (the bindgate:wait trace; every hosted request first snapshots its root as a
        // gate reader, so it waits there) and both land, in that order. The first is held at its async boundary
        // just inside the gate, so the server keeps serving and only the gate can make the second wait.
        // Behind a held bind, what waits is the registration wire's connect (a reader); register's own writer wait
        // behind a bind is src/server/hosted-persistence.test.ts's.
        // The child is created only once the first is armed (#1208): the plugin registers a new child as soon as it
        // sees it (the creation's instructions prefetch, which the child's call then shares, #567), so a child made
        // earlier could register before the race began, and that registration, already committed or queued at the
        // gate ahead of the bind, is not the race this proves.
        const body = "Transaction race child write";
        let first: { hit(ms?: number): Promise<void>; release(): void }, binding: Promise<ToolResult>, childCall: Promise<void>, child: string;
        const { bind_gen: gen, ownership_id: ownership } = (await row(root))!;
        if (f.boundary === "before") {
          first = await server.pause("hosted:register:before-txn");
          child = await create("Transaction race child", root);
          childCall = f.invoke(child, "dm_send", { to: "sender", body });
          await first.hit();
          const waiting = await server.trace("bindgate:wait");
          let settled = false;
          binding = oob.ok(root, "bind", { name: "be", create: true });
          binding.then(() => { settled = true; }, () => { settled = true; });
          await waiting.hit();
          assert(!settled, "The root's bind is waiting at the gate");
          assert.equal((await row(root))!.bind_gen, gen, "The waiting bind moves no bind_gen");
        } else {
          const mark = f.calls.length;
          first = await server.pause("hosted:owning:before-txn");
          binding = oob.ok(root, "bind", { name: "be", create: true });
          await first.hit();
          assert(!f.calls.slice(mark).some(c => c.name === "delivery_open"), "The held owning call is the root's bind, not a plugin open");
          // Armed before the child exists, so every registration for it reaches the held gate traced. The registration
          // is a session_register under the root's handle (#1690 §2), which waits at the root's gate.
          const waiting = await server.trace("bindgate:wait"), armed = f.calls.length;
          child = await create("Transaction race child", root);
          childCall = f.invoke(child, "dm_send", { to: "sender", body });
          await until(() => f.calls.slice(armed).some(c => c.name === "session_register" && c.session === root && c.args.child === child), 20_000, "The child's registration is sent while the bind is held");
          await waiting.hit();
        }
        assert.equal((await row(child)), null, "Nothing registered while the first is held");
        first.release();
        await bounded(Promise.all([binding, childCall]), 30_000, "Both land after the release");
        const r = (await row(root))!, c = (await row(child))!;
        assert.equal(c.root_session_id, r.session_id, "The child is registered directly under the root");
        assert.deepEqual(r.held, ["race", "be"]);
        assert.deepEqual([r.ownership_id, r.bind_gen], [ownership, gen + 1], "One rebind of the same ownership; the registration was not refused by it");
        const registered = auditOf("hosted.child_registered", r.session_id, d => d.source_session_id === child), rebound = auditOf("hosted.lease_closed", r.session_id, d => d.reason === "rebound");
        assert.equal(registered.length, 1); assert.equal(rebound.length, 1);
        if (f.boundary === "before") assert(registered[0]!.id < rebound[0]!.id, "The bind committed after the registration it waited for");
        else assert(rebound[0]!.id < registered[0]!.id, "The registration committed after the bind it waited for");
        assert.equal(message(body)?.recipient, "you@example.com/sender");
        assertWrote(db, "dm_send", c, r, OPENCODE_CLIENT);
        console.log("REAL_TXN_REGISTER_OK", JSON.stringify({ boundary: f.boundary, registered: registered[0]!.id, rebound: rebound[0]!.id }));
        break;
      }
      case "attach-revoke": {
        // G1 -> G2 with the attach-versus-revoke race (§7): an owning call under G2 held at hosted:attach:in-txn
        // while G1 is revoked ends attached (one hosted.grant_attached row, nothing released); a revoke of G1
        // held at hosted:revoke:in-txn while the owning call arrives ends released (one released(revoked) per
        // name, no attachment) and the plugin's bind lands under a new G2 ownership. Never both.
        const before = (await row(root))!, g1 = before.grant_id;
        await f.signIn();
        await until(async () => await f.rootState(root) === "paused", 20_000, "The new grant latches receiving approval");
        const refresh = db.query<{ hash: string }, [string]>("SELECT hash FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh' LIMIT 1").get(g1)!.hash;
        const user = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get("you@example.com")!.id;
        const principal: OAuthPrincipal = { authed: { user_id: user, user_email: "you@example.com", kind: "user", session_id: 0 }, grantId: g1, clientId: OPENCODE_CLIENT, writable: true, scopes: ["tools", "delivery"], accessHash: "", accessExpiry: 0, actor: null };
        const releaseFile = join(f.pauses, "revoke-release");
        const revoker = transactionProcess("tests/support/hosted-operation.ts", [f.dbPath, f.blobDir, JSON.stringify({ principal, operation: "revoke", refreshHash: refresh, now: Date.now() })], f.boundary === "before" ? "" : "hosted:revoke:in-txn", releaseFile, "REVOKER");
        // The "after" branch's mark of the plugin's calls before its bind, so the outcome can count every bind it sent.
        let mark = 0;
        try {
          await bounded(revoker.wait("READY"), 20_000, "Revoker ready");
          let binding: Promise<void>;
          if (f.boundary === "before") {
            const held = await server.pause("hosted:attach:in-txn");
            binding = f.invoke(root, "bind", { name: "final", create: true });
            await held.hit();
            revoker.proc.stdin.end();
            await bounded(revoker.wait("OPERATING"), 10_000, "Revoke starts while the attachment is held");
            held.release();
          } else {
            // The revoke will hold the database's write lock in its own process, so the server's pause slot is free. The
            // bind's first write is its admission's gate (settle and rowFor), whose BEGIN IMMEDIATE then waits in
            // SQLite's busy handler (5 s, on the server's one thread) for that lock: tracing the gate's last point
            // before it proves the server reached the write, not merely that the plugin sent the call (#1169). The hit
            // names no request, so the marks are taken before arming and, at the hit, the bind must be the only gated request
            // the plugin sent since: any other could have reached the gate first and left the bind unread behind it.
            // Armed before the revoke takes the lock (#1288): once it holds it, every hosted timer tick's sweep and
            // heartbeat write stalls the server's one thread in that busy handler, so a stdin command sent then could
            // go unread past its deadline, and the hit's deadline covers several such stalls before the bind's turn.
            mark = f.calls.length;
            const marked = f.methods.length, waiting = await server.trace("hosted:gate:checked");
            revoker.proc.stdin.end();
            await bounded(revoker.wait("test pause hit: hosted:revoke:in-txn"), 10_000, "Revoke held in its transaction");
            binding = f.invoke(root, "bind", { name: "final", create: true });
            await until(() => f.calls.slice(mark).some(c => c.name === "bind" && c.session === root), 20_000, "The G2 owning call is sent while the revoke is held");
            await waiting.hit(60_000);
            assert.deepEqual(f.calls.slice(mark).map(c => [c.name, c.session]), [["bind", root]], "The bind is the only call sent since arming");
            // Only a request that names a session reaches a gate (#1690 §2: a tools/call, or a subscriber's under its lease);
            // a sessionless one, such as a new wire's server/discover, can't have been traced.
            const gated = f.methods.slice(marked).filter(m => m.method === "tools/call" || m.subscriber);
            assert.deepEqual(gated.map(({ method, subscriber }) => ({ method, subscriber })), [{ method: "tools/call", subscriber: false }], "The bind's is the only request since arming that could reach a gate, so the gate traced is its");
            await Bun.write(releaseFile, "release");
          }
          assert.equal(await bounded(revoker.proc.exited, 20_000, "Revoker exits"), 0); await revoker.done;
          assert.deepEqual(JSON.parse(revoker.output().trim().split("\n").at(-1)!), { ok: true }, "The revoke commits either way");
          assert.notEqual(db.query<{ revoked_at: number | null }, [string]>("SELECT revoked_at FROM oauth_grants WHERE id = ?").get(g1)?.revoked_at ?? null, null, "G1 is revoked");
          await bounded(binding, 30_000, "The native bind completes");
        } finally { await Bun.write(releaseFile, "release"); await revoker.stop(); }
        const attached = auditOf("hosted.grant_attached", before.session_id);
        const revoked = releases(db).filter(r => r.session_id === before.session_id && r.reason === "revoked");
        if (f.boundary === "before") {
          const now = (await row(root))!;
          assert.equal(now.ownership_id, before.ownership_id, "Attached: the same ownership");
          assert.notEqual(now.grant_id, g1, "Attached to G2");
          // Attached under the root's agent (#1691 §4): its actor and label ride on the row.
          const agent = attached[0]?.detail.actor; assert.match(String(agent), /^act_/);
          assert.deepEqual(attached.map(({ id: _, ...r }) => r), [{ actor: "you@example.com", target: before.session_id, detail: { from: g1, to: now.grant_id, ownership: before.ownership_id, client_id: OPENCODE_CLIENT, actor: agent, actor_label: actorLabel("grayboard-opencode", root) } }]);
          assert.deepEqual(revoked, [], "Revoking G1 after the attachment releases nothing");
          assert(now.held.includes("final"));
        } else {
          assert.deepEqual(attached, [], "Released first: nothing attaches");
          assert.deepEqual(revoked, [{ session_id: before.session_id, name: RACE, reason: "revoked" }], "One released(revoked) per held name");
          await until(async () => { const r = await row(root); return !!r && r.ownership_id !== before.ownership_id && r.held.includes("final"); }, 30_000, "The plugin's bind lands under a new ownership (a bind held past the 5 s busy_timeout fails SQLITE_BUSY and is not retried)");
          assert.notEqual((await row(root))!.grant_id, g1, "The new ownership is G2's");
          // The traced bind was still waiting when the revoke released (#1181): its BEGIN IMMEDIATE waits out the lock in
          // SQLite's busy handler for 5 s, and a release later than that fails it with SQLITE_BUSY, which nothing on the
          // server retries. Every bind the plugin or its transport sent is under the fetch shim that records calls.
          // The root is paused after G2's sign-in, so the subscriber's bindAll can't run. The revoke ended the root (#1690
          // §2), so the traced bind, under the ended root's handle, is refused session_ended and the plugin's one recovery
          // (sessionCall) mints a new session with the same bind: exactly two binds, the traced one with the old handle,
          // then the mint, with none, that landed.
          const binds = f.calls.slice(mark).filter(c => c.name === "bind");
          assert.deepEqual(binds.map(c => [c.session, typeof c.args.session]), [[root, "string"], [root, "undefined"]], "The traced bind under the ended handle, then one minting bind: the plugin sent no other");
          assert.notEqual((await row(root))!.session_id, before.session_id, "The bind that landed minted a new session; IDs never recur");
        }
        console.log("REAL_TXN_ATTACH_REVOKE_OK", JSON.stringify({ boundary: f.boundary, attached: attached.length, revoked: revoked.length }));
        break;
      }
      case "lease-expire": {
        // A reopen racing the expiry sweep at hosted:lease-expire:in-txn (§7): the subscriber is cut off until
        // the lease deadline passes, its retry arrives while the sweep's transaction is held, and the outcome
        // is one released(expired) and a fresh ownership: the expired lease never comes back live.
        const before = (await row(root))!;
        const held = await server.pause("hosted:lease-expire:in-txn");
        f.outage(true);
        await held.hit(45_000);
        // Its retry opens a new connection, so any request it sends now reaches the held server first.
        const mark = f.methods.length;
        f.outage(false);
        await until(() => f.methods.slice(mark).some(m => m.subscriber), 30_000, "The subscriber's retry is sent while the expiry is held");
        held.release();
        await until(async () => { const r = await row(root); return !!r && r.ownership_id !== before.ownership_id && r.lease_deadline !== null; }, 45_000, "The plugin reopens under a new ownership");
        assert.deepEqual(releases(db).filter(r => r.session_id === before.session_id), [{ session_id: before.session_id, name: RACE, reason: "expired" }], "Exactly one released(expired)");
        const ended = db.query<{ end_reason: string | null }, [number]>("SELECT end_reason FROM hosted_ownerships WHERE id = ?").get(before.ownership_id);
        assert.equal(ended?.end_reason, "expired", "The expired ownership stays ended");
        assert.deepEqual((await row(root))!.held, ["race"]);
        console.log("REAL_TXN_LEASE_EXPIRE_OK", JSON.stringify({ expired: before.ownership_id, reopened: (await row(root))!.ownership_id }));
        break;
      }
      default: throw new Error("Unknown transaction race " + scenario);
    }
  } finally { await oob.close(); }
}
