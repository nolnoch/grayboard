// The hosted pi-family extension (#279) in-process: createGrayboard driven
// through a recording Harness against a real server whose public URL is its
// listen address, signed in with a grant seeded for the built-in pi client.
// Covers a root's bind and push delivery, name carry across /new and /fork,
// reload detach and quit release, the child rule (runner marker, the
// in-process registry, fork-is-root), child registration and end under the
// server's child cap, the delivery-lock loser, and the unattributed runner
// child; and what the #436 audit found: a non-canonical config, restarts
// after a sign-in elsewhere, a refused rebind or carry, the Controller's own
// pauses and binds, sign-in and sign-out failures, the bind's place, a reload
// before a receipt, an item reaching a root mid-/new, and a child shut down
// mid-registration. For omp (#280): an idle child re-registering under the
// root its marker names now, an idle end behind a running call, and rootOf.
// The process's sign-in (#581): a signed-out call's offer in each role, a
// subagent taking its root's mode, /grayboard login joining a pending flow,
// an outcome kept across a session switch, and status's last sign-in line.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { SessionFacts } from "../../adapters/hosted-core/src/port.ts";
import { createGrayboard, factReader, INSTRUCTIONS_BACKOFF_MS, INSTRUCTIONS_WAIT_MS, LOGIN_ACTION, SHUTDOWN_CALLS_WAIT_MS, type DeliveryEntry, type Grayboard, type Marker, type SessionInfo } from "../../adapters/pi-family/extension.ts";
import { rootOf, type Agent } from "../../adapters/pi-family/omp-ancestry.ts";
import { piMarker } from "../../adapters/pi-family/entry-pi.ts";
import type { Level } from "../../adapters/hosted-core/src/client.ts";
import type { SignInState } from "../../adapters/hosted-core/src/offer.ts";
import { Controller } from "../../adapters/hosted-core/src/controller.ts";
import { Login } from "../../adapters/hosted-core/src/login.ts";
import { NotStarted, RootDelivery } from "../../adapters/hosted-core/src/root.ts";
import { AccessExpired } from "../../adapters/hosted-core/src/model.ts";
import { CallAborted, ToolProxy, type NativeTool } from "../../adapters/hosted-core/src/proxy.ts";
import { deliveryPath, FileStorage, sessionPath } from "../../adapters/hosted-core/src/storage.ts";
import { Handles } from "../../adapters/hosted-core/src/handles.ts";
import { describeLocation } from "../../src/shared/identity.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { browse, hostedServer, seedGrant, storeLogin, type HostedServer } from "../support/hosted_oauth.ts";
import { seed } from "../support/seed.ts";
import { accessAudits } from "../support/audit.ts";
import { row as sqlRow } from "../support/repo_sql.ts";
import { childOf, holderOf } from "../support/hosted_rows.ts";
import { until } from "../support/until.ts";
import { memorySessions } from "../support/sessions.ts";
import { RELEASE } from "../../src/shared/release.ts";

const CLIENT = "grayboard-pi";
const EMAIL = "alice@example.com";
const SCOPES = ["grayboard:delivery", "grayboard:tools"];
const HELD = "another pi process holds delivery for this session";

let srv: HostedServer, agentDir: string, stateDir: string, user: number, stopped: boolean;
const instances: Instance[] = [];
const PATH = process.env.PATH;
// The extension reads BUS_IDENTITY at a root's start; a runner started under a bus name must not
// bind its own name in every test (#816). The tests that set it restore this cleared value.
const RUNNER_IDENTITY = process.env.BUS_IDENTITY;
beforeAll(() => { delete process.env.BUS_IDENTITY; });
afterAll(() => { if (RUNNER_IDENTITY !== undefined) process.env.BUS_IDENTITY = RUNNER_IDENTITY; });

// The extension's per-harness globalThis slot (extension.ts `shared`): each
// test starts with none, so no sign-in record, mode or voice leaks between tests.
const SLOT = Symbol.for("io.github.nolnoch.grayboard/pi-sessions");
const slots = globalThis as unknown as Record<symbol, { signins: SignInState } | undefined>;
const signins = () => slots[SLOT]?.signins ?? {};

