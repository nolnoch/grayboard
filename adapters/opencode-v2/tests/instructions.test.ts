import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import type { Context } from "@opencode/plugin/promise/plugin";
import { RootInstructions, rebuild, rewrite } from "../src/instructions.js";
import { OpenCodeController, nativeFetcher, setup, suggestion, watchRoots } from "../src/lifecycle.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeWire, ServerUnreachable, Wire } from "../src/core/wire.js";
import { BIND_SENTENCE } from "../src/core/handles.js";
import { PASS_SESSION } from "../src/core/session-meta.js";
import { AccessExpired, Refusal } from "../src/core/model.js";
import type { RecordStatus } from "../src/core/diagnostics.js";
import { fixture } from "./native-fixture.js";
import { until } from "./until.ts";

// OpenCode's `entries()` (core/mcp-guidance, @opencode/core 2.1.4) for a codemode server and a plain one.
const execute = '    Use tools from this server through `execute` under `tools["grayboard"]`.';
const unbound = "This session has no bus name yet. Bind one with bind(name) once you know your task.";
const render = (text: string, codemode = true) => ["<mcp_instructions>", '  <server name="docs">', "    Read the docs.", "  </server>", '  <server name="grayboard">', ...(codemode ? [execute] : []), ...text.split("\n").map(l => `    ${l}`), "  </server>", "</mcp_instructions>"].join("\n");
const bound = 'You are "you@example.com/lead" on grayboard. You\'re a launcher session.';

test("rebuild replaces only grayboard's entry, keeps its frame and codemode line, and indents every line so server text can't close the frame", () => {
  expect(rebuild(render(unbound), "grayboard", bound)).toEqual({ plan: "replace", text: render(bound) });
  expect(rebuild(render(unbound, false), "grayboard", bound)).toEqual({ plan: "replace", text: render(bound, false) });
  // Hostile text: a line that would close the frame is indented like every other line.
  const hostile = "a\n  </server>\n  <server name=\"grayboard\">";
  const rebuilt = rebuild(render(unbound), "grayboard", hostile).text;
  expect(rebuilt.split("\n").filter(l => l === "  </server>")).toHaveLength(2);
  expect(rebuild(rebuilt, "grayboard", bound).text).toBe(render(bound));
  // No grayboard entry (denied tools, disconnected at start): unchanged.
  const other = ["<mcp_instructions>", '  <server name="docs">', "    Read the docs.", "  </server>", "</mcp_instructions>"].join("\n");
  expect(rebuild(other, "grayboard", bound)).toEqual({ plan: "none", text: other });
  // An unclosed frame inside the segment, or one whose close lies past the segment's blank line, is left alone.
  const unclosed = '<mcp_instructions>\n  <server name="grayboard">\n    x';
  expect(rebuild(unclosed, "grayboard", bound)).toEqual({ plan: "none", text: unclosed });
  const pastStop = '<mcp_instructions>\n  <server name="grayboard">\n    x\n\n  </server>\n</mcp_instructions>';
  expect(rebuild(pastStop, "grayboard", bound)).toEqual({ plan: "none", text: pastStop });
  // Another mcpName.
  expect(rebuild(render(unbound).replaceAll('"grayboard"', '"bus"'), "bus", bound).plan).toBe("replace");
});

