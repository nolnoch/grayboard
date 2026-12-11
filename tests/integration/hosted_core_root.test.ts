// hosted-core's shared hosted session (client.ts, HostedClient) and root
// delivery (root.ts, RootDelivery) in-process against a real server whose
// public URL is its listen address, signed in with a grant seeded for the
// built-in pi client (#444). Covers what every hosted harness now gets from
// one place: a credential drift's pauses left to the sign-out, the
// lock-or-wait handoff, a carried name taken and refused, detach and release,
// admit refused once the run loop's signal aborts, the notice slots' order and
// supersession, a child's call through HostedClient.call, and the shutdown
// releasing the lease while a start is still connecting.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { HostedClient, type Level } from "../../adapters/hosted-core/src/client.ts";
import { Controller } from "../../adapters/hosted-core/src/controller.ts";
import { Login } from "../../adapters/hosted-core/src/login.ts";
import { DeliveryHeldElsewhere, Refusal, type Item } from "../../adapters/hosted-core/src/model.ts";
import { failure, ToolProxy } from "../../adapters/hosted-core/src/proxy.ts";
import { RootDelivery, type RootOptions } from "../../adapters/hosted-core/src/root.ts";
import { deliveryPath, FileStorage, sessionPath } from "../../adapters/hosted-core/src/storage.ts";
import { actorLabel } from "../../adapters/hosted-core/src/wire.ts";
import { hostedServer, seedGrant, storeLogin as sharedStore, type HostedServer } from "../support/hosted_oauth.ts";
import { until } from "../support/until.ts";
import { holderOf, hostedRowCount } from "../support/hosted_rows.ts";
import { end, register } from "../../adapters/hosted-core/src/children.ts";
import { row as sqlRow, rows as sqlRows } from "../support/repo_sql.ts";
import { accessAudits } from "../support/audit.ts";
import { memorySessions } from "../support/sessions.ts";
import { MIN_CLIENT_RELEASE, RELEASE } from "../../src/shared/release.ts";
import { outdatedMessage } from "../../src/server/client_gate.ts";

const CLIENT = "grayboard-pi";
const EMAIL = "alice@example.com";
const HELD = new DeliveryHeldElsewhere("pi").message;
const SIGNED_OUT = "Signed out of grayboard in pi; run /grayboard login";

let srv: HostedServer, stateDir: string, user: number;
const rigs: Rig[] = [];