beforeEach(async () => {
  srv = await hostedServer();
  stopped = false;
  delete slots[SLOT];
  agentDir = realpathSync(mkdtempSync(join(tmpdir(), "gb-pi-family-")));
  stateDir = join(agentDir, "grayboard");
  mkdirSync(stateDir, { recursive: true });
  // The system browser's opener (`open`, `xdg-open`) records the URL instead.
  const bin = join(agentDir, "bin");
  mkdirSync(bin);
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(join(agentDir, "opened"))}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${PATH}`;
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ url: srv.resource }));
  user = (await seedGrant(srv, stateDir, CLIENT, EMAIL)).authed.user_id;
});
afterEach(async () => {
  await Promise.all(instances.splice(0).map(i => i.ext.shutdown("quit")));
  // A flow only a subagent or a switched-away root left: its loopback listener goes.
  signins().flow?.abort.abort();
  await signins().flow?.done;
  delete slots[SLOT];
  process.env.PATH = PATH;
  if (!stopped) await srv.stop();
  rmSync(agentDir, { recursive: true, force: true });
});

// One extension runtime (one pi session) with a Harness that records what the
// extension registers, delivers, notifies and records in the session.
type Instance = {
  ext: Grayboard;
  deliveries: { content: string; wake: boolean }[];
  notices: { message: string; level: Level }[];
  records: DeliveryEntry[];
  tools(): NativeTool[];
  call(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
};
// `marker`, a function, is read live (omp's entry: the root as it is now).
// `facts`: the harness's current model and effort (#364), read live.
// `interactive`: the harness's mode outlives a browser round trip (tui, rpc).
function instance(marker: Marker | (() => Marker) = { child: false }, onDeliver?: () => void, facts?: (sessionID: string) => SessionFacts | undefined, interactive = false): Instance {
  let tools: NativeTool[] = [];
  let run: ((tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<CallToolResult>) | undefined;
  const self: Instance = {
    deliveries: [], notices: [], records: [],
    ext: createGrayboard({
      name: "pi", clientId: CLIENT, version: RELEASE, agentDir,
      marker: typeof marker === "function" ? marker : () => marker,
      register: (list, call) => { tools = list; run = call; },
      deliver: (content, wake) => { self.deliveries.push({ content, wake }); onDeliver?.(); },
      notify: (message, level) => { self.notices.push({ message, level }); },
      record: data => { self.records.push(data); },
      // Headless by default: a signed-out call fails at once instead of offering a sign-in (#499).
      interactive: () => interactive,
      ...(facts ? { facts } : {}),
    }),
    tools: () => tools,
    call: (tool, args = {}, signal) => run!(tool, args, signal),
  };
  instances.push(self);
  return self;
}

const texts = (result: CallToolResult) => result.content.flatMap(block => block.type === "text" ? [block.text] : []);
// The server's own result: structuredContent, else its (last) text as JSON.
const payload = (result: CallToolResult) => result.structuredContent ?? JSON.parse(texts(result).at(-1)!);

type Row = { name: string | null; root_session_id: string | null; ownership_id: number; lease_deadline: number | null };
// The root holding the user's `name` (#1690 §2: a root's ID is random, so it is found through the name it bound).
const rootId = (name: string) => holderOf(srv, `${EMAIL}/${name}`);
const row = async (name: string): Promise<Row | null> => rowOf(await rootId(name));
// The child registered under the root holding `rootName` for pi session `raw` (#1690 §4: its row keeps the pi
// session ID as its source).
const childRow = async (rootName: string, raw: string): Promise<Row | null> => {
  const root = await rootId(rootName);
  return rowOf(root === null ? null : await childOf(srv, root, raw));
};
// `name` is the session's first alias, less its user's prefix (sliced here: no instr on Postgres).
const rowOf = async (id: string | null): Promise<Row | null> => {
  if (id === null) return null;
  const r = await sqlRow<Omit<Row, "name"> & { address: string | null }>(srv,
    "SELECT (SELECT address FROM alias_holds WHERE id = session_id ORDER BY bound_at, address LIMIT 1) AS address, root_session_id, ownership_id, lease_deadline FROM hosted_sessions WHERE session_id = ?", id);
  if (!r) return null;
  const { address, ...rest } = r;
  return { name: address === null ? null : address.slice(address.indexOf("/") + 1), ...rest };
};

// The root's line in /grayboard status says it is subscribed under `name`.
const active = (i: Instance, id: string, name: string, ms = 5_000) =>
  until(async () => (await i.ext.status()).includes(`  ${id} (${EMAIL}/${name}): active,`), ms, `${id} active as ${name}`);

async function root(id: string, name: string, extra: Partial<SessionInfo> = {}, create = true) {
  const i = instance();
  await i.ext.start({ id, reason: "startup", ...extra });
  const bound = await i.call("bind", { name, create });
  expect(bound.isError).toBeUndefined();
  await active(i, id, name);
  return i;
}

// Another pi process on this agentDir (none of this process's extension
// state): a sign-in writes a new epoch and grant to the shared store, a
// sign-out revokes and logs the store out.
const loginElsewhere = (epoch: string) => seedGrant(srv, stateDir, CLIENT, EMAIL, undefined, epoch);
const logoutElsewhere = () => storeLogin(srv, stateDir, CLIENT).logout();
// A session in another pi process, with its own grant and connection; given a root's ID, it presents that root's
// stored handle (#1690 §2: a session is reached only by its handle).
async function elsewhere(shares?: string): Promise<ToolProxy> {
  const { token } = await issueOAuth(srv.app.repo, srv.resource, EMAIL, SCOPES, Date.now(), CLIENT);
  const handle = shares ? await new Handles(new FileStorage(sessionPath(stateDir, srv.resource, CLIENT, shares)), async () => {}).get(shares) : undefined;
  return new ToolProxy({
    wire: { url: srv.resource, client: { name: CLIENT, version: RELEASE } },
    sessions: memorySessions(new Map(handle ? [[shares!, handle]] : []), CLIENT),
    harness: "pi", loginAction: "run /grayboard login", auth: { token: async () => token }, report: () => {},
  });
}
// The root's Controller recorded something at or after `since` (its
// diagnostics, persisted in the session's state file).
const recordedSince = async (id: string, since: number) => {
  const records = await new FileStorage(sessionPath(stateDir, srv.resource, CLIENT, id)).get("diagnostics:v1");
  return Array.isArray(records) && records.some(r => r.sessionID === id && r.time >= since);
};
// Holds the in-process server at test pause `point` until the returned
// release runs; `hit` resolves once a request reaches it.
function pauseAt(point: string) {
  const file = join(agentDir, `release-${point.replaceAll(":", "-")}`);
  const spy = spyOn(console, "error");
  process.env.BUS_TEST_PAUSE = point;
  process.env.BUS_TEST_PAUSE_FILE = file;
  return {
    hit: until(() => spy.mock.calls.some(c => String(c[0]).includes(`test pause hit: ${point}`)), 10_000, `pause ${point}`),
    release: () => {
      writeFileSync(file, "");
      delete process.env.BUS_TEST_PAUSE;
      delete process.env.BUS_TEST_PAUSE_FILE;
      spy.mockRestore();
    },
  };
}

test("a root binds through its bind tool; a DM arrives once as a waking <channel>, marked human only from the user's own human", async () => {
  const alpha = instance();
  // The snapshot's tools are registered before the session starts.
  expect(alpha.tools().map(t => t.name)).toContain("bind");
  await alpha.ext.start({ id: "root-alpha", reason: "startup" });
  const bound = await alpha.call("bind", { name: "alpha", create: true });
  expect(bound.isError).toBeUndefined();
  expect(texts(bound)[0]).toStartWith(`Bound to "alpha"`);
  expect(await row("alpha")).toMatchObject({ name: "alpha", root_session_id: null });
  await active(alpha, "root-alpha", "alpha");
  expect((await row("alpha"))!.lease_deadline).not.toBeNull();

  const beta = await root("root-beta", "beta");
  const sent = await beta.call("dm_send", { to: "alpha", body: "hello from beta" });
  expect(sent.isError).toBeUndefined();
  await until(() => alpha.deliveries.length > 0);
  const [dm] = alpha.deliveries;
  expect(dm!.wake).toBe(true);
  expect(dm!.content).toStartWith(`<channel source="grayboard" `);
  expect(dm!.content).toContain(` from="${EMAIL}/beta"`);
  expect(dm!.content).toEndWith(`>\nhello from beta\n</channel>`);
  expect(dm!.content).not.toContain(`human="true"`);

  // The Slack bridge's in-process human for this user.
  const human = await srv.app.application.attachHuman({ user_id: user, user_email: EMAIL, kind: "user", session_id: 0 }, { deliver() {}, closed() {} });
  await seed(srv.app.repo, tx => srv.app.application.send(tx, human.session, `${EMAIL}/alpha`, "hello from slack"));
  await until(() => alpha.deliveries.length > 1);
  // The first was receipted: the next read admitted only the new item.
  expect(alpha.deliveries).toHaveLength(2);
  expect(alpha.deliveries[1]!.wake).toBe(true);
  expect(alpha.deliveries[1]!.content).toContain(` from="${EMAIL}/human"`);
  expect(alpha.deliveries[1]!.content).toContain(` human="true"`);
  expect(beta.deliveries).toEqual([]);
  // Each admission is recorded under the root, then its receipt; never a body.
  const first = `direct:${payload(sent).message_id}`;
  await until(() => alpha.records.filter(r => r.event === "receipted").flatMap(r => r.itemIds).length === 2, 10_000, "both receipts recorded");
  const admitted = alpha.records.filter(r => r.event === "admitted");
  expect(admitted).toHaveLength(2);
  expect(admitted[0]).toMatchObject({ root: "root-alpha", itemId: first, wake: true });
  expect(alpha.records.every(r => r.root === "root-alpha")).toBe(true);
  expect(alpha.records.findIndex(r => r.event === "receipted" && r.itemIds.includes(first))).toBeGreaterThan(alpha.records.indexOf(admitted[0]!));
  expect(JSON.stringify(alpha.records)).not.toContain("hello from");
});

// The harness's model and effort ride its session's requests (#364): peer_list shows the latest, and a switch mid-session
// moves them on the next call. A child of this root, its own pi process, sends its own harness's facts, never the root's.
// The harness is asked for its own session only; a provider that throws is said once and sends none.
test("a root's model and effort show in peer_list and follow a switch; its child reports its own (#364)", async () => {
  const facts: SessionFacts = { model: "anthropic/claude-opus-5-5", effort: "high" };
  const asked = new Set<string>();
  let broken = false;
  const lead = instance(undefined, undefined, id => { asked.add(id); if (broken) throw new Error("runtime gone"); return { ...facts }; });
  await lead.ext.start({ id: "facts-root", reason: "startup" });
  expect((await lead.call("bind", { name: "lead", create: true })).isError).toBeUndefined();
  type Peers = { peers: Array<{ handle: string; model?: string | null; effort?: string | null }> };
  const peers = async (i: Instance) => (payload(await i.call("peer_list", { include_offline: true })) as Peers).peers;
  expect(await peers(lead)).toContainEqual(expect.objectContaining({ handle: `${EMAIL}/lead`, model: "anthropic/claude-opus-5-5", effort: "high" }));
  facts.model = "openai/gpt-6";
  facts.effort = "low";
  expect(await peers(lead)).toContainEqual(expect.objectContaining({ handle: `${EMAIL}/lead`, model: "openai/gpt-6", effort: "low" }));
  const child = instance({ child: true, root: "facts-root" }, undefined, () => ({ model: "anthropic/claude-haiku-5-5" }));
  await child.ext.start({ id: "facts-child", reason: "startup" });
  await child.call("whoami");
  expect((await sqlRow<{ model: string | null }>(srv, "SELECT model FROM ids WHERE id = ?", await childOf(srv, (await rootId("lead"))!, "facts-child")))?.model).toBe("anthropic/claude-haiku-5-5");
  expect(await peers(lead)).toContainEqual(expect.objectContaining({ handle: `${EMAIL}/lead`, model: "openai/gpt-6" }));
  expect([...asked]).toEqual(["facts-root"]);
  broken = true;
  await lead.call("whoami");
  await lead.call("whoami");
  const warned = lead.notices.filter(n => n.message.includes("model and effort"));
  expect(warned).toEqual([{ message: "grayboard: couldn't read session facts-root's model and effort; the server gets none: runtime gone", level: "warning" }]);
  broken = false;
  expect(await peers(lead)).toContainEqual(expect.objectContaining({ handle: `${EMAIL}/lead`, model: "openai/gpt-6", effort: "low" }));
});

test("an explicit BUS_IDENTITY binds at a new root's start (#443), created if new (precedence: hosted_core_root.test.ts)", async () => {
  const saved = process.env.BUS_IDENTITY;
  process.env.BUS_IDENTITY = "Pi-Conf";
  try {
    const i = instance();
    await i.ext.start({ id: "conf-root", reason: "startup" });
    await active(i, "conf-root", "pi-conf");
    expect(await row("pi-conf")).toMatchObject({ name: "pi-conf" });
    expect(i.notices.filter(n => n.level !== "info")).toEqual([]);
  } finally {
    if (saved === undefined) delete process.env.BUS_IDENTITY; else process.env.BUS_IDENTITY = saved;
  }
});

test("a BUS_IDENTITY the naming rule refuses is said, and the extension still loads and starts unbound (#543 audit 1)", async () => {
  const saved = process.env.BUS_IDENTITY;
  process.env.BUS_IDENTITY = "no spaces";
  try {
    const i = instance();
    await i.ext.start({ id: "conf-bad-root", reason: "startup" });
    expect(i.notices).toContainEqual(expect.objectContaining({ level: "warning", message: expect.stringContaining('BUS_IDENTITY is ignored: invalid identity name "no spaces"') }));
    // Unbound, it has no session (#1690 §2: only a bind mints one), so the user holds no name.
    expect(await sqlRow(srv, "SELECT count(*) AS n FROM alias_holds WHERE address LIKE ?", `${EMAIL}/%`)).toEqual({ n: 0 });
  } finally {
    if (saved === undefined) delete process.env.BUS_IDENTITY; else process.env.BUS_IDENTITY = saved;
  }
});

test("/new carries the outgoing root's name, bound with this checkout as its place; a carry refused because another live session holds the name leaves the new session unbound, says so once, and /grayboard resume takes it once the name is free", async () => {
  const sender = await root("carry-sender", "sender");
  const first = await root("carry-1", "carrier");
  await first.ext.shutdown("new");
  // The outgoing session released its ownership.
  expect(await row("carrier")).toBeNull();

  const second = instance();
  await second.ext.start({ id: "carry-2", reason: "new" });
  expect(await row("carrier")).toMatchObject({ name: "carrier", root_session_id: null });
  // The Controller's bind says where, as server mode's `grayboard mcp` did.
  expect(await sqlRow<{ place: string | null }>(srv, "SELECT place FROM hosted_sessions WHERE session_id = ?", await rootId("carrier"))).toEqual({ place: describeLocation(process.cwd()) });
  await active(second, "carry-2", "carrier");
  await sender.call("dm_send", { to: "carrier", body: "to the carried name" });
  await until(() => second.deliveries.length === 1);
  expect(second.deliveries[0]!.content).toContain("to the carried name");
  expect(first.deliveries).toEqual([]);
  // No notice for a carry that took.
  expect(texts(await second.call("whoami"))).toHaveLength(1);

  await second.ext.shutdown("new");
  // Between the two sessions a session in another pi process (its own grant
  // and connection, none of this process's extension state) takes the name.
  const thief = await elsewhere();
  try {
    expect((await thief.call("bind", { name: "carrier", create: false }, "carry-thief")).isError).toBeUndefined();
    // Presented once, its hold is live (#1690 §2): an unpresented one would be a lost bind answer the carry displaces.
    expect((await thief.call("whoami", {}, "carry-thief")).isError).toBeUndefined();
  } finally { await thief.close(); }
  const thiefId = (await rootId("carrier"))!;
  const third = instance();
  await third.ext.start({ id: "carry-3", reason: "new" });
  expect(await rootId("carrier")).toBe(thiefId);
  const result = await third.call("whoami");
  expect(texts(result)).toHaveLength(2);
  expect(texts(result)[0]).toMatch(/^grayboard: this session couldn't take the name \S+\/carrier it carried over \(.*alias_held.*\); it is unbound$/);
  expect(payload(result)).toMatchObject({ unbound: true });
  expect(texts(await third.call("whoami"))).toHaveLength(1);

  // The session keeps the carried name, so the resume its notice names takes
  // it once the holder lets go.
  await srv.app.mcp.sessions.release(thiefId, "expired");
  await third.ext.command("resume");
  await active(third, "carry-3", "carrier");
  expect(await row("carrier")).toMatchObject({ name: "carrier" });
  expect(await rootId("carrier")).not.toBe(thiefId);
});

test("reload detaches, keeping the lease the reloaded instance resumes; quit releases, and a later resume rebinds the remembered name", async () => {
  const sender = await root("reload-sender", "sender");
  const before = await root("reload-1", "reloader");
  const leased = (await row("reloader"))!;
  expect(leased.lease_deadline).not.toBeNull();
  await before.ext.shutdown("reload");
  expect(await row("reloader")).toMatchObject({ name: "reloader", ownership_id: leased.ownership_id });
  expect((await row("reloader"))!.lease_deadline).not.toBeNull();

  const after = instance();
  await after.ext.start({ id: "reload-1", reason: "reload" });
  await active(after, "reload-1", "reloader");
  // The same ownership: the lease was resumed, not replaced.
  expect(await row("reloader")).toMatchObject({ name: "reloader", ownership_id: leased.ownership_id });
  await sender.call("dm_send", { to: "reloader", body: "after reload" });
  await until(() => after.deliveries.length === 1);
  expect(after.deliveries[0]!.content).toContain("after reload");
  expect(before.deliveries).toEqual([]);

  await after.ext.shutdown("quit");
  expect(await row("reloader")).toBeNull();
  const resumed = instance();
  await resumed.ext.start({ id: "reload-1", reason: "resume" });
  await active(resumed, "reload-1", "reloader");
  expect((await row("reloader"))!.ownership_id).not.toBe(leased.ownership_id);
});

// #438 item 26: the harness's abort reaches the hosted call, for a root and
// for a child (whose path wraps it in the unattributed retry); an aborted
// call throws instead of returning an error result for nobody to read.
test("an aborted tool call throws CallAborted, for a root and a child", async () => {
  const lead = instance();
  await lead.ext.start({ id: "abort-root", reason: "startup" });
  expect((await lead.call("bind", { name: "abort-lead", create: true })).isError).toBeUndefined();
  await expect(lead.call("whoami", {}, AbortSignal.abort())).rejects.toBeInstanceOf(CallAborted);
  const child = instance({ child: true, root: "abort-root" });
  await child.ext.start({ id: "abort-child", reason: "startup" });
  await expect(child.call("whoami", {}, AbortSignal.abort())).rejects.toBeInstanceOf(CallAborted);
  // Neither abort broke anything: both still call.
  expect(payload(await lead.call("whoami"))).toMatchObject({ primary: `${EMAIL}/abort-lead` });
  expect((await child.call("whoami")).isError).toBeFalsy();
});

test("a marked child registers under its root before its first call, writes as the root's name, and ends on shutdown", async () => {
  const parent = await root("parent-1", "parent");
  const other = await root("other-1", "other");
  const child = instance({ child: true, root: "parent-1" });
  await child.ext.start({ id: "child-1", reason: "startup" });
  expect(await child.ext.status()).toContain("session: child-1 (subagent of parent-1)");
  expect(await childRow("parent", "child-1")).toBeNull();

  const sent = await child.call("dm_send", { to: "other", body: "from the child" });
  expect(sent.isError).toBeUndefined();
  expect(await childRow("parent", "child-1")).toMatchObject({ name: null });
  await until(() => other.deliveries.length === 1);
  expect(other.deliveries[0]!.content).toContain(` from="${EMAIL}/parent"`);
  expect(other.deliveries[0]!.content).toContain("from the child");
  expect(child.notices).toEqual([]);

  await child.ext.shutdown("quit");
  expect(await childRow("parent", "child-1")).toBeNull();
  // The root keeps its name and delivery.
  expect(await row("parent")).toMatchObject({ name: "parent" });
  await active(parent, "parent-1", "parent");
});

test("a child whose root's ownership lapsed and was rebound registers again on its next call instead of failing unbound; other refusals don't re-register", async () => {
  // Filtered in JS: json_extract is SQLite's.
  const registrations = async () => (await accessAudits(srv, "hosted.child_registered")).filter((r) => r.detail.source_session_id === "lapse-child").length;
  const parent = await root("lapse-root", "lapser");
  const other = await root("lapse-other", "other");
  const child = instance({ child: true, root: "lapse-root" });
  await child.ext.start({ id: "lapse-child", reason: "startup" });
  expect((await child.call("dm_send", { to: "other", body: "before the lapse" })).isError).toBeUndefined();
  // A refusal that isn't about attribution comes back as is.
  const refused = await child.call("claim_release", { key: "never-taken" });
  expect(refused.isError).toBe(true);
  expect(await registrations()).toBe(1);
  const before = (await row("lapser"))!.ownership_id;

  // The root's lease lapses (a suspended laptop); the server ends its
  // ownership and every child registered under it.
  const lapsed = (await rootId("lapser"))!;
  await srv.app.mcp.sessions.release(lapsed, "expired");
  expect(await childOf(srv, lapsed, "lapse-child")).toBeNull();
  // The root's Controller rebinds its name under a new ownership.
  await until(async () => { const r = await row("lapser"); return r?.name === "lapser" && r.ownership_id !== before; });
  await active(parent, "lapse-root", "lapser");

  const sent = await child.call("dm_send", { to: "other", body: "after the lapse" });
  expect(sent.isError).toBeUndefined();
  expect(await registrations()).toBe(2);
  expect(await childRow("lapser", "lapse-child")).not.toBeNull();
  await until(() => other.deliveries.some(d => d.content.includes("after the lapse")));
  expect(other.deliveries.at(-1)!.content).toContain(` from="${EMAIL}/lapser"`);
  // Sent once: the refused attempt ran nothing.
  expect(await sqlRow(srv, "SELECT count(*) AS n FROM messages WHERE body = 'after the lapse'")).toEqual({ n: 1 });
});

test("a session whose parent file is a live root's is that root's child, and so is its own child; a fork started after its source shut down is a root and carries the name", async () => {
  const file = join(agentDir, "sessions", "source.jsonl");
  const source = await root("source-1", "forker", { file });

  const nested = instance();
  await nested.ext.start({ id: "nested-1", reason: "startup", file: join(agentDir, "sessions", "nested.jsonl"), parentFile: file });
  expect(await nested.ext.status()).toContain("session: nested-1 (subagent of source-1)");
  expect((await nested.call("whoami")).isError).toBeUndefined();
  expect(await childRow("forker", "nested-1")).not.toBeNull();
  // A grandchild registers directly under the top root.
  const grandchild = instance();
  await grandchild.ext.start({ id: "grandchild-1", reason: "startup", parentFile: join(agentDir, "sessions", "nested.jsonl") });
  expect((await grandchild.call("whoami")).isError).toBeUndefined();
  expect(await childRow("forker", "grandchild-1")).not.toBeNull();
  await grandchild.ext.shutdown("quit");
  await nested.ext.shutdown("quit");
  expect([await childRow("forker", "nested-1"), await childRow("forker", "grandchild-1")]).toEqual([null, null]);

  // pi shuts the source down before the fork starts.
  await source.ext.shutdown("fork");
  const fork = instance();
  await fork.ext.start({ id: "fork-1", reason: "fork", file: join(agentDir, "sessions", "fork.jsonl"), parentFile: file });
  expect(await fork.ext.status()).toContain("session: fork-1 (root)");
  await active(fork, "fork-1", "forker");
  expect(await row("forker")).toMatchObject({ name: "forker", root_session_id: null });
});

// pi's RPC mode emits session_start twice for a /new or /fork's session
// (pi 1.4.0: AgentSessionRuntime.newSession rebinds the extensions, then the
// new_session command rebinds them again).
test("a second session_start for the same session is ignored: one root takes the carried name, and its shutdown releases it and carries it on", async () => {
  const first = await root("dup-1", "dupper");
  await first.ext.shutdown("new");
  const second = instance();
  await second.ext.start({ id: "dup-2", reason: "new" });
  await second.ext.start({ id: "dup-2", reason: "new" });
  await active(second, "dup-2", "dupper");
  expect(await second.ext.status()).not.toContain("holds delivery");
  await second.ext.shutdown("new");
  expect(await row("dupper")).toBeNull();
  const third = instance();
  await third.ext.start({ id: "dup-3", reason: "new" });
  await active(third, "dup-3", "dupper");
  await third.ext.shutdown("quit");
});

test("130 sequential children under one root each register and end, so the root never reaches the server's 128-child cap", async () => {
  await root("cap-root", "capped");
  for (let n = 0; n < 130; n++) {
    const child = instance({ child: true, root: "cap-root" });
    await child.ext.start({ id: `cap-child-${n}`, reason: "startup" });
    const result = await child.call("whoami");
    expect(result.isError).toBeUndefined();
    expect(await childRow("capped", `cap-child-${n}`)).not.toBeNull();
    await child.ext.shutdown("quit");
  }
  // The last end can commit after its response on Postgres, and an actor's subscriber bucket can hold it a moment.
  const id = await rootId("capped");
  await until(async () => (await sqlRow<{ n: number }>(srv, "SELECT count(*) AS n FROM hosted_sessions WHERE root_session_id = ?", id))?.n === 0, 10_000, "every child's row ended");
}, 120_000);

test("the same session opened twice: the second runs tools-only, says so in its first tool result and in status, and takes delivery when the first quits", async () => {
  const sender = await root("twice-sender", "sender");
  const first = await root("twice", "twin");
  const second = instance();
  await second.ext.start({ id: "twice", reason: "resume" });
  expect(await second.ext.status()).toContain(`delivery: ${HELD}`);
  const result = await second.call("whoami");
  expect(texts(result)[0]).toBe(`grayboard: ${HELD}`);
  expect(payload(result)).toMatchObject({ primary: `${EMAIL}/twin` });
  expect(texts(await second.call("whoami"))).toHaveLength(1);

  // Only the holder admits.
  await sender.call("dm_send", { to: "twin", body: "to the holder" });
  await until(() => first.deliveries.length === 1);
  // Delivery is at-least-once: quitting before the receipt lands replays the item to the next holder (#614).
  await until(() => first.records.some(r => r.event === "receipted"), 10_000, "the holder's receipt");

  await first.ext.shutdown("quit");
  // The loser retries the lock every 5 s.
  await active(second, "twice", "twin", 15_000);
  expect(await second.ext.status()).not.toContain(HELD);
  await sender.call("dm_send", { to: "twin", body: "to the new holder" });
  await until(() => second.deliveries.some(d => d.content.includes("to the new holder")));
  expect(second.deliveries.every(d => !d.content.includes("to the holder\n"))).toBe(true);
  expect(first.deliveries).toHaveLength(1);
}, 30_000);

test("a lock loser that takes delivery before its first call shows no stale held notice", async () => {
  const first = await root("stale", "stale-twin");
  const second = instance();
  await second.ext.start({ id: "stale", reason: "resume" });
  expect(await second.ext.status()).toContain(`delivery: ${HELD}`);
  await first.ext.shutdown("quit");
  await active(second, "stale", "stale-twin", 15_000);
  const result = await second.call("whoami");
  expect(texts(result)).toHaveLength(1);
  expect(payload(result)).toMatchObject({ primary: `${EMAIL}/stale-twin` });
}, 30_000);

test("a logout in one session pauses every session on the agentDir: each other session says once that it's signed out, and status names the login, not resume", async () => {
  const a = await root("logout-a", "logout-a");
  const b = await root("logout-b", "logout-b");
  await a.ext.command("logout");
  const signedOut = "grayboard: Signed out of grayboard in pi; run /grayboard login";
  // Each session's watch reads the grant store's epoch every 2 s.
  await until(() => b.notices.length > 0);
  expect(b.notices).toEqual([{ level: "warning", message: signedOut }]);
  for (const [i, id] of [[a, "logout-a"], [b, "logout-b"]] as const) {
    await until(async () => (await i.ext.status()).includes(`  ${id} (${EMAIL}/${id}): paused, `), 5_000, `${id} paused`);
    const status = await i.ext.status();
    expect(status).toContain("sign-in: signed out (logged_out); run /grayboard login");
    expect(status).toContain(`  ${id} (${EMAIL}/${id}): paused, signed out; run /grayboard login`);
    expect(status).not.toContain("/grayboard resume");
  }
  // The session that logged out already said so; its watch adds nothing.
  expect(a.notices).toEqual([{ level: "info", message: "grayboard: signed out; every pi session on this server pauses until run /grayboard login" }]);
  expect(b.notices).toHaveLength(1);
  const call = await b.call("whoami");
  expect(call.isError).toBe(true);
  expect(texts(call).join("\n")).toContain("run /grayboard login");
  // /grayboard resume can't help while signed out, and says why, once, though the sign-out was already said.
  await b.ext.command("resume");
  expect(b.notices).toEqual([{ level: "warning", message: signedOut }, { level: "warning", message: signedOut }]);
});

test("a runner child with no parent session works as an unregistered session, warns once, and ends its session on quit", async () => {
  const loose = instance({ child: true });
  await loose.ext.start({ id: "loose-1", reason: "startup" });
  expect(loose.notices).toEqual([{ level: "warning", message: "grayboard: this pi subagent has no parent session, so its calls go out as an unregistered session" }]);
  expect(await loose.ext.status()).toContain("session: loose-1 (unattributed subagent)");
  expect(payload(await loose.call("whoami"))).toMatchObject({ unbound: true });
  const bound = await loose.call("bind", { name: "loner", create: true });
  expect(bound.isError).toBeUndefined();
  // Its own root on the server, without a lease: no Controller runs for it.
  expect(await row("loner")).toEqual({ name: "loner", root_session_id: null, ownership_id: expect.any(Number), lease_deadline: null });
  expect(loose.notices).toHaveLength(1);

  await loose.ext.shutdown("quit");
  // The name is free at once, not after the server's idle timeout.
  expect(await row("loner")).toBeNull();
  await root("loner-next", "loner", {}, false);
});

test("a missing config.json, or a URL the extension would refuse, leaves it loading: start warns, and every tool call and status name the fix", async () => {
  const rule = `${join(stateDir, "config.json")} names a server URL that isn't canonical HTTPS (or HTTP loopback) without credentials, query or fragment; run \`grayboard setup --server <url>\` with one that is`;
  const unset = "grayboard is not set up for a server; run `grayboard setup --server <url>`";
  const cases: [string | undefined, string][] = [["http://10.0.0.5:8080/mcp", rule], ["https://grayboard.example/mcp?team=1", rule], [undefined, unset]];
  for (const [url, rule] of cases) {
    if (url) writeFileSync(join(stateDir, "config.json"), JSON.stringify({ url }));
    else rmSync(join(stateDir, "config.json"), { force: true });
    const i = instance();
    await i.ext.start({ id: `noncanonical-${instances.length}`, reason: "startup" });
    expect(i.notices).toEqual([{ level: "warning", message: `grayboard: ${rule}` }]);
    const result = await i.call("whoami");
    expect(result.isError).toBe(true);
    expect(texts(result)).toEqual([`error: ${rule}`]);
    expect(await i.ext.status()).toBe(rule);
  }
});