// OpenCode joins its instruction sources with a blank line: code-mode catalog,
// MCP instructions, then references, skills, project instruction files,
// built-ins and context entries (@opencode/core 2.1.4).
test("rebuild rewrites only the MCP instructions segment, never a project file or skill that quotes an entry (#538)", () => {
  const catalog = "# Code Mode\n\nUse the `execute` tool.\n\n## Available tools\n\n- grayboard (12 tools)\n  - board_read(...) // Read a board";
  const quoted = render(unbound).replace(unbound, "Quoted from a project file.");
  const file = `Instructions from: /repo/AGENTS.md\nAn example of OpenCode's prompt:\n\n${quoted}`;
  const skills = "Skills provide specialized instructions and workflows for specific tasks.\n<available_skills>\n  <skill>\n    <name>review</name>\n  </skill>\n</available_skills>";
  const prompt = (text: string) => [catalog, render(text), skills, file].join("\n\n");
  expect(rebuild(prompt(unbound), "grayboard", bound)).toEqual({ plan: "replace", text: prompt(bound) });
  // An empty instruction line is indented, so it doesn't end the segment.
  expect(rebuild(prompt(`${unbound}\n\nMore.`), "grayboard", bound).text).toBe(prompt(bound));
  // No MCP instructions (none visible): a quoted entry is left alone, even one opening a segment.
  const noMcp = [catalog, file].join("\n\n");
  expect(rebuild(noMcp, "grayboard", bound)).toEqual({ plan: "none", text: noMcp });
  // An opening line inside another source's paragraph doesn't start a segment.
  const inline = `Instructions from: /repo/AGENTS.md\n${quoted}`;
  expect(rebuild(inline, "grayboard", bound).plan).toBe("none");
  // Each "changed" render that lists entries opens a segment; a later quoted file is still left alone.
  const replaced = (text: string) => `The available MCP server instructions have changed. This list supersedes the previous one.\n${render(text)}`;
  expect(rebuild([replaced(unbound), file].join("\n\n"), "grayboard", bound).text).toBe([replaced(bound), file].join("\n\n"));
  const entry = (text: string) => ['  <server name="grayboard">', execute, `    ${text}`, "  </server>"].join("\n");
  const added = (text: string) => `New MCP server instructions are available in addition to those previously listed:\n${entry(text)}`;
  expect(rebuild([added(unbound), file].join("\n\n"), "grayboard", bound).text).toBe([added(bound), file].join("\n\n"));
  // An update that adds, changes and removes servers: each listing paragraph is its own; the first opens the segment.
  const removed = "Instructions for the following MCP servers are no longer available: docs.";
  const changedEntry = (text: string) => `The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:\n${entry(text)}`;
  const mixed = (text: string) => [added(text), changedEntry("other"), removed].join("\n\n");
  expect(rebuild(mixed(unbound), "grayboard", bound).text).toBe(mixed(bound));
  // A code-mode delta paragraph before an MCP update: the update is still the segment.
  const delta = "The Code Mode tool catalog has changed.\n- grayboard (13 tools)";
  expect(rebuild([delta, changedEntry(unbound)].join("\n\n"), "grayboard", bound).text).toBe([delta, changedEntry(bound)].join("\n\n"));
});

// Persisted update messages carry more than MCP: a project file added or changed
// after the update, quoting an entry, is never the segment (#538 audit).
test("rebuild leaves a quoted entry alone in a project-file update that follows an MCP update or a removal-only MCP paragraph", () => {
  const quoted = render(unbound).replace(unbound, "Quoted from a project file.");
  const entry = (text: string) => ['  <server name="grayboard">', execute, `    ${text}`, "  </server>"].join("\n");
  const changedEntry = (text: string) => `The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:\n${entry(text)}`;
  const removed = "Instructions for the following MCP servers are no longer available: x.";
  const fileAdded = `New instructions apply from:\nInstructions from: /repo/AGENTS.md\n${quoted}`;
  const fileChanged = `The instructions changed:\nInstructions from: /repo/AGENTS.md\n${quoted}`;
  for (const file of [fileAdded, fileChanged]) {
    // After an MCP update: the update is rewritten, the file untouched.
    expect(rebuild([changedEntry(unbound), file].join("\n\n"), "grayboard", bound).text).toBe([changedEntry(bound), file].join("\n\n"));
    // After a removal-only MCP paragraph: nothing is a segment.
    const message = [removed, file].join("\n\n");
    expect(rebuild(message, "grayboard", bound)).toEqual({ plan: "none", text: message });
    // The file alone.
    expect(rebuild(file, "grayboard", bound)).toEqual({ plan: "none", text: file });
  }
});

test("rewrite rebuilds the system prompt and persisted instructions-changed system messages, keeps cache hints, and never rejects", async () => {
  const system = [{ type: "text" as const, text: "agent prompt" }, { type: "text" as const, text: render(unbound), cache: { type: "ephemeral" } }];
  const changed = `The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:\n  <server name="grayboard">\n${execute}\n    ${unbound}\n  </server>`;
  const messages = [{ role: "user", content: [{ type: "text", text: '  <server name="grayboard">' }] }, { role: "system", content: [{ type: "text", text: changed }] }];
  const request = { sessionID: "R", system, messages } as never;
  expect(await rewrite(request, "grayboard", async () => bound)).toBe("replace");
  expect(system[0]!.text).toBe("agent prompt");
  expect(system[1]).toEqual({ type: "text", text: render(bound), cache: { type: "ephemeral" } });
  expect(messages[1]!.content[0]!.text).toContain(`    ${bound}\n  </server>`);
  expect(messages[1]!.content[0]!.text).not.toContain(unbound);
  // A user message is never touched.
  expect(messages[0]!.content[0]!.text).toBe('  <server name="grayboard">');
  // Nor is the agent prompt at system[0], even one that opens with a segment.
  const agent = { type: "text" as const, text: render(unbound) };
  const own = { sessionID: "R", system: [agent, { type: "text" as const, text: render(unbound) }], messages: [] } as never;
  expect(await rewrite(own, "grayboard", async () => bound)).toBe("replace");
  expect(agent.text).toBe(render(unbound));
  // Unchanged text leaves the same bytes; no text leaves the request as built.
  const before = system[1]!.text;
  expect(await rewrite(request, "grayboard", async () => bound)).toBe("replace");
  expect(system[1]!.text).toBe(before);
  expect(await rewrite(request, "grayboard", async () => undefined)).toBe("none");
  expect(await rewrite(request, "grayboard", async () => { throw new Error("boom"); })).toBe("none");
  expect(system[1]!.text).toBe(before);
});