beforeEach(async () => {
  srv = await hostedServer();
  stateDir = realpathSync(mkdtempSync(join(tmpdir(), "gb-hosted-root-")));
  mkdirSync(stateDir, { recursive: true });
  user = (await seedGrant(srv, stateDir, CLIENT, EMAIL)).authed.user_id;
});
afterEach(async () => {
  await Promise.all(rigs.splice(0).map(r => r.root.shutdown("release")));
  await srv.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

const storeLogin = () => sharedStore(srv, stateDir, CLIENT, "pi", "run /grayboard login");

// One hosted session's client as pi builds it, logging what it would say.
function client(logs: { message: string; level: Level }[], launcher = false, version = RELEASE) {
  return new HostedClient({
    harness: "pi", clientId: CLIENT, version, login: storeLogin(), source: "grayboard", launcher,
    loginAction: "run /grayboard login", resumeHint: "run /grayboard resume", retryHint: "call the tool again",
    log: (message, level) => { logs.push({ message, level }); },
  });
}

type Rig = { id: string; client: HostedClient; root: RootDelivery; logs: { message: string; level: Level }[]; admitted: Item[] };
function rig(id: string, o: Partial<Pick<RootOptions, "carried" | "admit" | "configured" | "push">> & { version?: string } = {}): Rig {
  const logs: Rig["logs"] = [], admitted: Item[] = [];
  const c = client(logs, false, o.version);
  const root = new RootDelivery(c, {
    sessionID: id, stateDir, place: () => "hosted-core-root test", push: o.push ?? true,
    ...(o.carried ? { carried: o.carried } : {}),
    ...(o.configured ? { configured: o.configured } : {}),
    admit: o.admit ?? (async item => { admitted.push(item); }),
    onTools: () => {},
  });
  const r = { id, client: c, root, logs, admitted };
  rigs.push(r);
  return r;
}

const texts = (result: CallToolResult) => result.content.flatMap(block => block.type === "text" ? [block.text] : []);
const record = (r: Rig) => r.root.status().controller?.roots.find(x => x.sessionID === r.id);
const active = (r: Rig, name: string) => until(() => record(r)?.state === "active" && record(r)?.held?.[0] === `${EMAIL}/${name}`, 10_000, `${r.id} active as ${name}`);
async function live(id: string, name: string) {
  const r = rig(id);
  await r.root.start();
  const bound = await r.root.call("bind", { name, create: true });
  expect(bound.isError, texts(bound).join("\n")).toBeUndefined();
  await active(r, name);
  return r;
}

type Row = { name: string | null; lease_deadline: number | null };
// The row of the root holding the user's `name` (#1690 §2: found through the name, its ID being random).
const row = async (name: string): Promise<Row | null> => {
  const id = await holderOf(srv, `${EMAIL}/${name}`);
  return id === null ? null : rowOf(id);
};
// A hosted root's holds are alias_holds rows (#451); `name` is its primary (oldest) hold.
const rowOf = async (id: string): Promise<Row | null> => {
  const r = await sqlRow<{ lease_deadline: number | null }>(srv, "SELECT lease_deadline FROM hosted_sessions WHERE session_id = ?", id);
  // Oldest first, ties by address in byte order (SQLite's BINARY collation; sorted here so Postgres's text collation doesn't decide).
  const holds = await sqlRows<{ address: string; bound_at: number }>(srv, "SELECT address, bound_at FROM alias_holds WHERE id = ?", id);
  const hold = holds.sort((x, y) => Number(x.bound_at) - Number(y.bound_at) || (x.address < y.address ? -1 : x.address > y.address ? 1 : 0))[0];
  return r && { lease_deadline: r.lease_deadline, name: hold ? hold.address.slice(hold.address.lastIndexOf("/") + 1) : null };
};

// Another pi process on this state dir: a sign-in writes a new epoch and
// grant to the shared store; a sign-out revokes and logs the store out.
const loginElsewhere = (epoch: string) => seedGrant(srv, stateDir, CLIENT, EMAIL, undefined, epoch);

// #1735: a pi below the server's client release floor gets the 426 client_outdated at its first request. Terminal: the
// root stops with the server's own message (which names the remedy), and a tool call shows that message too.
test("a root whose client is below the server's release floor stops on client_outdated and shows the server's message", async () => {
  const message = outdatedMessage("0.0.1", MIN_CLIENT_RELEASE);
  const r = rig("root-outdated", { version: "0.0.1" });
  await r.root.start();
  await until(() => record(r)?.code === "client_outdated", 10_000, "root stopped on client_outdated");
  // Its enroll failed, so the root stays approved, not active: the record carries the server's message.
  expect([record(r)?.state, record(r)?.message]).toEqual(["approved", message]);
  const called = await r.root.call("whoami", {});
  expect([called.isError, texts(called).join("\n")]).toEqual([true, expect.stringContaining(message)]);
  expect(record(r)?.code).toBe("client_outdated");
});

test("a credential drift's pause is the sign-out's to say: one line, no pause notice in it or the next tool result; a sign-in elsewhere restarts the root once", async () => {
  const a = await live("drift-1", "drifter");
  const resume = spyOn(Controller.prototype, "resume");
  try {
    await storeLogin().logout();
    await until(() => record(a)?.state === "paused", 10_000, "paused by the drift");
    await until(() => a.logs.length > 0, 10_000, "the sign-out said");
    const result = await a.root.call("whoami", {});
    expect(result.isError).toBe(true);
    expect(texts(result).join("\n")).not.toContain("delivery paused");
    expect(a.logs).toEqual([{ level: "warning", message: SIGNED_OUT }]);

    const before = resume.mock.calls.length;
    await loginElsewhere("drift-relogin");
    // Running again, unbound: a new sign-in never inherits the old grant's name.
    await until(() => record(a)?.state === "unbound", 10_000, "restarted after the sign-in");
    // One epoch-guarded restart, whichever trigger saw the sign-in first.
    expect(resume.mock.calls.length - before).toBe(1);
  } finally { resume.mockRestore(); }
  expect(a.logs).toEqual([{ level: "warning", message: SIGNED_OUT }]);
}, 30_000);

test("a root whose delivery another holder has runs tools-only, refuses bind, and takes delivery when the holder lets go; the held notice nobody saw is dropped", async () => {
  const a = await live("wait-1", "holder");
  const b = rig("wait-1");
  await b.root.start();
  expect(b.root.status().held).toBe(HELD);
  const refused = await b.root.call("bind", { name: "intruder", create: true });
  expect(texts(refused)).toEqual([`error: ${HELD}; bind and unbind work from the process that holds delivery`]);

  await a.root.shutdown("detach");
  // waitDelivery retries every 5 s.
  await until(() => record(b)?.state === "active", 15_000, "the waiter's takeover");
  await active(b, "holder");
  expect(b.root.status().held).toBeUndefined();
  const result = await b.root.call("whoami", {});
  expect(texts(result).filter(t => t.startsWith("grayboard: "))).toEqual([]);
  expect(await row("holder")).toMatchObject({ name: "holder" });
}, 30_000);

test("a root in lock error whose resume finds delivery held elsewhere is held, not in error: the error's unseen notice is dropped for the held one", async () => {
  const path = deliveryPath(stateDir, srv.resource, CLIENT, "relock-1");
  mkdirSync(path, { recursive: true });
  const a = rig("relock-1");
  await a.root.start();
  expect(a.root.status().error).toStartWith("couldn't take delivery: ");
  expect(a.root.status().held).toBeUndefined();

  rmSync(path, { recursive: true });
  await live("relock-1", "holder");
  await a.root.resume();
  expect(a.root.status()).toEqual({ held: HELD });
  const result = await a.root.call("whoami", {});
  expect(texts(result).filter(t => t.startsWith("grayboard: "))).toEqual([`grayboard: ${HELD}`]);
}, 30_000);

test("a bind whose `before` retries a lock error and finds delivery held elsewhere is refused: the holder keeps its name", async () => {
  const path = deliveryPath(stateDir, srv.resource, CLIENT, "bindrace-1");
  mkdirSync(path, { recursive: true });
  const b = rig("bindrace-1");
  await b.root.start();
  expect(b.root.status().error).toStartWith("couldn't take delivery: ");
  rmSync(path, { recursive: true });
  await live("bindrace-1", "holder");
  // The plugin's before(): unpause retries the lock error.
  const result = await b.root.call("bind", { name: "intruder", create: true }, async () => { await b.root.resume(); return undefined; });
  expect(texts(result)).toEqual([`error: ${HELD}; bind and unbind work from the process that holds delivery`]);
  expect(await row("holder")).toMatchObject({ name: "holder" });
}, 30_000);

test("a held root shut down while its tools-only connect is in flight doesn't say it couldn't reach the server, and a sign-in racing a shutdown never reopens the closed connection", async () => {
  const a = await live("earlyquit-1", "holder");
  const b = rig("earlyquit-1");
  await b.root.start();
  expect(b.root.status().held).toBe(HELD);
  await b.root.shutdown("release");
  const changing = a.root.credentialChanged();
  await a.root.shutdown("release");
  await changing;
  expect([...a.logs, ...b.logs].filter(l => l.message.startsWith("couldn't reach the server"))).toEqual([]);
  expect(await row("holder")).toBeNull();
}, 30_000);

test("a carried name a start takes is said nowhere; one the server refuses is said once and in the next tool result only", async () => {
  const first = await live("carry-1", "carrier");
  const carried = await first.root.shutdown("release", { carry: true });
  expect(carried).toEqual([`${EMAIL}/carrier`]);
  const taker = rig("carry-2", { carried });
  await taker.root.start();
  await active(taker, "carrier");
  expect(taker.logs).toEqual([]);
  expect(texts(await taker.root.call("whoami", {})).filter(t => t.startsWith("grayboard: "))).toEqual([]);
  expect(await row("carrier")).toMatchObject({ name: "carrier" });

  await live("taken-1", "taken");
  const refused = rig("taken-2", { carried: [`${EMAIL}/taken`] });
  await refused.root.start();
  const said = /^this session couldn't take the name alice@example\.com\/taken it carried over \(.*alias_held.*\); it is unbound$/;
  expect(refused.logs).toEqual([{ level: "warning", message: expect.stringMatching(said) }]);
  const next = texts(await refused.root.call("whoami", {}));
  expect(next[0]).toMatch(new RegExp(`^grayboard: ${said.source.slice(1)}`));
  expect(texts(await refused.root.call("whoami", {})).filter(t => t.startsWith("grayboard: "))).toEqual([]);
});

// An explicit BUS_IDENTITY (#443): a session with nothing to take back binds it at its first start, creating it.
test("a configured name binds at a fresh root's first start, created and said nowhere; a remembered or carried name comes first", async () => {
  const fresh = rig("conf-1", { configured: "conf-new" });
  await fresh.root.start();
  await active(fresh, "conf-new");
  expect(fresh.logs).toEqual([]);
  expect(texts(await fresh.root.call("whoami", {})).filter(t => t.startsWith("grayboard: "))).toEqual([]);
  expect(await row("conf-new")).toMatchObject({ name: "conf-new" });

  // A resumed session takes back what it held, not the configured name.
  const before = await live("conf-2", "remembered");
  await before.root.shutdown("detach");
  const resumed = rig("conf-2", { configured: "conf-other" });
  await resumed.root.start();
  await active(resumed, "remembered");
  expect(await row("remembered")).toMatchObject({ name: "remembered" });

  // A /new's carried name, likewise.
  const carrier = await live("conf-3", "carried-name");
  const carried = await carrier.root.shutdown("release", { carry: true });
  const successor = rig("conf-4", { carried, configured: "conf-other" });
  await successor.root.start();
  await active(successor, "carried-name");
  expect(await sqlRow(srv, "SELECT 1 FROM alias_holds WHERE address = ?", `${EMAIL}/conf-other`)).toBeNull();
});

test("a resumed session whose remembered names can't be read skips the configured bind: the resume takes them back (#544 item 1)", async () => {
  const before = await live("conf-unread-1", "kept");
  await before.root.shutdown("detach");
  // One storage read fails: the start's own look at what it would take back.
  const remembered = spyOn(Controller.prototype as unknown as { remembered: () => Promise<string[] | undefined> }, "remembered").mockRejectedValueOnce(new Error("EIO: storage read failed"));
  try {
    const resumed = rig("conf-unread-1", { configured: "conf-unread-other" });
    await resumed.root.start();
    await active(resumed, "kept");
  } finally { remembered.mockRestore(); }
  expect(await row("kept")).toMatchObject({ name: "kept" });
  expect(await sqlRow(srv, "SELECT 1 FROM alias_holds WHERE address = ?", `${EMAIL}/conf-unread-other`)).toBeNull();
});

test("a configured bind that lands but whose prepare fails says the session is bound, not that it couldn't bind (#544 item 2)", async () => {
  const prepare = spyOn(Controller.prototype as unknown as { prepare: () => Promise<void> }, "prepare").mockRejectedValueOnce(new Error("whoami unreachable"));
  const r = rig("conf-prep-1", { configured: "conf-prep" });
  try { await r.root.start(); } finally { prepare.mockRestore(); }
  expect(await row("conf-prep")).toMatchObject({ name: "conf-prep" });
  expect(r.logs).toEqual([{ level: "warning", message: expect.stringMatching(/^this session is bound as conf-prep, but delivery couldn't start \(Root enrolled; .+\)$/) }]);
  expect(r.logs[0]!.message).not.toContain("couldn't bind");
  // Bound for good: a later start takes it back instead of binding it again.
  await r.root.resume();
  await active(r, "conf-prep");
  expect(r.logs).toHaveLength(1);
});

test("a configured name another session holds is said once and in the next tool result; a later start doesn't try it again", async () => {
  await live("conf-held-1", "conf-held");
  const r = rig("conf-held-2", { configured: "conf-held" });
  await r.root.start();
  const said = /^BUS_IDENTITY asked for "conf-held", but this session couldn't bind it \(.*alias_held.*\); it is unbound$/;
  expect(r.logs).toEqual([{ level: "warning", message: expect.stringMatching(said) }]);
  expect(texts(await r.root.call("whoami", {}))[0]).toMatch(new RegExp(`^grayboard: ${said.source.slice(1)}`));
  await r.root.resume();
  expect(r.logs).toHaveLength(1);
  // The refused bind minted nothing: the first session still holds the name, and is the user's only session.
  expect(await row("conf-held")).toMatchObject({ name: "conf-held" });
  expect(await sqlRow(srv, "SELECT count(*) AS n FROM hosted_sessions WHERE user_id = ?", user)).toEqual({ n: 1 });
});

test("a tools-only root (push off) binds its configured name through its own connection; one another session holds is said once", async () => {
  const r = rig("conf-tools", { configured: "conf-tools", push: false });
  await r.root.start();
  await until(async () => (await row("conf-tools"))?.name === "conf-tools", 10_000, "tools-only bound");
  expect(r.logs).toEqual([]);

  await live("conf-tools-held-1", "conf-tools-held");
  const held = rig("conf-tools-held-2", { configured: "conf-tools-held", push: false });
  await held.root.start();
  const said = /^BUS_IDENTITY asked for "conf-tools-held", but this session couldn't bind it \(.*\); it started unbound$/;
  await until(() => held.logs.length > 0, 10_000, "tools-only refusal said");
  expect(held.logs).toEqual([{ level: "warning", message: expect.stringMatching(said) }]);
  expect(texts(await held.root.call("whoami", {}))[0]).toMatch(/^grayboard: BUS_IDENTITY asked for "conf-tools-held"/);
});

test("a tools-only configured bind the server couldn't be reached for is said once and tried again before the agent's next call, ahead of its own bind (#543 audit 4)", async () => {
  const r = rig("conf-tools-retry", { configured: "conf-retry", push: false });
  // The first bind fails as an unreachable server's does: client.call turns the throw into a failure result.
  const real = r.client.call.bind(r.client);
  let down = true;
  r.client.call = async (proxy, tool, args, sessionID) => tool === "bind" && down ? failure("couldn't reach the grayboard server") : real(proxy, tool, args, sessionID);
  await r.root.start();
  await until(() => r.logs.length > 0, 10_000, "the unreachable try said");
  expect(r.logs).toEqual([{ level: "warning", message: `BUS_IDENTITY asked for "conf-retry", but this session couldn't bind it (couldn't reach the grayboard server); it is unbound until a later try binds it` }]);
  expect((await row("conf-retry"))?.name ?? null).toBeNull();

  down = false;
  await r.root.call("bind", { name: "conf-own", create: true });
  const held = await sqlRows<{ address: string }>(srv, "SELECT address FROM alias_holds WHERE id = ? ORDER BY bound_at", await holderOf(srv, `${EMAIL}/conf-own`));
  expect(held.map(h => h.address)).toEqual([`${EMAIL}/conf-retry`, `${EMAIL}/conf-own`]);
  expect(r.logs).toHaveLength(1);
});

test("detach keeps the lease and name for the next runtime; release ends the session", async () => {
  const a = await live("detach-1", "keeper");
  await a.root.shutdown("detach");
  expect(await row("keeper")).toMatchObject({ name: "keeper" });
  expect((await row("keeper"))!.lease_deadline).not.toBeNull();
  const b = rig("detach-1");
  await b.root.start();
  await active(b, "keeper");
  await b.root.shutdown("release");
  expect(await row("keeper")).toBeNull();
  expect([...a.logs, ...b.logs]).toEqual([]);
});

// #1294 audit M-1: pi, omp and the Claude Code plugin shut down through RootDelivery, which shuts the session down
// (queued behind a start in flight) and only then closes the Controller. A start whose wire still connects to a
// server that never answers ends at the shutdown, not at the wire's 10 s timeout, and the release still runs.
test("a release while a start's prepare is still connecting ends it at once and still ends the session", async () => {
  await (await live("hung-1", "hung")).root.shutdown("detach");
  const real = globalThis.fetch;
  let armed = true;
  const { promise: holding, resolve: hit } = Promise.withResolvers<void>();
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (armed && signal && new Headers(init?.headers).get("X-Grayboard-Client") === "subscriber") {
      armed = false; hit();
      return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return real(input, init);
  }) as typeof fetch);
  try {
    const b = rig("hung-1");
    const started = b.root.start();
    await holding;
    const began = performance.now();
    await b.root.shutdown("release");
    expect(performance.now() - began).toBeLessThan(5000);
    expect(await row("hung")).toBeNull();
    await started;
  } finally { fetchSpy.mockRestore(); }
}, 30_000);

// The Controller's wires (subscriber, temporary, child registration) declare a launcher client's flag too, not only
// its proxy wire (#520): the port root.ts builds carries it.
test.each([true, false])("a launcher client (%p) gives the Controller's port its launcher flag", launcher => {
  const root = new RootDelivery(client([], launcher), { sessionID: `port-${launcher}`, stateDir, place: () => "hosted-core-root test", push: true, admit: async () => {}, onTools: () => {} });
  const port = (Reflect.get(root, "port") as () => { launcher?: true }).call(root);
  expect(port.launcher).toBe(launcher ? true : undefined);
});

test("admit gets the run loop's signal; once it aborts, the host's admit is never called", async () => {
  const signals: AbortSignal[] = [];
  let port: unknown;
  const restore = Controller.prototype.restore;
  const spy = spyOn(Controller.prototype, "restore").mockImplementation(async function (this: Controller) {
    // The port root.ts built (private on the Controller): its admit wrapper is under test.
    port = Reflect.get(this, "port");
    return restore.call(this);
  });
  const a = rig("admit-1", { admit: async (_item, _stableID, _identity, signal) => { signals.push(signal); } });
  try { await a.root.start(); } finally { spy.mockRestore(); }
  const bound = await a.root.call("bind", { name: "admitter", create: true });
  expect(bound.isError).toBeUndefined();
  await active(a, "admitter");
  const sender = await live("admit-sender", "sender");
  expect((await sender.root.call("dm_send", { to: "admitter", body: "admit me" })).isError).toBeUndefined();
  await until(() => signals.length === 1, 10_000, "the admit");
  expect(signals[0]!.aborted).toBe(false);
  await a.root.shutdown("release");
  expect(signals[0]!.aborted).toBe(true);

  if (!(port && typeof port === "object" && "admit" in port && typeof port.admit === "function")) throw new Error("the Controller's port has no admit");
  const item: Item = { id: "direct:1", actionable: true, event: {}, ownership: 1, bind_gen: 1, address: `${EMAIL}/admitter` };
  const refused: unknown = await port.admit(undefined, item, "stable", undefined, AbortSignal.abort()).then(() => undefined, (error: unknown) => error);
  expect(refused).toBeInstanceOf(Refusal);
  expect(refused).toMatchObject({ code: "paused", message: "the pi session closed" });
  expect(signals).toHaveLength(1);
});

test("notices are keyed slots shown with the next tool result: held, then the host's first, then its last, then the call's own; a later text replaces a slot's, and they show once", async () => {
  await live("slots-1", "slotted");
  const b = rig("slots-1");
  await b.root.start();
  b.root.noticeOnce("first, superseded", "first");
  b.root.noticeOnce("first", "first");
  b.root.noticeOnce("last", "last");
  const result = await b.root.call("whoami", {}, async () => "before the call");
  expect(texts(result).slice(0, 4)).toEqual([`grayboard: ${HELD}`, "grayboard: first", "grayboard: last", "grayboard: before the call"]);
  expect(texts(await b.root.call("whoami", {})).filter(t => t.startsWith("grayboard: "))).toEqual([]);
});

test("a child's calls go through HostedClient.call: a refused register and a JSON-RPC error come back as error results with the retry hint and their message", async () => {
  const logs: { message: string; level: Level }[] = [];
  const c = client(logs);
  const proxy = c.proxy("poll", { sessions: memorySessions(), hooks: { beforeCall: async () => { throw new Error("registration refused"); }, afterCall: async () => {} }, onTools: () => {} });
  try {
    await c.connect(proxy);
    expect(await c.call(proxy, "whoami", {}, "child-1")).toEqual({ isError: true, content: [{ type: "text", text: "error: Operation failed; call the tool again (registration refused)" }] });
    const plain = c.proxy("poll", { sessions: memorySessions(), onTools: () => {} });
    try {
      await c.connect(plain);
      const unknown = await c.call(plain, "no_such_tool", {}, "child-1");
      expect(unknown.isError).toBe(true);
      expect(texts(unknown)).toEqual([expect.stringMatching(/^error: Operation failed; call the tool again \(.*no_such_tool.*\)$/)]);
    } finally { await c.close(plain); }
  } finally { await c.close(proxy); }
  expect(logs).toEqual([]);
});

test("a thrown call's own message in its error result has its control and bidi characters replaced and is capped", async () => {
  const c = client([]);
  const result = await c.call({ call: async () => { throw new Error(`\x1b[31mrefused\u202e\x07${"x".repeat(4096)}`); } }, "whoami", {}, "child-1");
  expect(result.isError).toBe(true);
  const [text] = texts(result);
  expect(text).toStartWith("error: Operation failed; call the tool again ( [31mrefused  xxx");
  expect(text).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
  expect(text).toEndWith("x…)");
  expect(text!.length).toBeLessThan(400);
});

test("a sign-in store the root can't read for its epoch is said once, however many starts read it", async () => {
  const read = spyOn(Login.prototype, "read").mockRejectedValue(new Error("store unreadable"));
  try {
    const a = rig("epoch-1");
    await a.root.start();
    await a.root.resume();
    expect(a.logs.filter(l => l.message.startsWith("couldn't read the sign-in store"))).toEqual([{ level: "warning", message: "couldn't read the sign-in store: store unreadable" }]);
  } finally { read.mockRestore(); }
});

test("a shutdown while a start's push connection is still connecting releases the lease first, then closes the connection that start built", async () => {
  await (await live("first-1", "first")).root.shutdown("detach");
  expect((await row("first"))!.lease_deadline).not.toBeNull();

  const real = globalThis.fetch;
  let armed = true;
  const { promise: hold, resolve: open } = Promise.withResolvers<void>();
  const { promise: holding, resolve: hit } = Promise.withResolvers<void>();
  // The first native (non-subscriber) request after the start: the push
  // proxy's connect, inside own().
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (armed && new Headers(init?.headers).get("X-Grayboard-Client") !== "subscriber") { armed = false; hit(); await hold; }
    return real(input, init);
  }) as typeof fetch);
  const closed: ToolProxy[] = [];
  const close = ToolProxy.prototype.close;
  const closeSpy = spyOn(ToolProxy.prototype, "close").mockImplementation(async function (this: ToolProxy) {
    closed.push(this);
    return close.call(this);
  });
  const made: ToolProxy[] = [];
  const proxy = HostedClient.prototype.proxy;
  const proxySpy = spyOn(HostedClient.prototype, "proxy").mockImplementation(function (this: HostedClient, mode, o) {
    const p = proxy.call(this, mode, o);
    if (mode === "push") made.push(p);
    return p;
  });
  let down: Promise<string[] | undefined> | undefined;
  try {
    const b = rig("first-1");
    const started = b.root.start();
    await holding;
    down = b.root.shutdown("release");
    await until(async () => (await row("first")) === null, 10_000, "the session ended while the connect is held");
    expect(made).toHaveLength(1);
    expect(closed).not.toContain(made[0]);
    open();
    await started;
    await down;
    expect(closed).toContain(made[0]);
    expect(b.logs).toEqual([]);
  } finally {
    open();
    await down;
    fetchSpy.mockRestore();
    closeSpy.mockRestore();
    proxySpy.mockRestore();
  }
});

test("#542: unbinding the last name answers name null and says unbound; the Controller forgets the hold, so a resume stays unbound", async () => {
  const a = await live("unbind-last", "x");
  const id = (await holderOf(srv, `${EMAIL}/x`))!;
  const result = await a.root.call("unbind", { name: "x" });
  expect(result.isError, texts(result).join("\n")).toBeUndefined();
  expect(result.structuredContent).toMatchObject({ name: null });
  expect(texts(result).join("\n")).toContain("This session is now unbound.");
  expect(texts(result).join("\n")).not.toContain("send as");
  await until(() => record(a)?.state === "unbound" && !record(a)?.held?.length, 10_000, "the hold forgotten");
  const before = record(a)!.time;
  await a.root.resume();
  await until(() => record(a)!.time > before && record(a)?.state === "unbound", 10_000, "resumed unbound");
  expect(record(a)?.held ?? []).toEqual([]);
  expect(await rowOf(id)).toMatchObject({ name: null });
}, 30_000);

// #1349: the server's session_register refusal reaches the root's diagnostic under its own code, not
// invalid_response. A child source with a control character passes the input schema and is refused invalid_registration.
test("a child source the server can't accept is refused registration, and the root's diagnostic names invalid_registration (#1349)", async () => {
  const a = await live("register-root", "be");
  const result = await a.root.call("whoami", {}, undefined, { child: "bad\u0001child" });
  expect(result.isError).toBe(true);
  expect(texts(result).join("\n")).toContain("invalid_registration");
  const code = () => { const r = record(a); return r?.operation === "child_register" ? r.code : r?.failure?.operation === "child_register" ? r.failure.code : undefined; };
  await until(() => code() !== undefined, 10_000, "the root's child_register diagnostic");
  expect(code()).toBe("invalid_registration");
}, 30_000);

// #1099, under minted sessions (#1690 §2): a wire that only ends a session connects naming none, and its calls name
// the session by its handle. With no handle there is nothing to end and nothing is sent; a handle the server never
// minted is refused session_unknown with no row and one rate-limited hosted.handle_refused audit (§7); an ended one ends nothing again. A live root and its
// registered child end.
const audits = async () => (await sqlRows<{ action: string }>(srv, "SELECT action FROM access_log ORDER BY id")).map(r => r.action);
const BOGUS = "gbs_" + "A".repeat(43);
test("ending-only wires admit nothing for no handle, an unknown one or an ended one, and still end a live root and child; a registration still admits (#1099)", async () => {
  const logs: { message: string; level: Level }[] = [];
  const c = client(logs);
  const start = await audits();
  await c.endSession(undefined, "never-seen", c.actor("never-seen"));
  await expect(end(c.temporary(undefined), BOGUS, "id:" + "0".repeat(13))).rejects.toMatchObject({ code: "session_unknown" });
  expect(await hostedRowCount(srv)).toBe(0);
  expect(await audits()).toEqual([...start, "hosted.handle_refused"]);

  const root = await c.temporary(c.actor("reg-root"))(undefined, wire => wire.call("bind", { name: "reg-root", create: true })) as { session: string };
  const child = await register(c.temporary(c.actor("reg-root")), root.session, { via: [], child: "reg-child" });
  expect(await hostedRowCount(srv)).toBe(2);
  expect((await audits()).slice(start.length)).toContain("id.registered");
  await end(c.temporary(c.actor("reg-root")), root.session, child.id);
  expect(await hostedRowCount(srv)).toBe(1);
  await c.endSession(root.session, "reg-root", c.actor("reg-root"));
  expect(await hostedRowCount(srv)).toBe(0);
  const ended = await audits();
  await c.endSession(root.session, "reg-root", c.actor("reg-root"));
  await expect(end(c.temporary(c.actor("reg-root")), root.session, child.id)).rejects.toMatchObject({ code: "session_ended" });
  expect(await hostedRowCount(srv)).toBe(0);
  expect(await audits()).toEqual(ended);
  // The second end of the ended root is said, as every failed end is.
  expect(logs.map(l => l.level)).toEqual(["warning"]);
}, 30_000);

test("the Controller's release and child end under a session the server already ended admit nothing (#1099)", async () => {
  const a = await live("release-1", "releaser");
  const controller = Reflect.get(a.root, "controller") as Controller;
  // A child the root's call registered, which the server then ends (as its own session_end would).
  expect((await a.root.call("whoami", {}, undefined, { child: "release-child" })).isError).toBeUndefined();
  expect(await hostedRowCount(srv)).toBe(2);
  const child = (await controller.handles.child("release-child"))!;
  await a.client.endSession(child.handle, "release-child", controller.actor("release-child"));
  expect(await hostedRowCount(srv)).toBe(1);
  const before = await audits();
  await controller.ended("release-child");
  expect(await hostedRowCount(srv)).toBe(1);
  expect(await audits()).toEqual(before);
  // The first pause stops the run loop, releases the root's lease on its own wire, ends it and drops its handle.
  // A second release (a stale lease on a root whose handle is gone) has no handle to name, so it sends nothing:
  // no delivery_release, no session_end, no audit.
  const failed: string[] = [];
  const failure = (Reflect.get(controller, "failure") as (...a: unknown[]) => void).bind(controller);
  Reflect.set(controller, "failure", (...a: unknown[]) => { failed.push(String(a[0])); failure(...a); });
  const root = (Reflect.get(controller, "roots") as Map<string, { lease?: { capability: string } }>).get("release-1")!;
  expect(root.lease).toBeDefined();
  await controller.pause();
  expect(failed).toEqual([]);
  expect(await hostedRowCount(srv)).toBe(0);
  expect(await controller.handles.get("release-1")).toBeUndefined();
  const released = await audits();
  root.lease = { capability: "a".repeat(43) } as never;
  await controller.pause();
  expect(failed).toEqual([]);
  expect(await hostedRowCount(srv)).toBe(0);
  expect(await audits()).toEqual(released);
}, 30_000);

// #1691 §10, §12 test 17: an upgraded adapter holds a #1690 handle (minted actor-less, stored as `handle:`) for its
// session. Its first start retires that root with a session_end naming no actor, then binds under the session's actor:
// the name is free at once, so the bind meets no alias_held, and the old key is gone.
test("an upgraded adapter switches its #1690 root over to its actor without alias_held", async () => {
  const id = "switch-1", name = "switcher";
  const c = client([]);
  const old = await c.temporary(undefined)(undefined, wire => wire.call("bind", { name, create: true })) as { session: string; id: string };
  expect(await holderOf(srv, `${EMAIL}/${name}`)).toBe(old.id);
  const storage = new FileStorage(sessionPath(stateDir, c.login.resource, c.login.stateKey, id));
  await storage.set(`handle:${id}`, old.session);

  const r = await live(id, name);
  const holder = (await holderOf(srv, `${EMAIL}/${name}`))!;
  expect(holder).not.toBe(old.id);
  expect(await sqlRow(srv, "SELECT a.label FROM hosted_handles h JOIN oauth_actors a ON a.id = h.actor_id WHERE h.session_id = ? AND h.root_session_id IS NULL", holder))
    .toEqual({ label: actorLabel(CLIENT, id) });
  // The old root ended: only the new one is left, and the legacy key with it.
  expect(await hostedRowCount(srv)).toBe(1);
  expect(await storage.get(`handle:${id}`)).toBeUndefined();
  expect(r.logs.filter(l => l.message.includes("alias_held"))).toEqual([]);
}, 30_000);

// #1691 §4: a bind that finds the actor's root already live answers without a handle, so a process can hold a bound
// root and no handle (a lost first answer, its state gone, another process of the same harness session). Its subagent
// still registers, under the actor's root, and posts as its own child session, never as the root.
test("a tools-only root whose handle was lost registers its subagent under its actor's root, which posts as itself", async () => {
  const id = "lost-handle", name = "losthandle";
  const r = rig(id, { push: false });
  await r.root.start();
  expect((await r.root.call("bind", { name, create: true })).isError).toBeUndefined();
  const rootId = (await holderOf(srv, `${EMAIL}/${name}`))!;
  const storage = new FileStorage(sessionPath(stateDir, r.client.login.resource, r.client.login.stateKey, id));
  await storage.set(`root:${id}`, undefined);
  // The root's names again: the same root, answered without a handle.
  const again = await r.root.call("bind", { name, create: true });
  expect(again.isError, texts(again).join("\n")).toBeUndefined();
  expect(await storage.get(`root:${id}`)).toBeUndefined();

  expect((await r.root.call("board_create", { name: "lost", purpose: "lost handle" })).isError).toBeUndefined();
  const posted = await r.root.call("board_post", { board: "lost", body: "from the subagent" }, undefined, { child: "sub-1" });
  expect(posted.isError, texts(posted).join("\n")).toBeUndefined();
  const child = await storage.get("child:sub-1") as { id: string; root: string };
  expect(child.root).toBe("actor");
  expect(await sqlRow(srv, "SELECT root_session_id FROM hosted_sessions WHERE session_id = ?", child.id)).toEqual({ root_session_id: rootId });
  const write = (await accessAudits(srv, "hosted.write")).find(a => a.detail.tool === "board_post")!;
  expect(write.detail).toMatchObject({ session: child.id, root: rootId, actor_label: actorLabel(CLIENT, id) });
}, 30_000);