test("a sign-in in another pi process restarts this root: one active through a re-login keeps delivering, and one a sign-out paused comes back running", async () => {
  const sender = await root("relogin-sender", "sender");
  const a = await root("relogin-a", "racer");
  const since = Date.now();
  await loginElsewhere("relogin-1");
  // The Controller moved on from the old grant: a pause, or the restart's own records.
  await until(() => recordedSince("relogin-a", since), 10_000, "a record after the re-login");
  await active(a, "relogin-a", "racer", 10_000);
  await sender.call("dm_send", { to: "racer", body: "after the re-login" });
  await until(() => a.deliveries.some(d => d.content.includes("after the re-login")), 10_000, "a DM after the re-login");

  await logoutElsewhere();
  await until(async () => (await a.ext.status()).includes(`  relogin-a (${EMAIL}/racer): paused, `), 10_000, "paused by the sign-out");
  await loginElsewhere("relogin-2");
  // Running again, unbound: a new sign-in never inherits the old grant's name.
  await until(async () => (await a.ext.status()).includes("  relogin-a: unbound, "), 10_000, "restarted after the sign-in");
  expect((await a.call("bind", { name: "racer", create: false })).isError).toBeUndefined();
  await active(a, "relogin-a", "racer");
}, 60_000);

test("/new after a sign-in that dropped the root's name carries nothing: a remembered name counts only under the sign-in it was bound with", async () => {
  const a = await root("stale-a", "stalename");
  await logoutElsewhere();
  await until(async () => (await a.ext.status()).includes(`  stale-a (${EMAIL}/stalename): paused, `), 10_000, "paused by the sign-out");
  // The lease lapsed meanwhile, so the name is free to take.
  await srv.app.mcp.sessions.release((await rootId("stalename"))!, "expired");
  await loginElsewhere("stale-relogin");
  await until(async () => (await a.ext.status()).includes("  stale-a: unbound, "), 10_000, "restarted unbound");
  await a.ext.shutdown("new");
  const b = instance();
  await b.ext.start({ id: "stale-b", reason: "new" });
  expect(await rootId("stalename")).toBeNull();
  const result = await b.call("whoami");
  expect(texts(result)).toHaveLength(1);
  expect(payload(result)).toMatchObject({ unbound: true });
  expect(b.notices).toEqual([]);
}, 60_000);