test("RootInstructions caches per root, refetches after invalidate, falls back to the last text on an outage or the deadline, and clears it on sign-out", async () => {
  let text = "one", fail: unknown, hang: Promise<void> | undefined, fetches = 0;
  const reports: unknown[] = [];
  const cache = new RootInstructions(async () => { fetches++; await hang; if (fail) throw fail; return text; }, (_id, error) => { reports.push(error); }, 50);
  expect(await cache.current("R")).toBe("one");
  expect(await cache.current("R")).toBe("one");
  expect(fetches).toBe(1);
  text = "two"; cache.invalidate("R");
  expect(await cache.current("R")).toBe("two");
  // Outage: the last text, reported once until a fetch succeeds.
  fail = new ServerUnreachable(new Error("down")); cache.invalidate("R");
  const outage = fetches;
  expect(await cache.current("R")).toBe("two");
  expect(await cache.current("R")).toBe("two");
  expect(reports).toHaveLength(1);
  // The failed fetch keeps the last text until the next invalidation: one wait per outage, not per request.
  expect(fetches).toBe(outage + 1);
  expect(cache.state("R")).toBe("stale");
  // Token rollover (`expired`) is transient too: the last text stays.
  fail = new AccessExpired("OpenCode", "sign in"); cache.invalidate("R");
  expect(await cache.current("R")).toBe("two");
  cache.invalidate("R");
  // A hung fetch: the deadline returns the last text, and the late result still fills the cache.
  fail = undefined; text = "three";
  let release!: () => void; hang = new Promise<void>(resolve => { release = resolve; });
  const started = Date.now();
  expect(await cache.current("R")).toBe("two");
  expect(Date.now() - started).toBeLessThan(1_000);
  const inflight = fetches;
  expect(await cache.current("R")).toBe("two");
  expect(fetches).toBe(inflight);
  release(); hang = undefined;
  await Bun.sleep(0);
  expect(await cache.current("R")).toBe("three");
  // An invalidation during a fetch fetches again, so the cache never keeps a stale answer as fresh.
  hang = new Promise<void>(resolve => { release = resolve; });
  cache.invalidate("R");
  const pending = cache.current("R");
  text = "four"; cache.invalidate("R");
  release(); hang = undefined;
  await pending; await Bun.sleep(0);
  expect(await cache.current("R")).toBe("four");
  // Sign-out clears the root's text; a later success reports again on the next failure.
  expect(cache.state("R")).toBe("fresh");
  for (const error of [new AccessExpired("OpenCode", "sign in", "login_required"), new AccessExpired("OpenCode", "sign in", "refresh_outcome_unknown"), new Refusal("auth", "x"), new Refusal("binding", "y")]) {
    fail = error; cache.invalidate("R");
    expect(await cache.current("R")).toBeUndefined();
    expect(cache.state("R")).toBe("none");
    fail = undefined; text = "back"; cache.invalidate("R");
    expect(await cache.current("R")).toBe("back");
  }
  // Roots are separate.
  text = "other";
  expect(await cache.current("B")).toBe("other");
  expect(await cache.current("R")).toBe("back");
  cache.close();
  expect(await cache.current("R")).toBeUndefined();
});

test("close aborts an in-flight fetch and answers nothing after it", async () => {
  let seen: AbortSignal | undefined;
  const cache = new RootInstructions((_id, signal) => { seen = signal; return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); }, () => {}, 5_000);
  const pending = cache.current("R");
  await Bun.sleep(0);
  expect(seen?.aborted).toBe(false);
  cache.close();
  expect(seen?.aborted).toBe(true);
  expect(await pending).toBeUndefined();
});