test("a resume whose rebind is refused says so at once and in the next tool result; once the name is free, /grayboard resume rebinds it and the instructions follow", async () => {
  const first = await root("rebind-s", "rebinder");
  await first.ext.shutdown("quit");
  const thief = await elsewhere();
  try {
    expect((await thief.call("bind", { name: "rebinder", create: false }, "rebind-thief")).isError).toBeUndefined();
    // Presented, so the rebind meets a live hold (#1690 §2), not a lost bind answer it displaces.
    expect((await thief.call("whoami", {}, "rebind-thief")).isError).toBeUndefined();
  }
  finally { await thief.close(); }
  const thiefId = (await rootId("rebinder"))!;

  const again = instance();
  await again.ext.start({ id: "rebind-s", reason: "resume" });
  const refused = /^grayboard: this session couldn't take back its name \S+\/rebinder \(Operation refused \(alias_held\).*\); it is unbound$/;
  expect(again.notices).toEqual([{ level: "warning", message: expect.stringMatching(refused) }]);
  const result = await again.call("whoami");
  expect(texts(result)[0]).toMatch(refused);
  expect(payload(result)).toMatchObject({ unbound: true });
  expect(await again.ext.instructions()).toStartWith("Call bind with a task name to send and receive.");

  // The Controller's own bind drops the cached unbound instructions.
  await srv.app.mcp.sessions.release(thiefId, "expired");
  await again.ext.command("resume");
  await active(again, "rebind-s", "rebinder");
  expect(await again.ext.instructions()).toStartWith(`You are "${EMAIL}/rebinder" on grayboard.`);
});

// #438-25: a stalled or failing server neither holds every prompt nor fails silently.
test("a model call waits at most INSTRUCTIONS_WAIT_MS for the instructions; a timeout or failure is said once, backs off, and a success clears it", async () => {
  const r = await root("slow-s", "slow");
  const real = RootDelivery.prototype.instructions;
  let mode: "stall" | "late" | "fail" | "signed-out" | "starting" | "real" = "stall";
  let land: (() => void) | undefined;
  const fetch = spyOn(RootDelivery.prototype, "instructions").mockImplementation(function (this: RootDelivery) {
    switch (mode) {
      case "stall": return new Promise<never>(() => {});
      case "late": return new Promise<string | undefined>(resolve => { land = () => resolve("late text"); });
      case "fail": return Promise.reject(new Error("boom"));
      case "signed-out": return Promise.reject(new Error("wrapped", { cause: new AccessExpired("pi", LOGIN_ACTION) }));
      case "starting": return Promise.reject(new NotStarted());
      case "real": return real.call(this);
    }
  });
  const wall = Date.now;
  let skew = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => wall() + skew);
  const warning = (why: string) => ({ level: "warning" as Level, message: `grayboard: fetching the instructions ${why}, so they aren't refreshed; trying again after ${INSTRUCTIONS_BACKOFF_MS / 1000} s or once a fetch answers` });
  try {
    r.notices.length = 0;
    const began = performance.now();
    expect(await r.ext.instructions()).toBeUndefined();
    const waited = performance.now() - began;
    expect(waited).toBeGreaterThanOrEqual(INSTRUCTIONS_WAIT_MS - 50);
    expect(waited).toBeLessThan(INSTRUCTIONS_WAIT_MS + 1_500);
    const slow = warning(`took longer than ${INSTRUCTIONS_WAIT_MS} ms`);
    expect(r.notices).toEqual([slow]);

    // Backing off: no fetch at all, so no wait.
    expect(await r.ext.instructions()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Past the backoff a failure fetches again, unsaid while the streak lasts.
    skew += INSTRUCTIONS_BACKOFF_MS + 1;
    mode = "fail";
    expect(await r.ext.instructions()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(r.notices).toEqual([slow]);

    // A success ends the streak; the next failure is said again, with its cause.
    skew += INSTRUCTIONS_BACKOFF_MS + 1;
    mode = "real";
    expect(await r.ext.instructions()).toStartWith(`You are "${EMAIL}/slow" on grayboard.`);
    mode = "fail";
    expect(await r.ext.instructions()).toBeUndefined();
    expect(r.notices).toEqual([slow, warning("failed: boom")]);

    // A timed-out fetch that then lands ends its backoff: the next call fetches at once.
    skew += INSTRUCTIONS_BACKOFF_MS + 1;
    mode = "late";
    expect(await r.ext.instructions()).toBeUndefined();
    land!();
    mode = "real";
    await until(async () => (await r.ext.instructions()) !== undefined);
    expect(fetch).toHaveBeenCalledTimes(6);

    // A sign-out and a root still starting are neither said nor backed off.
    r.notices.length = 0;
    for (const m of ["signed-out", "starting"] as const) {
      mode = m;
      expect(await r.ext.instructions()).toBeUndefined();
    }
    mode = "real";
    expect(await r.ext.instructions()).toStartWith(`You are "${EMAIL}/slow" on grayboard.`);
    expect(r.notices).toEqual([]);
  } finally { fetch.mockRestore(); clock.mockRestore(); }
});

// #1020: a team the user left reads as missing (not_found), which a resume skips like a revoked name.
test("a resume whose team name is refused because its user left the team skips that name and resumes the rest", async () => {
  const bob = await srv.login("bob@example.com");
  expect((await srv.api(bob, "POST", "/api/teams", { name: "eng" })).status).toBe(201);
  expect((await srv.api(bob, "POST", "/api/teams/eng/add", { member: EMAIL })).status).toBe(200);
  const first = await root("team-s", "keeper");
  expect((await first.call("bind", { name: "eng/build", create: true })).isError).toBeUndefined();
  await first.ext.shutdown("quit");
  expect((await srv.api(bob, "POST", "/api/teams/eng/remove", { member: EMAIL })).status).toBe(200);

  const again = instance();
  await again.ext.start({ id: "team-s", reason: "resume" });
  await active(again, "team-s", "keeper");
  expect(again.notices.map(n => n.message).join("\n")).toContain("not_found");
});

// #523: a child is told it acts as its root's name as a subagent, not given its root's delivery lines.
test("a child's system-prompt instructions are its registered session's, even fetched before its first call", async () => {
  await root("prompt-root", "prompter");
  const child = instance({ child: true, root: "prompt-root" });
  await child.ext.start({ id: "prompt-child", reason: "startup" });
  const instructions = await child.ext.instructions();
  const childId = await childOf(srv, (await rootId("prompter"))!, "prompt-child");
  expect(childId).not.toBeNull();
  expect(instructions).toStartWith(`You are a subagent acting as "${EMAIL}/prompter" on grayboard; what you write shows your ID ${childId} as via.`);
  expect((await child.call("whoami")).isError).toBeUndefined();
});

test("a pause the Controller's run loop reaches on its own is said at once and in the next tool result, and /grayboard resume restarts it", async () => {
  const a = await root("sink-a", "sinker");
  // The same session bound to another name outside this extension: the run
  // loop won't deliver under a binding it didn't make.
  const other = await elsewhere("sink-a");
  try { expect((await other.call("bind", { name: "switched", create: true }, "sink-a")).isError).toBeUndefined(); }
  finally { await other.close(); }
  const paused = "grayboard: delivery paused: Operation failed; run /grayboard resume";
  await until(() => a.notices.length > 0, 10_000, "a notice");
  expect(a.notices).toEqual([{ level: "warning", message: paused }]);
  expect(texts(await a.call("whoami"))[0]).toBe(paused);
  // /grayboard resume restarts the paused root: it runs again under its own name.
  await a.ext.command("resume");
  // The command says the root's state when resume returns (extension.ts `resume`): "approved",
  // or "active" if delivery already opened (#1178). Status is the proof it's running again.
  expect([
    "grayboard: approved: Bound sinker, switched; opening delivery",
    "grayboard: active: Subscribed as sinker, switched; receipts follow durable root admission",
  ]).toContainEqual(a.notices[1]?.message ?? "");
  expect(a.notices[1]?.level).toBe("info");
  await until(async () => (await a.ext.status()).includes(`  sink-a (${EMAIL}/sinker, ${EMAIL}/switched): active,`), 5_000, "sink-a active as sinker, switched");
  // Only paused and degraded states reach the UI on their own (root.ts sink): no second pause.
  expect(a.notices).toHaveLength(2);
  const resumed = texts(await a.call("whoami"));
  expect(resumed).toHaveLength(1);
  expect(JSON.parse(resumed[0]!)).toMatchObject({ primary: `${EMAIL}/sinker`, held: [`${EMAIL}/sinker`, `${EMAIL}/switched`] });
});

test("with the server down, /grayboard logout signs out but warns that its revoke is queued, and a failed /grayboard login names login, not resume", async () => {
  const a = await root("down-a", "downer");
  await srv.stop();
  stopped = true;
  await a.ext.command("logout");
  expect(a.notices.at(-1)).toEqual({ level: "warning", message: expect.stringMatching(/^grayboard: Signed out; revoking the grant failed and stays queued for the next login \(.+\); every pi session on this server pauses until run \/grayboard login$/) });
  await a.ext.command("login");
  expect(a.notices.at(-1)).toEqual({ level: "error", message: expect.stringMatching(/^grayboard: sign-in failed: .+; run \/grayboard login to try again$/) });
  expect(a.notices.some(n => n.message.includes("/grayboard resume"))).toBe(false);
  expect(await a.ext.status()).toMatch(/\nlast sign-in: command at \d{4}-\d\d-\d\dT\S+Z: failed: .+/);
}, 30_000);

test("a /reload between an item's admission and its receipt doesn't deliver it twice: admission is idempotent per item across the reload", async () => {
  const sender = await root("dup-sender", "sender");
  let reloaded: Promise<Instance> | undefined;
  // Reloads inside the first delivery, before its receipt goes out.
  const before: Instance = instance(undefined, () => {
    reloaded ??= (async () => {
      await before.ext.shutdown("reload");
      const after = instance();
      await after.ext.start({ id: "dup-1", reason: "reload" });
      return after;
    })();
  });
  await before.ext.start({ id: "dup-1", reason: "startup" });
  expect((await before.call("bind", { name: "duper", create: true })).isError).toBeUndefined();
  await active(before, "dup-1", "duper");
  const first = `direct:${payload(await sender.call("dm_send", { to: "duper", body: "first" })).message_id}`;
  const after = await until(() => reloaded, 10_000, "the reload");
  await active(after, "dup-1", "duper");
  // Items admit in order: once the second arrives, the first was read again and skipped.
  await sender.call("dm_send", { to: "duper", body: "second" });
  await until(() => after.deliveries.some(d => d.content.includes("second")), 10_000, "the second DM");
  expect(before.deliveries.map(d => d.content.includes("first"))).toEqual([true]);
  expect(after.deliveries.filter(d => d.content.includes("first"))).toEqual([]);
  // The re-read after the reload admits nothing new, so records no second admission.
  expect(before.records.filter(r => r.event === "admitted").map(r => r.itemId)).toEqual([first]);
  expect(after.records.filter(r => r.event === "admitted" && r.itemId === first)).toEqual([]);
});

// A call held on its child's registration is a call in flight: the shutdown lets it land, then ends the registration
// it made (#1690 §4: the end goes over the root's handle, so nothing it sends after can start the child again).
test("a child shut down while its registration is in flight still ends it, so it never counts toward the root's child cap", async () => {
  await root("midreg-root", "midreg");
  const child = instance({ child: true, root: "midreg-root" });
  await child.ext.start({ id: "midreg-child", reason: "startup" });
  const pause = pauseAt("hosted:register:before-txn");
  const call = child.call("whoami").catch(error => error);
  let down: Promise<void>;
  try {
    await pause.hit;
    down = child.ext.shutdown("quit");
  } finally { pause.release(); }
  await down;
  const result = await call;
  expect(result.isError, texts(result).join("\n")).toBeUndefined();
  expect(await childRow("midreg", "midreg-child")).toBeNull();
});

test("a child's instructions fetch held on its register lands before the child's end, which ends the registration it made (#1160)", async () => {
  await root("midreg-fetch-root", "midregf");
  const child = instance({ child: true, root: "midreg-fetch-root" });
  await child.ext.start({ id: "midreg-fetch-child", reason: "startup" });
  const pause = pauseAt("hosted:register:before-txn");
  const fetched = child.ext.instructions();
  let down: Promise<void>;
  try {
    await pause.hit;
    down = child.ext.shutdown("quit");
  } finally { pause.release(); }
  await down;
  expect(await fetched).toStartWith(`You are a subagent acting as "${EMAIL}/midregf" on grayboard;`);
  expect(await childRow("midregf", "midreg-fetch-child")).toBeNull();
});

// Holds the first request after this whose body names `marker` until `release` (or rejects it with `fail`), and
// notes whether a session_end goes out meanwhile.
function holdCall(marker: string) {
  const real = globalThis.fetch;
  let settle: ((ok: boolean) => void) | undefined, hit!: () => void, endedAt = 0;
  const holding = new Promise<void>(resolve => { hit = resolve; });
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = input instanceof Request ? await input.clone().text() : typeof init?.body === "string" ? init.body : "";
    if (!settle && body.includes(marker)) {
      const ok = await new Promise<boolean>(resolve => { settle = resolve; hit(); });
      if (!ok) throw new Error("held call failed");
    } else if (body.includes('"session_end"') && !endedAt) endedAt = Date.now();
    return real(input, init);
  }) as typeof fetch);
  return { holding, endedAt: () => endedAt, release: () => settle?.(true), fail: () => settle?.(false), restore: () => spy.mockRestore() };
}