test("watchRoots invalidates a root when its state, holds or ownership change, never on the instructions operation or a background record", async () => {
  const changed: string[] = [], forwarded: string[] = [];
  const sink = watchRoots(record => { forwarded.push(record.operation); }, id => { changed.push(id); });
  const rec = (r: Partial<RecordStatus>) => sink({ state: "active", message: "", operation: "delivery", time: 0, ...r } as RecordStatus);
  rec({ sessionID: "R", held: ["you@example.com/be"], ownership: 1 });
  rec({ sessionID: "R", held: ["you@example.com/be"], ownership: 1, message: "same shape" });
  rec({ sessionID: "R", state: "degraded", operation: "instructions" });
  rec({ sessionID: "R", held: ["you@example.com/be", "you@example.com/fe"], ownership: 1 });
  rec({ sessionID: "R", held: ["you@example.com/be", "you@example.com/fe"], ownership: 2 });
  rec({ sessionID: "R", state: "paused", held: ["you@example.com/be", "you@example.com/fe"], ownership: 2 });
  rec({ state: "degraded", operation: "wire_close" });
  rec({ sessionID: "B" });
  expect(changed).toEqual(["R", "R", "R", "R", "B"]);
  expect(forwarded).toHaveLength(8);
  // An ended root's shape goes (#538): the same shape after it is news.
  sink.forget("B");
  rec({ sessionID: "B" });
  expect(changed).toEqual(["R", "R", "R", "R", "B", "B"]);
});

test("watchRoots keeps at most its limit of shapes, the oldest going first (#538)", () => {
  const changed: string[] = [];
  const sink = watchRoots(() => {}, id => { changed.push(id); }, 2);
  const rec = (sessionID: string) => sink({ state: "active", message: "", sessionID } as Parameters<Parameters<typeof watchRoots>[0]>[0]);
  // An ended root's own end record lands after its forget, so only the bound keeps the map small.
  rec("A"); rec("B"); rec("A"); rec("C");
  expect(changed).toEqual(["A", "B", "C"]);
  // B was the oldest: its shape went, so its next record is news; A and C are still known.
  rec("A"); rec("B"); rec("C");
  expect(changed).toEqual(["A", "B", "C", "B", "C"]);
});

const HANDLE_R = "gbs_" + "R".repeat(43);
// A native connection's whoami under a handle, as the fetcher reads it: its text, the handle, the headers its requests carry.
function nativeWhoami(seen: unknown[], text: (handle: string | undefined) => string) {
  return spyOn(NativeWire.prototype, "callTool").mockImplementation(async function(this: NativeWire, name: string, args: Record<string, unknown>, handle: string | undefined) {
    const h = new Headers(); (this as unknown as { decorate(h: Headers): void }).decorate(h);
    seen.push({ name, args, handle, headers: [...h.keys()] });
    return { content: [], structuredContent: { instructions: text(handle) } };
  });
}
test("the native fetcher asks whoami under the root's handle on a sessionless native connection, before one the subscriber principal whoami with the suggested name (row 17), and the controller reports bind and unbind", async () => {
  const f = fixture(), metadata = new Map<string, Record<string, unknown>>();
  const ctx = {
    ...f.ctx, location: { directory: "/worktree" },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: {}, metadata: metadata.get(sessionID) ?? {} }), update: async ({ sessionID, metadata: m }: { sessionID: string; metadata: Record<string, unknown> }) => { metadata.set(sessionID, m); }, synthetic: async () => {} },
    tool: { list: async () => ["bind", "unbind", "whoami"].map(name => ({ id: `grayboard_${name}`, options: { namespace: "grayboard" } })) },
  } as unknown as Context;
  class IdleWire { client = { setNotificationHandler: () => {} }; constructor(_o: unknown, _a: unknown, readonly signal: AbortSignal, public handle?: string) {} async connect() {} async close() {} async call(name: string) { return name === "whoami" ? { held: [], primary: null, unbound: true, candidates: [] } : {}; } async read() { return { items: [] }; } async listen() { return { closed: new Promise<void>(() => {}), close: async () => {} }; } }
  const controller = new OpenCodeController(ctx, { mcpName: "grayboard", launcher: true }, IdleWire as unknown as typeof Wire);
  const seen: unknown[] = [];
  const connect = spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
  const close = spyOn(Client.prototype, "close").mockResolvedValue(undefined);
  const principalCalls: unknown[] = [];
  const instructions = spyOn(Wire.prototype, "call").mockImplementation(async function(this: Wire, name: string, args?: Record<string, unknown>) {
    principalCalls.push({ name, args, handle: this.handle }); return { held: [], unbound: true, instructions: `You are signed in to grayboard. ${PASS_SESSION}` };
  });
  const whoami = nativeWhoami(seen, () => bound);
  try {
    const fetch = nativeFetcher(controller);
    expect(await fetch("R", new AbortController().signal)).toBeUndefined();
    expect((await controller.enroll("R")).state).toBe("unbound");
    // No handle yet: the connect's principal text, which tells the model to bind, never to pass a session (#1690 §3).
    expect(await fetch("R", new AbortController().signal)).toBe(`You are signed in to grayboard. ${BIND_SENTENCE}`);
    expect(seen).toEqual([]);
    const suggested = controller.port.suggested?.("R");
    expect(principalCalls).toEqual([{ name: "whoami", args: suggested ? { suggested } : {}, handle: undefined }]);
    // A bind minted R's handle: whoami under it, on a native connection with no subscriber header (only the release, #1735).
    await f.ctx.storage.set("root:R", HANDLE_R);
    expect(await fetch("R", new AbortController().signal)).toBe(bound);
    expect(seen).toEqual([{ name: "whoami", args: {}, handle: HANDLE_R, headers: ["grayboard-release"] }]);
    const changed: string[] = [];
    controller.bindingChanged = id => { changed.push(id); };
    for (const tool of ["grayboard_bind", "grayboard_unbind", "grayboard_whoami", "other_bind"]) await controller.after({ sessionID: "R", tool, id: "c", status: "error" });
    expect(changed).toEqual(["R", "R"]);
    // A fetch wire that fails to close is recorded, not swallowed (#538).
    // It names no session, so watchRoots never reads it as the root's change and refetches.
    const failure = spyOn(controller as unknown as { failure: (...args: unknown[]) => void }, "failure");
    close.mockRejectedValueOnce(new Error("close failed"));
    changed.length = 0;
    expect(await fetch("R", new AbortController().signal)).toBe(bound);
    await until(() => failure.mock.calls.length === 1, 5000, "the close failure");
    expect(failure.mock.calls[0]).toEqual(["wire_close", new Error("close failed")]);
    expect(changed).toEqual([]);
  } finally {
    await controller.close();
    instructions.mockRestore(); whoami.mockRestore(); connect.mockRestore(); close.mockRestore();
  }
});