// #1477: a pi/omp child's or loose session's shutdown waits for calls already sent before its end (#1160), and
// only up to SHUTDOWN_CALLS_WAIT_MS, inside omp's 2 s handler cap. A loose session binds nothing, so it holds no
// session (#1690 §2) and sends no end: its shutdown's wait is what's seen.
for (const kind of ["child", "loose"] as const) {
  const start = async (tag: string) => {
    if (kind === "child") await root(`wait-${tag}-root`, `w${tag}`);
    const s = instance(kind === "child" ? { child: true, root: `wait-${tag}-root` } : { child: true });
    await s.ext.start({ id: `wait-${tag}-${kind}`, reason: "startup" });
    expect((await s.call("whoami")).isError).toBeUndefined();
    return s;
  };
  // What `start(tag)`'s session left on the server: a child's row under its root; a loose session, which binds
  // nothing, any session of the user's.
  const left = async (tag: string) => kind === "child"
    ? childRow(`w${tag}`, `wait-${tag}-${kind}`)
    : sqlRow(srv, "SELECT session_id FROM hosted_sessions WHERE user_id = ?", user);

  test(`a ${kind} session's shutdown waits for a call already sent, which lands before the end`, async () => {
    const s = await start(`land${kind[0]}`);
    const hold = holdCall("peer_list");
    try {
      const running = s.call("peer_list");
      await hold.holding;
      let downAt = 0;
      const down = s.ext.shutdown("quit").then(() => { downAt = Date.now(); });
      await until(() => hold.endedAt() > 0 || downAt > 0, 500, "an early end").catch(() => {});
      expect(hold.endedAt(), "the end went out while the call was held").toBe(0);
      expect(downAt, "the shutdown finished while the call was held").toBe(0);
      hold.release();
      const listed = await running;
      expect(listed.isError, texts(listed).join("\n")).toBeUndefined();
      await down;
      if (kind === "child") expect(hold.endedAt()).toBeGreaterThan(0);
      else expect(hold.endedAt()).toBe(0);
    } finally { hold.restore(); }
    expect(await left(`land${kind[0]}`)).toBeNull();
  });

  test(`a ${kind} session's shutdown waits at most SHUTDOWN_CALLS_WAIT_MS for a stalled call`, async () => {
    const s = await start(`stall${kind[0]}`);
    const hold = holdCall("peer_list");
    try {
      const running = s.call("peer_list");
      await hold.holding;
      const t0 = Date.now();
      await s.ext.shutdown("quit");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(SHUTDOWN_CALLS_WAIT_MS - 50);
      expect(Date.now() - t0).toBeLessThan(2_000);
      if (kind === "child") expect(hold.endedAt() - t0).toBeGreaterThanOrEqual(SHUTDOWN_CALLS_WAIT_MS - 50);
      else expect(hold.endedAt()).toBe(0);
      expect(await left(`stall${kind[0]}`)).toBeNull();
      // The stalled call goes out after the end and fails (a child's on its ended handle), registering nothing again.
      hold.release();
      expect((await running).isError).toBe(true);
      expect(await left(`stall${kind[0]}`)).toBeNull();
    } finally { hold.restore(); }
  });
}

test("an item sent while a root's /new reads the carried name stays for the new session: the run loop stopped before the read, so the outgoing one neither delivers nor receipts it", async () => {
  const sender = await root("closing-sender", "sender");
  const first = await root("closing-1", "closer");
  const carried = Controller.prototype.carried;
  const { promise: reached, resolve: entered } = Promise.withResolvers<void>();
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  // Holds the outgoing session's carry read, which the Controller makes in its
  // queue after stopping the root's run loop (#444): no admit can land in it.
  let running: boolean | undefined;
  const spy = spyOn(Controller.prototype, "carried").mockImplementation(async function (this: Controller, id: string) {
    if (id === "closing-1") {
      // The root's run loop task is private; read only to prove it ended before the read.
      const roots: unknown = Reflect.get(this, "roots");
      running = roots instanceof Map ? !!roots.get(id)?.task : undefined;
      entered();
      await gate;
    }
    return carried.call(this, id);
  });
  let down: Promise<void> | undefined;
  try {
    down = first.ext.shutdown("new");
    await reached;
    expect(running).toBe(false);
    await sender.call("dm_send", { to: "closer", body: "sent while closing" });
  } finally {
    open();
    await down;
    spy.mockRestore();
  }
  expect(first.deliveries).toEqual([]);
  const second = instance();
  await second.ext.start({ id: "closing-2", reason: "new" });
  await active(second, "closing-2", "closer");
  await until(() => second.deliveries.some(d => d.content.includes("sent while closing")), 10_000, "the DM in the new session");
});

// omp (#280): a subagent idle after its run (agent_end) ends its child row;
// revived after its main session's /new, it registers under the new root.
test("an idle child ends its registration, and its next call registers it under the root its marker names then", async () => {
  await root("first-root", "first");
  let marker: Marker = { child: true, root: "first-root" };
  const child = instance(() => marker);
  await child.ext.start({ id: "moving-child", reason: "startup" });
  expect((await child.call("whoami")).isError).toBeUndefined();
  expect(await childRow("first", "moving-child")).not.toBeNull();

  await child.ext.idle();
  expect(await childRow("first", "moving-child")).toBeNull();

  await root("second-root", "second");
  marker = { child: true, root: "second-root" };
  expect(await child.ext.status()).toContain("session: moving-child (subagent of second-root)");
  expect((await child.call("whoami")).isError).toBeUndefined();
  expect(await childRow("second", "moving-child")).not.toBeNull();
});

// omp may start a subagent's next run before the last one's agent_end
// reaches the extension: the end waits for the calls already running. The
// call's request is held on its way out; ended before it reaches the server,
// the child would be unregistered and the send refused as unbound. The hold
// lasts until another request naming the child goes out (an end that didn't
// wait) or, at most, a second: the end that waits sends nothing until the
// call lands, so only the bound can end the hold, and no event marks
// "nothing was sent".
test("an idle end waits for a call already running, which completes under its registration", async () => {
  await root("busy-root", "busy");
  const other = await root("busy-other", "other");
  const child = instance({ child: true, root: "busy-root" });
  await child.ext.start({ id: "busy-child", reason: "startup" });
  expect((await child.call("whoami")).isError).toBeUndefined();

  const real = globalThis.fetch;
  let held: (() => void) | undefined, hit: () => void, early = false;
  const holding = new Promise<void>(resolve => { hit = resolve; });
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = input instanceof Request ? await input.clone().text() : typeof init?.body === "string" ? init.body : "";
    if (!held && body.includes("sent across the idle")) {
      await new Promise<void>(resolve => { held = resolve; hit(); });
    } else if (held && body.includes("busy-child")) {
      early = true;
      held();
    }
    return real(input, init);
  }) as typeof fetch);
  try {
    const running = child.call("dm_send", { to: "other", body: "sent across the idle" });
    await holding;
    const idling = child.ext.idle();
    await until(() => early, 1_000, "an early end").catch(() => {});
    expect(early, "the end went out while the call was held").toBe(false);
    held!();
    const sent = await running;
    expect(sent.isError, texts(sent).join("\n")).toBeUndefined();
    await idling;
  } finally { spy.mockRestore(); }
  expect(await childRow("busy", "busy-child")).toBeNull();
  await until(() => other.deliveries.some(d => d.content.includes("sent across the idle")), 10_000, "the DM");
});

test("rootOf walks parentIds to a main session, naming the subagents between outermost first", () => {
  const agents = new Map<string, Agent>([
    ["Main", { raw: "S0", main: true }],
    ["0-Task", { raw: "S1", main: false, parent: "Main" }],
    ["0-Task.0-Explore", { raw: "S2", main: false, parent: "0-Task" }],
    ["Loop-a", { raw: "La", main: false, parent: "Loop-b" }],
    ["Loop-b", { raw: "Lb", main: false, parent: "Loop-a" }],
  ]);
  expect(rootOf(agents, "Main")).toEqual({ root: "S0", via: [] });
  expect(rootOf(agents, "0-Task")).toEqual({ root: "S0", via: ["S1"] });
  expect(rootOf(agents, "0-Task.0-Explore")).toEqual({ root: "S0", via: ["S1", "S2"] });
  expect(rootOf(agents, "gone")).toBeUndefined();
  expect(rootOf(agents, undefined)).toBeUndefined();
  expect(rootOf(agents, "Loop-a")).toBeUndefined();
  // The main session's /new overwrites its entry; its subagents' chains reach the new root.
  agents.set("Main", { raw: "S0-new", main: true });
  expect(rootOf(agents, "0-Task.0-Explore")).toEqual({ root: "S0-new", via: ["S1", "S2"] });
});

// #444: the drift between the pi/omp and Claude Code copies of the hosted
// session shell, each resolved once in hosted-core's client.ts and root.ts.

test("a tool call that throws (an unknown tool's JSON-RPC error) comes back as an error result with the retry and the server's message", async () => {
  const a = await root("throw-a", "thrower");
  const result = await a.call("no_such_tool");
  expect(result.isError).toBe(true);
  expect(texts(result)).toEqual([expect.stringMatching(/^error: Operation failed; call the tool again \(.+no_such_tool.*\)$/)]);
});

test("a lease release that fails at shutdown is said once: the server down, then quit", async () => {
  const a = await root("downquit-a", "downquit");
  await srv.stop();
  stopped = true;
  const before = a.notices.length;
  await a.ext.shutdown("quit");
  expect(a.notices.slice(before)).toEqual([{ level: "warning", message: expect.stringMatching(/^grayboard: delivery degraded: session_end failed \(server_unreachable\)/) }]);
});

test("a lease release that fails at shutdown is said once: a logout elsewhere, then quit", async () => {
  const a = await root("outquit-a", "outquit");
  await logoutElsewhere();
  await until(async () => (await a.ext.status()).includes(`  outquit-a (${EMAIL}/outquit): paused, `), 10_000, "paused by the sign-out");
  await until(() => a.notices.length > 0, 10_000, "the sign-out said");
  const before = a.notices.length;
  await a.ext.shutdown("quit");
  expect(a.notices.slice(before)).toEqual([{ level: "warning", message: expect.stringMatching(/^grayboard: delivery degraded: session_end failed/) }]);
});

test("a sign-in elsewhere while a root's start is in flight waits for that start: resume is never entered beside it", async () => {
  const resume = Controller.prototype.resume, watch = Login.prototype.watch;
  let entered = 0;
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  const resumeSpy = spyOn(Controller.prototype, "resume").mockImplementation(async function (this: Controller, id: string) {
    entered++;
    await gate;
    return resume.call(this, id);
  });
  // The session's own watch is the first one made (the Controller's comes with its first resume).
  const changed: (() => void)[] = [];
  const watchSpy = spyOn(Login.prototype, "watch").mockImplementation(function (this: Login, fn: () => void, ms?: number) {
    changed.push(fn);
    return watch.call(this, fn, ms);
  });
  const token = spyOn(Login.prototype, "token");
  try {
    const a = instance();
    const started = a.ext.start({ id: "overlap-1", reason: "startup" });
    await until(() => entered === 1, 10_000, "the start's resume");
    await loginElsewhere("overlap-relogin");
    const calls = token.mock.calls.length;
    changed[0]!();
    await until(() => token.mock.calls.length > calls, 10_000, "the credential change's token read");
    // A second resume would follow within a few file reads; none comes while the first is held.
    await until(() => entered > 1, 2_000).catch(() => {});
    expect(entered).toBe(1);
    open();
    await started;
  } finally {
    open();
    resumeSpy.mockRestore();
    watchSpy.mockRestore();
    token.mockRestore();
  }
});