// Each session's model as its latest context request used it (#364): `providerID/id`, the variant as effort, none (null, a clear: #558) without one; a request
// with no model leaves what was noted; past 256 sessions the least recently noted is forgotten.
test("the controller keeps each session's latest model for its wires, for the 256 most recent sessions", async () => {
  const f = fixture();
  const ctx = { ...f.ctx, location: { directory: "/worktree" }, session: { get: async () => ({}), update: async () => {}, synthetic: async () => {} }, tool: { list: async () => [] } } as unknown as Context;
  const controller = new OpenCodeController(ctx, { mcpName: "grayboard" });
  const facts = (id: string) => controller.port.facts!(id);
  try {
    controller.noteModel("R", { providerID: "anthropic", id: "claude-opus-5-5", variant: "high" });
    controller.noteModel("S", { providerID: "openai", id: "gpt-6" });
    expect(facts("R")).toEqual({ model: "anthropic/claude-opus-5-5", effort: "high" });
    expect(facts("S")).toEqual({ model: "openai/gpt-6", effort: null });
    controller.noteModel("R", undefined);
    expect(facts("R")).toEqual({ model: "anthropic/claude-opus-5-5", effort: "high" });
    controller.noteModel("R", { providerID: "anthropic", id: "claude-sonnet-5-5" });
    for (let i = 0; i < 255; i++) controller.noteModel(`X${i}`, { providerID: "p", id: `m${i}` });
    expect(facts("S")).toBeUndefined();
    expect(facts("R")).toEqual({ model: "anthropic/claude-sonnet-5-5", effort: null });
  } finally { await controller.close(); }
});