test("a delivery lock that can't be opened (not BUSY) is said; the root runs tools-only without a held claim, and /grayboard resume retries it", async () => {
  const path = deliveryPath(stateDir, srv.resource, CLIENT, "lockfail-1");
  mkdirSync(path, { recursive: true });
  const a = instance();
  await a.ext.start({ id: "lockfail-1", reason: "startup" });
  expect(a.notices).toEqual([{ level: "error", message: expect.stringMatching(/^grayboard: couldn't take delivery: /) }]);
  const status = await a.ext.status();
  expect(status).toContain("delivery: couldn't take delivery: ");
  expect(status).not.toContain(HELD);
  const bound = await a.call("bind", { name: "lockfail", create: true });
  expect(bound.isError).toBeUndefined();
  expect(texts(bound).join("\n")).not.toContain(HELD);
  rmSync(path, { recursive: true });
  await a.ext.command("resume");
  await active(a, "lockfail-1", "lockfail");
});

test("a root whose delivery lock can't be opened ends the session its calls bound on quit", async () => {
  mkdirSync(deliveryPath(stateDir, srv.resource, CLIENT, "lockquit-1"), { recursive: true });
  const a = instance();
  await a.ext.start({ id: "lockquit-1", reason: "startup" });
  expect((await a.call("bind", { name: "lockquit", create: true })).isError).toBeUndefined();
  expect(await row("lockquit")).toMatchObject({ name: "lockquit" });
  await a.ext.shutdown("quit");
  expect(await row("lockquit")).toBeNull();
});

test("/grayboard resume on a root in lock error says so when another process now holds delivery", async () => {
  const path = deliveryPath(stateDir, srv.resource, CLIENT, "lockheld-1");
  mkdirSync(path, { recursive: true });
  const a = instance();
  await a.ext.start({ id: "lockheld-1", reason: "startup" });
  rmSync(path, { recursive: true });
  await root("lockheld-1", "lockheld");
  a.notices.length = 0;
  await a.ext.command("resume");
  expect(a.notices).toEqual([{ level: "warning", message: `grayboard: ${HELD}` }]);
  expect(await a.ext.status()).not.toContain("couldn't take delivery");
});

test("a held root or a child shut down before its first connect finishes doesn't say it couldn't reach the server", async () => {
  await root("earlyquit-1", "earlyquit");
  const held = instance();
  await held.ext.start({ id: "earlyquit-1", reason: "startup" });
  await held.ext.shutdown("new");
  const child = instance({ child: true, root: "earlyquit-1" });
  await child.ext.start({ id: "earlyquit-child", reason: "startup" });
  await child.ext.shutdown("quit");
  expect([...held.notices, ...child.notices].filter(n => n.message.includes("couldn't reach the server"))).toEqual([]);
});

test("a quit while a reloaded root's start is in flight still releases the lease the reload kept", async () => {
  const before = await root("inflight-1", "inflight");
  await before.ext.shutdown("reload");
  expect((await row("inflight"))!.lease_deadline).not.toBeNull();
  const resume = Controller.prototype.resume;
  const { promise: reached, resolve: entered } = Promise.withResolvers<void>();
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  const spy = spyOn(Controller.prototype, "resume").mockImplementation(async function (this: Controller, id: string) {
    if (id === "inflight-1") { entered(); await gate; }
    return resume.call(this, id);
  });
  try {
    const after = instance();
    const started = after.ext.start({ id: "inflight-1", reason: "reload" });
    await reached;
    const down = after.ext.shutdown("quit");
    open();
    await down;
    await started;
  } finally {
    open();
    spy.mockRestore();
  }
  expect(await row("inflight")).toBeNull();
});

test("a tools-only root (delivery held elsewhere) refuses bind and unbind: the holder owns the binding", async () => {
  await root("held-bind", "holder");
  const second = instance();
  await second.ext.start({ id: "held-bind", reason: "resume" });
  for (const [tool, args] of [["bind", { name: "intruder", create: true }], ["unbind", {}]] as const) {
    const refused = await second.call(tool, args);
    expect(refused.isError).toBe(true);
    expect(texts(refused).at(-1)).toBe(`error: ${HELD}; bind and unbind work from the process that holds delivery`);
  }
  expect(await row("holder")).toMatchObject({ name: "holder" });
});

test("an unreadable session state file before the first start is said, each failure once", async () => {
  const path = sessionPath(stateDir, srv.resource, CLIENT, "corrupt-1");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "not json");
  const a = instance();
  await a.ext.start({ id: "corrupt-1", reason: "startup" });
  await until(() => a.notices.length > 0, 10_000, "a notice");
  await a.ext.shutdown("quit");
  // The restore couldn't read the file; the save of its own record couldn't
  // either (FileStorage.set reads before it writes); the start's storage read
  // failed on it too. Each is said once, whatever the epoch.
  expect(a.notices.map(n => `${n.level} ${n.message}`).sort()).toEqual([
    "error grayboard: couldn't start delivery: JSON Parse error: Unexpected identifier \"not\"",
    "warning grayboard: delivery degraded: Diagnostic persistence unavailable; approval is unchanged",
    "warning grayboard: delivery degraded: Diagnostic restore unavailable; approval is unchanged",
  ]);
});

// ---- sign-in (#581) ----

const STARTED = "grayboard: sign-in started: ask the user to open the link pi shows (/grayboard login shows it again), then call a grayboard tool again";
const SIGNED_IN = { level: "info", message: "grayboard: signed in" };
// The URLs the fake system browser was asked to open.
const opened = () => existsSync(join(agentDir, "opened")) ? readFileSync(join(agentDir, "opened"), "utf8").split("\n").filter(Boolean) : [];
// The sign-in URL said on `i`'s notice line (the user's, never the model's).
const linkSaid = (i: Instance) => until(() => i.notices.map(n => /^grayboard: sign in at (\S+)$/.exec(n.message)?.[1]).find(Boolean), 10_000, "the sign-in link on the notice line");
const LAST = (origin: string, outcome: string) => new RegExp(`\\nlast sign-in: ${origin} at \\d{4}-\\d\\d-\\d\\dT\\S+Z: ${outcome}(\\n|$)`);
// A signed-out call's result: the started note first, and the link nowhere in it.
function offered(result: CallToolResult) {
  expect(result.isError).toBe(true);
  expect(texts(result)[0]).toBe(STARTED);
  expect(texts(result).join("\n")).not.toContain(srv.issuer);
}

test("an unattributed subagent's signed-out call offers a sign-in: the link only on the notice line, no browser, and opening it signs the session in", async () => {
  await logoutElsewhere();
  const a = instance({ child: true }, undefined, undefined, true);
  await a.ext.start({ id: "offer-loose", reason: "startup" });
  offered(await a.call("whoami"));
  const url = await linkSaid(a);
  expect(url).toStartWith(`${srv.issuer}/`);
  // An offer's flow never opens a window: a model's call did it.
  expect(opened()).toEqual([]);
  expect(await browse(srv.issuer, url, "pi")).toContain("Signed in to grayboard");
  await until(() => a.notices.some(n => n.message === SIGNED_IN.message), 10_000, "signed in said");
  expect((await a.call("whoami")).isError).toBeUndefined();
  expect(await a.ext.status()).toMatch(LAST("offer", "signed in"));
}, 30_000);

test("a headless (print-mode) root's signed-out call makes no offer: it names the login and starts no flow", async () => {
  await logoutElsewhere();
  const a = instance();
  await a.ext.start({ id: "offer-print", reason: "startup" });
  const result = await a.call("whoami");
  expect(result.isError).toBe(true);
  expect(texts(result).join("\n")).toContain(LOGIN_ACTION);
  expect(texts(result).join("\n")).not.toContain("sign-in started");
  expect(signins().flow).toBeUndefined();
  expect(a.notices.some(n => n.message.startsWith("grayboard: sign in at "))).toBe(false);
});

test("an in-process subagent (omp's task) takes its root's mode for an offer; its parked runtime's quit leaves the flow running, and the root says the outcome", async () => {
  await logoutElsewhere();
  const r = instance({ child: false }, undefined, undefined, true);
  await r.ext.start({ id: "mode-root", reason: "startup" });
  // omp starts a task subagent without a mode, so its own reads print.
  const c = instance({ child: true, root: "mode-root" });
  await c.ext.start({ id: "mode-child", reason: "startup" });
  offered(await c.call("whoami"));
  // The link speaks through the current root's line.
  const url = await linkSaid(r);
  expect(c.notices.some(n => n.message.startsWith("grayboard: sign in at "))).toBe(false);
  // omp quits a subagent's runtime when it parks: the user's sign-in goes on.
  await c.ext.shutdown("quit");
  expect(signins().flow?.abort.signal.aborted).toBe(false);
  expect(await browse(srv.issuer, url, "pi")).toContain("Signed in to grayboard");
  await until(() => r.notices.some(n => n.message === SIGNED_IN.message), 10_000, "signed in said by the root");
  await until(async () => (await r.ext.status()).includes("  mode-root: unbound, "), 10_000, "the root restarted signed in");
  expect(await r.ext.status()).toMatch(LAST("offer", "signed in"));
}, 30_000);

test("/grayboard login joins an offer's pending flow: one flow, its link said again and opened in the browser, its outcome said once", async () => {
  await logoutElsewhere();
  const a = instance({ child: false }, undefined, undefined, true);
  await a.ext.start({ id: "join-root", reason: "startup" });
  offered(await a.call("whoami"));
  const url = await linkSaid(a);
  const flow = signins().flow;
  expect(opened()).toEqual([]);
  const login = a.ext.command("login");
  await until(() => opened().length === 1, 10_000, "the browser opened");
  expect(opened()).toEqual([url]);
  expect(signins().flow).toBe(flow);
  expect(a.notices.filter(n => n.message === `grayboard: sign in at ${url}`)).toHaveLength(2);
  expect(await browse(srv.issuer, url, "pi")).toContain("Signed in to grayboard");
  await login;
  expect(a.notices.filter(n => n.message === SIGNED_IN.message)).toHaveLength(1);
  // The joined flow is the offer's: status names its origin.
  expect(await a.ext.status()).toMatch(LAST("offer", "signed in"));
  await until(async () => (await a.ext.status()).includes("  join-root: unbound, "), 10_000, "restarted signed in");
}, 30_000);

test("/grayboard login joining an offer's flow that finds the store already signed in says so, and records no outcome (#592)", async () => {
  await logoutElsewhere();
  const a = instance({ child: false }, undefined, undefined, true);
  await a.ext.start({ id: "current-root", reason: "startup" });
  // A pending offer flow that will end "current" (Login found a live grant
  // without a flow); its start-to-lock window is too short to hit from here.
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const state = slots[SLOT]!.signins;
  const flow = { origin: "offer" as const, abort: new AbortController(), done, link: Promise.resolve(undefined), show: () => {}, browser: false };
  state.flow = flow;
  const login = a.ext.command("login");
  await until(() => flow.browser, 10_000, "the command joined the flow");
  Object.assign(flow, { outcome: "current" });
  state.flow = undefined;
  resolve();
  await login;
  expect(a.notices.filter(n => n.message === "grayboard: already signed in")).toHaveLength(1);
  expect(a.notices.some(n => n.message === SIGNED_IN.message)).toBe(false);
  expect(state.last).toBeUndefined();
}, 30_000);

test("a flow that ends while no root runtime is current (a session switch's gap) keeps its outcome, and the next root says it once and starts signed in", async () => {
  await logoutElsewhere();
  const a = instance({ child: false }, undefined, undefined, true);
  await a.ext.start({ id: "gap-a", reason: "startup" });
  offered(await a.call("whoami"));
  const url = await linkSaid(a);
  // The switch: the outgoing root finished, the next hasn't begun.
  await a.ext.shutdown("new");
  expect(await browse(srv.issuer, url, "pi")).toContain("Signed in to grayboard");
  const last = await until(() => signins().last, 10_000, "the flow's end recorded");
  expect(last).toMatchObject({ origin: "offer", outcome: "signed in" });
  expect(last.said).toBeUndefined();
  expect(a.notices.some(n => n.message === SIGNED_IN.message)).toBe(false);
  const b = instance({ child: false }, undefined, undefined, true);
  await b.ext.start({ id: "gap-b", reason: "new" });
  expect(b.notices.filter(n => n.message === SIGNED_IN.message)).toHaveLength(1);
  expect(signins().last?.said).toBe(true);
  await until(async () => (await b.ext.status()).includes("  gap-b: unbound, "), 10_000, "the next root running signed in");
}, 30_000);

test("a /grayboard login pending across a session switch leaves an outcome that ends in the gap to the next root, which says it once", async () => {
  await logoutElsewhere();
  const a = instance({ child: false }, undefined, undefined, true);
  await a.ext.start({ id: "gapcmd-a", reason: "startup" });
  const login = a.ext.command("login");
  const url = await linkSaid(a);
  await a.ext.shutdown("new");
  expect(await browse(srv.issuer, url, "pi")).toContain("Signed in to grayboard");
  await login;
  expect(signins().last).toMatchObject({ origin: "command", outcome: "signed in" });
  expect(signins().last?.said).toBeUndefined();
  const b = instance({ child: false }, undefined, undefined, true);
  await b.ext.start({ id: "gapcmd-b", reason: "new" });
  expect(b.notices.filter(n => n.message === SIGNED_IN.message)).toHaveLength(1);
  expect(await b.ext.status()).toMatch(LAST("command", "signed in"));
}, 30_000);

test("factReader reads each fact on its own: a throwing effort keeps the model, leaves effort out, and is said once per session (#547)", () => {
  const warned: string[] = [];
  const read = factReader(m => warned.push(m));
  const readers = { model: () => "anthropic/claude-opus-5-5", effort: (): string | null => { throw new Error("thinking level gone"); } };
  expect(read("s1", readers)).toEqual({ model: "anthropic/claude-opus-5-5" });
  expect(read("s1", readers)).toEqual({ model: "anthropic/claude-opus-5-5" });
  expect(warned).toEqual(["grayboard: couldn't read session s1's effort; the server keeps its last one: thinking level gone"]);
  expect(read("s2", { model: () => { throw new Error("no model"); }, effort: () => null })).toEqual({ effort: null });
  expect(warned).toHaveLength(2);
  expect(read("s1", { model: () => null, effort: () => "high" })).toEqual({ model: null, effort: "high" });
});

// pi's entry reads its marker from pi-subagents' runner env (#438 item 20):
// the names, a child with no parent session (unattributed), and a root.
test("pi's marker: PI_SUBAGENT_CHILD=1 is a child of PI_SUBAGENT_PARENT_SESSION; anything else is a root", () => {
  expect(piMarker({ PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_PARENT_SESSION: "parent-1" })).toEqual({ child: true, root: "parent-1" });
  expect(piMarker({ PI_SUBAGENT_CHILD: "1" })).toEqual({ child: true });
  expect(piMarker({ PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_PARENT_SESSION: "" })).toEqual({ child: true });
  expect(piMarker({ PI_SUBAGENT_PARENT_SESSION: "parent-1" })).toEqual({ child: false });
  expect(piMarker({ PI_SUBAGENT_CHILD: "0", PI_SUBAGENT_PARENT_SESSION: "parent-1" })).toEqual({ child: false });
  expect(piMarker({})).toEqual({ child: false });
});