// Local mode's name for the plugin's directory (#696): the repo's, with a linked worktree's suffix; the repo's `.mcp.json`
// pin over the directory; nothing where none derives. Read once per directory, again when the directory changes.
test("the suggested name is local mode's for the plugin's directory", () => {
  const root = mkdtempSync(join(tmpdir(), "gb-oc-suggest-"));
  try {
    const repo = join(root, "My Repo"), wt = join(root, "wt", "stream");
    mkdirSync(join(repo, ".git", "worktrees", "stream"), { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "stream")}\n`);
    let dir = repo;
    const name = suggestion(() => dir);
    expect(name()).toBe("my-repo");
    dir = wt;
    expect(name()).toBe("my-repo-stream");
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { grayboard: { env: { BUS_IDENTITY: "be" } } } }));
    expect(name()).toBe("my-repo-stream");
    expect(suggestion(() => wt)()).toBe("be-stream");
    expect(suggestion(() => "/")()).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setup's context hook leaves unenrolled sessions as built but for PASS_SESSION (#1690 §3), never rejects, and shuts down before the controller", async () => {
  const f = fixture();
  let hook: ((request: unknown) => Promise<void>) | undefined;
  const order: string[] = [];
  const ctx = {
    ...f.ctx, location: { directory: "/worktree" }, options: {},
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: {}, metadata: {} }), update: async () => {}, synthetic: async () => {},
      hook: async (name: string, callback: (request: unknown) => Promise<void>) => { expect(name).toBe("context"); hook = callback; return { dispose: async () => { order.push("context"); } }; },
    },
    rpc: { register: async () => ({ dispose: async () => { order.push("rpc"); } }) },
    tool: { list: async () => [], hook: async (name: string) => ({ dispose: async () => { order.push(name); } }), transform: async () => ({ dispose: async () => {} }) },
    event: { async *subscribe({ signal }: { signal: AbortSignal }) { if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })); } },
  } as unknown as Context;
  const close = spyOn(RootInstructions.prototype, "close").mockImplementation(function(this: RootInstructions) { order.push("instructions"); close.mockRestore(); this.close(); });
  const noted = spyOn(OpenCodeController.prototype, "noteModel");
  const debugged: Record<string, unknown>[] = [];
  const cleanup = await setup(ctx, () => {}, (_message, fields) => { debugged.push(fields); }, async () => bound);
  const system = [{ type: "text", text: "agent" }, { type: "text", text: render(unbound) }];
  // Every session's model is noted, enrolled or not: a child's wires report its own (#364).
  const model = { providerID: "anthropic", id: "claude-opus-5-5", variant: "high" };
  await hook!({ sessionID: "ses_unenrolled", model, system, messages: [] });
  expect(noted.mock.calls).toEqual([["ses_unenrolled", model]]);
  noted.mockRestore();
  expect(system[1]!.text).toBe(render(unbound));
  // The connect's principal text: the plugin's tools inject the handle, so the model is told only to bind, in the
  // system prompt and in a persisted instructions-changed message; the agent prompt and other parts stay as built.
  const principal = `${PASS_SESSION} Don't bind if the task doesn't need the bus.`, told = `${BIND_SENTENCE} Don't bind if the task doesn't need the bus.`;
  const agent = { type: "text", text: `agent quotes ${PASS_SESSION}` }, persisted = { type: "text", text: `changed:\n${render(principal)}` }, other = { type: "text", text: PASS_SESSION };
  const connectSystem = [agent, { type: "text", text: render(principal) }];
  await hook!({ sessionID: "ses_unenrolled", system: connectSystem, messages: [{ role: "system", content: [persisted] }, { role: "user", content: [other] }] });
  expect(connectSystem.map(p => p.text)).toEqual([`agent quotes ${PASS_SESSION}`, render(told)]);
  expect(persisted.text).toBe(`changed:\n${render(told)}`);
  expect(other.text).toBe(PASS_SESSION);
  await expect(hook!({ sessionID: "R", system: null, messages: null })).resolves.toBeUndefined();
  // An enrolled root's request goes through rewrite (#538): rebuilt, and a malformed one still never rejects.
  const enrolled = spyOn(OpenCodeController.prototype, "enrollment").mockImplementation(id => id === "R" ? {} as never : undefined);
  try {
    const rootSystem = [{ type: "text", text: "agent prompt" }, { type: "text", text: render(unbound) }];
    await hook!({ sessionID: "R", system: rootSystem, messages: [] });
    expect(rootSystem[1]!.text).toBe(render(bound));
    await expect(hook!({ sessionID: "R", system: null, messages: null })).resolves.toBeUndefined();
    expect(debugged.map(d => [d.root, d.plan])).toEqual([["R", "replace"], ["R", "none"]]);
  } finally { enrolled.mockRestore(); }
  await cleanup!();
  // In-flight fetches abort first, then the hook goes, before the controller closes.
  expect(order.slice(0, 2)).toEqual(["instructions", "context"]);
  expect(order).toContain("execute.before");
});

test("a subagent's cached text follows its root: invalidating the root refetches it, a failure names the root, a changed root starts over (#535)", async () => {
  const fetched: string[] = [], reported: [string, string | undefined][] = [];
  let fail = false;
  const cache = new RootInstructions(async id => { fetched.push(id); if (fail) throw new ServerUnreachable("down"); return `text ${id} ${fetched.length}`; }, (id, _e, root) => { reported.push([id, root]); });
  expect(await cache.current("C", "R")).toBe("text C 1");
  expect(await cache.current("C", "R")).toBe("text C 1");
  cache.invalidate("R");
  expect(await cache.current("C", "R")).toBe("text C 2");
  // A child's own invalidation (its refused bind) touches only itself.
  cache.invalidate("C");
  expect(await cache.current("C", "R")).toBe("text C 3");
  fail = true; cache.invalidate("R");
  expect(await cache.current("C", "R")).toBe("text C 3");
  expect(reported).toEqual([["C", "R"]]);
  fail = false;
  // Asked under another root (or as a root), the entry is dropped and fetched afresh.
  expect(await cache.current("C")).toBe("text C 5");
  expect(fetched).toEqual(["C", "C", "C", "C", "C"]);
  cache.close();
});

test("forget aborts a running fetch rather than leaving it beside the next, and drops the root's subagents (#538)", async () => {
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const cache = new RootInstructions((id, signal) => { signals.push(signal); return new Promise(resolve => { pending.push(() => resolve(`text ${id}`)); }); }, () => {}, 10);
  expect(await cache.current("R")).toBeUndefined();
  expect(await cache.current("C", "R")).toBeUndefined();
  expect(cache.size).toBe(2);
  cache.forget("R");
  expect(signals.map(s => s.aborted)).toEqual([true, true]);
  expect(cache.size).toBe(0);
  // The next request starts one fetch of its own; the forgotten one's result is dropped.
  const next = cache.current("R");
  expect(signals).toHaveLength(3);
  for (const resolve of pending) resolve();
  await next;
  expect(cache.state("R")).toBe("fresh");
  expect(signals[2]!.aborted).toBe(false);
  cache.close();
});

test("the native fetcher registers a subagent under its enrolled root's handle before asking whoami under its own (#535, #1690 §4)", async () => {
  const f = fixture(), metadata = new Map<string, Record<string, unknown>>();
  const parents: Record<string, string> = { C: "R", G: "C", U: "S", X: "R" };
  const ctx = {
    ...f.ctx, location: { directory: "/worktree" },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: {}, metadata: metadata.get(sessionID) ?? {}, ...(parents[sessionID] ? { parentID: parents[sessionID] } : {}) }), update: async ({ sessionID, metadata: m }: { sessionID: string; metadata: Record<string, unknown> }) => { metadata.set(sessionID, m); }, synthetic: async () => {} },
    tool: { list: async () => [] },
  } as unknown as Context;
  const order: string[] = [];
  const childHandle = (child: string) => `gbs_${child.repeat(43)}`;
  class IdleWire { client = { setNotificationHandler: () => {} }; constructor(_o: unknown, _a: unknown, readonly signal: AbortSignal, public handle?: string) {} async connect() {} async close() {} async call(name: string, args?: unknown) { if (name === "session_register") { const child = (args as { child: string }).child; order.push(`register ${this.handle === HANDLE_R ? "R" : this.handle} ${JSON.stringify(args)}`); if (child === "X") throw new Error("child_bound"); return { child, session: childHandle(child) }; } return name === "whoami" ? { held: [], primary: null, unbound: true, candidates: [] } : {}; } async read() { return { items: [] }; } async listen() { return { closed: new Promise<void>(() => {}), close: async () => {} }; } }
  const records: RecordStatus[] = [];
  const controller = new OpenCodeController(ctx, { mcpName: "grayboard", launcher: true }, IdleWire as unknown as typeof Wire, undefined, record => { records.push(record); });
  const connect = spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
  const close = spyOn(Client.prototype, "close").mockResolvedValue(undefined);
  const instructions = spyOn(NativeWire.prototype, "callTool").mockImplementation(async (name: string, _args: Record<string, unknown>, handle: string | undefined) => {
    order.push(`${name} ${handle === childHandle("G") ? "G" : handle}`);
    return { content: [], structuredContent: { instructions: "child text" } };
  });
  try {
    const fetch = nativeFetcher(controller);
    // An unenrolled root's subagent gets nothing and registers nothing.
    expect(await fetch("C", new AbortController().signal)).toBeUndefined();
    expect(await controller.childRoot("U")).toBeUndefined();
    expect(order).toEqual([]);
    expect((await controller.enroll("R")).state).toBe("unbound");
    await f.ctx.storage.set("root:R", HANDLE_R);
    expect(await controller.childRoot("R")).toBeUndefined();
    expect(await controller.childRoot("G")).toEqual({ sessionID: "G", root: "R", via: ["C"] });
    expect(await fetch("G", new AbortController().signal)).toBe("child text");
    expect(order).toEqual([`register R {"child":"G","via":["C"]}`, "whoami G"]);
    // A refused registration names no wire: unregistered, the key would start an ownership of its own.
    order.length = 0;
    await expect(fetch("X", new AbortController().signal)).rejects.toThrow("child_bound");
    expect(order).toEqual([`register R {"child":"X"}`]);
    // The fetch reports its own failure; the refusal doesn't degrade the root.
    expect(records.filter(r => r.operation === "child_register")).toEqual([]);
    // A fetch whose entry was forgotten (its signal aborted) names no wire. G's handle was kept under R's current
    // one, so it doesn't register again.
    order.length = 0;
    const forgotten = new AbortController(); forgotten.abort();
    expect(await fetch("G", forgotten.signal)).toBeUndefined();
    expect(order).toEqual([]);
  } finally {
    await controller.close();
    instructions.mockRestore(); connect.mockRestore(); close.mockRestore();
  }
});

test("setup prefetches a subagent's text when it's created, its context hook rewrites the subagent with it, and forgets it when the subagent is deleted (#535)", async () => {
  const f = fixture();
  let hook: ((request: unknown) => Promise<void>) | undefined;
  let remove!: () => void;
  const deleted = new Promise<void>(resolve => { remove = resolve; });
  const ctx = {
    ...f.ctx, location: { directory: "/worktree" }, options: {},
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: {}, metadata: {}, ...(sessionID === "C" ? { parentID: "R" } : {}) }), update: async () => {}, synthetic: async () => {},
      hook: async (_name: string, callback: (request: unknown) => Promise<void>) => { hook = callback; return { dispose: async () => {} }; },
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
    tool: { list: async () => [], hook: async () => ({ dispose: async () => {} }), transform: async () => ({ dispose: async () => {} }) },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        yield { type: "session.created", data: { sessionID: "C" } };
        await deleted;
        yield { type: "session.deleted", data: { sessionID: "C" } };
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    },
  } as unknown as Context;
  const forgot = spyOn(RootInstructions.prototype, "forget");
  const enrolled = spyOn(OpenCodeController.prototype, "enrollment").mockImplementation((id: string) => id === "R" ? {} as never : undefined);
  const childRoot = spyOn(OpenCodeController.prototype, "childRoot").mockImplementation(async (id: string) => id === "C" ? { sessionID: "C", root: "R", via: [] } : undefined);
  const fetched: string[] = [];
  const cleanup = await setup(ctx, () => {}, () => {}, async id => { fetched.push(id); return id === "C" ? "child text" : bound; });
  try {
    await until(() => fetched.includes("C"), 1000);
    const system = [{ type: "text", text: "agent" }, { type: "text", text: render(unbound) }];
    await hook!({ sessionID: "C", system, messages: [] });
    expect(system[1]!.text).toBe(render("child text"));
    const other = [{ type: "text", text: "agent" }, { type: "text", text: render(unbound) }];
    await hook!({ sessionID: "S", system: other, messages: [] });
    expect(other[1]!.text).toBe(render(unbound));
    expect(fetched).toEqual(["C"]);
    // A deleted subagent's text goes; a session reusing the ID would fetch afresh.
    remove();
    await until(() => forgot.mock.calls.some(([id]) => id === "C"), 1000);
    await hook!({ sessionID: "C", system: [{ type: "text", text: render(unbound) }], messages: [] });
    expect(fetched).toEqual(["C", "C"]);
  } finally {
    await cleanup!();
    enrolled.mockRestore(); childRoot.mockRestore(); forgot.mockRestore();
  }
});

// #567: setup routes a subagent's fetch failure to its root's record, not the subagent's.
test("setup reports a subagent's instructions failure on its root (#567)", async () => {
  const f = fixture();
  const ctx = {
    ...f.ctx, location: { directory: "/worktree" }, options: {},
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, time: {}, metadata: {}, ...(sessionID === "C" ? { parentID: "R" } : {}) }), update: async () => {}, synthetic: async () => {},
      hook: async () => ({ dispose: async () => {} }),
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
    tool: { list: async () => [], hook: async () => ({ dispose: async () => {} }), transform: async () => ({ dispose: async () => {} }) },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        yield { type: "session.created", data: { sessionID: "C" } };
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    },
  } as unknown as Context;
  const enrolled = spyOn(OpenCodeController.prototype, "enrollment").mockImplementation((id: string) => id === "R" ? {} as never : undefined);
  const childRoot = spyOn(OpenCodeController.prototype, "childRoot").mockImplementation(async (id: string) => id === "C" ? { sessionID: "C", root: "R", via: [] } : undefined);
  const failures: [string, unknown][] = [];
  const failed = spyOn(OpenCodeController.prototype, "instructionsFailure").mockImplementation((id: string, error: unknown) => { failures.push([id, error]); });
  const down = new ServerUnreachable("down");
  const cleanup = await setup(ctx, () => {}, () => {}, async () => { throw down; });
  try {
    await until(() => failures.length > 0);
    expect(failures).toEqual([["R", down]]);
  } finally {
    await cleanup!();
    enrolled.mockRestore(); childRoot.mockRestore(); failed.mockRestore();
  }
});
