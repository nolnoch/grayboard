import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createFixtureHost } from "./effect-host.js";
import { fromPromise } from "@opencode/plugin/promise/adapter";
import { instrument } from "./effect-instrument.js";
import { Plugin, Provider, Model } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import { durableCases, DurableFixture } from "./durable-cases.ts";
import { handleOwners } from "./handle-owners.ts";
import { rootStatus } from "./causal.ts";

const root = process.env.GRAYBOARD_GIT_TEST_ROOT!;
assert(root); assert.equal(Bun.version, "1.4.4");
assert.equal((await Bun.file(join(root, "node_modules/@opencode/sdk/package.json")).json()).version, "2.1.4");
const directory = readFileSync(join(root, "installed.txt"), "utf8").trim();
const { observeSubscriberWork } = await import("./subscriber-work.ts");
const subscriberWork = await observeSubscriberWork(directory);
const { default: installed, Grayboard } = await import(pathToFileURL(join(directory, "src/index.ts")).href) as typeof import("../src/index.js");
const issuer = "https://grayboard.example.com", resource = issuer + "/mcp", scope = "grayboard:delivery grayboard:tools";
type State = { held: string[]; ownership: number | null; gen: number; capability?: string };
// Like the real server (#1690 §2), the fixture keys sessions by the handle a bind mints and never sees OpenCode's
// session IDs; it attributes a handle to the OpenCode session the plugin's storage holds it for (`owners`, learned
// once and kept). `children`: a registered child's raw ID to its root's OpenCode ID; `childHandles` its handle.
const sessions = new Map<string, State>(), children = new Map<string, string>(), childHandles = new Map<string, { raw: string; root: string }>();
const ownerOf = new Map<string, string>(), byOwner = new Map<string, string>(), learning = new Map<string, Promise<string | null>>();
const calls: { name: string; session: string | null; handle?: string; args: Record<string, unknown>; subscriber: boolean }[] = [];
let nextOwnership = 0, codes = 0, refreshes = 0, callbackOrigin = "", mode = process.env.GRAYBOARD_NATIVE_MODE ?? "direct", target = "first";
let ctx!: Context;
let modelIssued = false;
const streams = new Map<string, Set<symbol>>();
let parallelMinted: string | undefined;
const opened: { session: string | null; held: string[]; ownership: number }[] = [];
const receipted = new Set<string>();
const durable = mode === "durable" ? new DurableFixture(root) : undefined;
if (durable?.phase === "reload") {
  const saved = await Bun.file(join(root, "service.json")).json();
  for (const [handle, value] of saved.sessions) sessions.set(handle, value);
  for (const [handle, id] of saved.owners) { ownerOf.set(handle, id); byOwner.set(id, handle); }
  nextOwnership = saved.nextOwnership;
  const replay = await Bun.file(join(root, "durable.json")).json();
  for (const [id, items] of replay.batches) durable.batches.set(id, items.map((item: import("./durable-cases.ts").Batch) => ({ ...item, event: { text: "ALTERED REPLAY MUST NOT REPLACE ORIGINAL" } })));
  durable.holding = false;
}
const instrumented = durable ? instrument(installed, (input, forward) => durable.synthetic(input, forward)) : installed;
const address = (name: string) => "you@example.com/" + name;
const byHandle = (handle: string) => { if (!sessions.has(handle)) sessions.set(handle, { held: [], ownership: null, gen: 0 }); return sessions.get(handle)!; };
// An OpenCode session's state: its latest learned handle's, or an unbound one.
const state = (id: string): State => { const handle = byOwner.get(id); return handle ? byHandle(handle) : { held: [], ownership: null, gen: 0 }; };
const mint = () => "gbs_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url").slice(0, 43);
// The OpenCode session a handle belongs to. Every call but a minting bind follows the plugin's storing of the handle
// it carries, so a short wait finds it; one the plugin dropped before the fixture learned it reads null.
function learn(handle: string): Promise<string | null> {
  const known = ownerOf.get(handle);
  if (known) return Promise.resolve(known);
  let pending = learning.get(handle);
  if (!pending) {
    pending = (async () => {
      for (let i = 0; i < 80 && ctx; i++) {
        const id = await handleOwners(join(root, "native-host.sqlite")).owner(handle);
        if (id) { ownerOf.set(handle, id); byOwner.set(id, handle); return id; }
        await Bun.sleep(25);
      }
      return null;
    })().finally(() => learning.delete(handle));
    learning.set(handle, pending);
  }
  return pending;
}
const leaseHandle = (capability: string | null) => capability ? [...sessions].find(([, s]) => s.capability === capability)?.[0] : undefined;
const fetch0 = globalThis.fetch;
const json = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
const result = (output: Record<string, unknown>) => ({ resultType: "complete", content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init), url = new URL(req.url);
  if (url.origin === callbackOrigin) return fetch0(req);
  if (url.origin === "https://model.example.com") {
    await req.json(); const done = modelIssued; modelIssued = true;
    const ordinary = mode === "disabled" || target === "ordinary-child";
    const name = mode === "code" ? "execute" : ordinary ? "grayboard_whoami" : "grayboard_bind";
    const names = target === "parallel" && mode !== "code" ? ["parallel-first", "parallel-final"] : [target];
    const tool_calls = names.map((value, index) => {
      const args = mode === "code" ? { code: ordinary ? "return await tools.grayboard.whoami({})" : target === "parallel" ? 'return await Promise.all([tools.grayboard.bind({name:"parallel-first"}),tools.grayboard.bind({name:"parallel-final"})])' : `return await tools.grayboard.bind({name:${JSON.stringify(value)}})` } : ordinary ? {} : { name: value };
      return { index, id: "call_fixture_" + index, type: "function", function: { name, arguments: JSON.stringify(args) } };
    });
    const delta = done || durable ? { content: "done" } : { role: "assistant", tool_calls };
    return new Response("data: " + JSON.stringify({ id: "local", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\ndata: " + JSON.stringify({ id: "local", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: done ? "stop" : "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  }
  if (url.origin !== issuer) throw new Error("Nonfixture network denied: " + url.origin);
  if (url.pathname.includes(".well-known/oauth-protected-resource")) return Response.json({ resource, authorization_servers: [issuer], scopes_supported: scope.split(" ") });
  if (url.pathname.includes(".well-known/")) return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", registration_endpoint: issuer + "/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: scope.split(" ") });
  if (url.pathname === "/register") return Response.json({ ...(await req.json() as object), client_id: "fixture-native-client", token_endpoint_auth_method: "none" }, { status: 201 });
  if (url.pathname === "/token") {
    const form = new URLSearchParams(await req.text());
    if (form.get("grant_type") === "refresh_token") { refreshes++; throw new Error("Unexpected refresh"); }
    codes++; return Response.json({ access_token: "fixture-access", token_type: "Bearer", expires_in: 3600, refresh_token: "fixture-refresh", scope });
  }
  assert.equal(url.pathname, "/mcp");
  if ((durable?.revoked && req.headers.get("X-Grayboard-Client") === "subscriber") || !["Bearer fixture-access", "Bearer fixture-other-access"].includes(req.headers.get("Authorization") ?? "")) return new Response(null, { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="${scope}"` } });
  if (req.method === "GET") return new Response(null, { status: 405 });
  if (req.method === "DELETE") return new Response(null, { status: 200 });
  const b = await req.json() as any;
  if (b.id === undefined) return new Response(null, { status: 202 });
  if (b.method === "server/discover") return json(b.id, { supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {} }, ttlMs: 0, cacheScope: "private" });
  if (b.method === "initialize") return json(b.id, { protocolVersion: b.params.protocolVersion, capabilities: { tools: {}, resources: { subscribe: true } }, serverInfo: { name: "grayboard-fixture", version: "0" } });
  if (b.method === "tools/list") return json(b.id, { tools: [{ name: "bind", description: "Bind a task name", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false } }, { name: "whoami", description: "Read session binding", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] });
  if (b.method === "resources/list") return json(b.id, { resources: [] });
  // A tool call names its session by handle; a lease's inbox read and listen by the lease alone. OpenCode's own MCP
  // connection (disabled mode) stamps its session ID in _meta and carries no handle.
  const handle: string | undefined = b.method === "tools/call" ? (typeof b.params?.arguments?.session === "string" ? b.params.arguments.session : undefined) : leaseHandle(req.headers.get("X-Grayboard-Lease"));
  const stamped = b.params?._meta?.["ai.opencode/sessionID"];
  const session: string | null = handle ? await learn(handle) : typeof stamped === "string" ? stamped : null;
  if (b.method === "resources/read" || b.method === "subscriptions/listen") assert(handle && session, "A lease read names its session by its lease");
  const child = handle ? childHandles.get(handle) : undefined;
  const s = handle && !child ? byHandle(handle) : { held: [], ownership: null, gen: 0 } as State;
  console.log("SUBSCRIBER_REQUEST", JSON.stringify({ method: b.method, session }));
  if (b.method === "subscriptions/listen") {
    const token = Symbol(); if (!streams.has(session!)) streams.set(session!, new Set());
    const live = streams.get(session!)!; live.add(token);
    const stream = new ReadableStream({ start(c) {
      const close = () => { live.delete(token); try { c.close(); } catch {} };
      if (req.signal.aborted) { close(); return; }
      req.signal.addEventListener("abort", close, { once: true });
      c.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { "io.modelcontextprotocol/subscriptionId": b.id }, notifications: b.params.notifications } }) + "\n\n"));
    }, cancel() { live.delete(token); } });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }
  if (b.method === "resources/read") {
    if (durable && !durable.batches.has(session!)) await wait(async () => durable.batches.has(session!), Boolean, "durable batch ready");
    const items = durable ? (durable.batches.get(session!) ?? []).filter(i => !durable.cursor.has(i.id)) : s.held.includes("parallel-final") && !receipted.has(session!) ? [{ id: "fixture:parallel", actionable: false, event: { text: "Final parallel digest" }, ownership: s.ownership, bind_gen: s.gen }] : [];
    return json(b.id, { resultType: "complete", ttlMs: 0, cacheScope: "private", contents: [{ uri: b.params.uri, mimeType: "application/json", text: JSON.stringify({ items }) }] });
  }
  if (b.method !== "tools/call") return json(b.id, {});
  const name = b.params.name, args = b.params.arguments ?? {}, subscriber = req.headers.get("X-Grayboard-Client") === "subscriber";
  // A minting bind's session is learned once the plugin stores the handle it minted: read on demand.
  calls.push({ name, get session() { return handle ? ownerOf.get(handle) ?? null : session; }, ...(handle ? { handle } : {}), args, subscriber }); console.log("MCP_CALL", JSON.stringify({ name, session, args, subscriber }));
  if (name === "whoami") {
    if (child) return json(b.id, result({ kind: "child", root: children.get(child.raw) }));
    return json(b.id, result({ kind: handle ? "root" : "principal", held: s.held.map(address), primary: s.held[0] ? address(s.held[0]) : null, ownership: s.ownership, candidates: [] }));
  }
  if (name === "session_update") return json(b.id, result({ ok: true }));
  if (name === "bind") {
    if (child) return json(b.id, { resultType: "complete", isError: true, content: [{ type: "text", text: "child_session: bind is root-only" }] });
    // A session's binds reach the server one at a time (hosted-core sessionCall): the second of two sent at once
    // from an unbound session carries the handle the first minted, and lands on the same session.
    if (args.name === "parallel-final") {
      assert(parallelMinted && handle === parallelMinted, "the second parallel bind goes under the first's minted handle");
      await wait(async () => opened, os => os.some(o => o.session === session && o.held.includes("parallel-first")), "first completion lease before second completion");
      console.log("PARALLEL_OVERLAP_ASSERTED", mode);
    }
    const minted = handle ? undefined : mint(), bound = minted ? byHandle(minted) : s;
    if (args.name === "parallel-first") parallelMinted = minted;
    if (!bound.held.includes(args.name)) bound.held.push(args.name); bound.ownership ??= ++nextOwnership; bound.gen++; bound.capability = undefined;
    // A bind under an actor names it, as a server with per-agent identity answers (#1691 §10).
    const actor = req.headers.get("X-Grayboard-Actor");
    return json(b.id, result({ name: bound.held[0]!, ownership: bound.ownership, instructions: ["Bound fixture"], ...(minted ? { session: minted } : {}), ...(actor ? { actor: `act_fixture_${actor}` } : {}) }));
  }
  if (name === "session_register") {
    assert(handle && session, "session_register goes over its root's handle");
    await Bun.sleep(80);
    const childHandle = mint(); children.set(args.child, session); childHandles.set(childHandle, { raw: args.child, root: handle });
    return json(b.id, result({ child: args.child, root: handle, session: childHandle }));
  }
  if (name === "session_end") {
    if (typeof args.child === "string") { children.delete(args.child); for (const [h, c] of childHandles) if (c.raw === args.child && c.root === handle) childHandles.delete(h); }
    else { s.held = []; s.ownership = null; s.capability = undefined; }
    return json(b.id, result({ ended: true }));
  }
  if (name === "delivery_open") {
    assert(s.held.length && s.ownership); opened.push({ session, held: [...s.held], ownership: s.ownership });
    s.capability = String(s.ownership).padStart(40, "a") + String(s.gen).padStart(3, "0");
    return json(b.id, result({ capability: s.capability, ownership: s.ownership, bind_gen: s.gen, expiresAt: Date.now() + 60_000, identity: { user_email: "you@example.com", identity_full: address(s.held[0]!) } }));
  }
  if (name.startsWith("delivery_")) {
    if (durable?.invalid.has(session!)) return json(b.id, { resultType: "complete", isError: true, structuredContent: { code: "not_found" }, content: [{ type: "text", text: "no live delivery lease" }] });
    assert.equal(req.headers.get("X-Grayboard-Lease"), s.capability);
    if (durable && name === "delivery_receipt") {
      try { durable.receipt(session!, args.ids); } catch {
        if (durable.scenario === "reload" && durable.phase === "admit") await durable.receiptRelease.promise;
        throw new Error("fixture receipt connection disconnected");
      }
      return json(b.id, result({ ok: true }));
    }
    if (name === "delivery_receipt") {
      assert.deepEqual(args.ids, ["fixture:parallel"]);
      receipted.add(session!);
    }
    return json(b.id, result({ ok: true }));
  }
  throw new Error("Unexpected fixture tool: " + name);
}) as typeof fetch;
const fixture = Plugin.define({ id: "grayboard.native.fixture", async setup(c) {
  ctx = c;
  await c.mcp.transform(e => e.set("grayboard", { type: "remote", url: resource, codemode: mode === "code", ...(durable?.configAway ? { headers: { "X-Fixture-Drift": "away" } } : {}) }));
  const p = Provider.ID.make("fixture");
  await c.provider.transform(e => e.add({ info: { ...Provider.Info.empty(p), name: "Fixture", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://model.example.com/v1" } }, models: [{ ...Model.Info.default(p, Model.ID.make("fixture")), name: "Fixture" }] }));
  await c.session.hook("title", e => { e.result = "Fixture"; });
  if (durable) await c.session.hook("http.request", e => { if (e.kind === "primary") durable.models.push(e.sessionID); });
} });
async function wait<T>(read: () => Promise<T>, predicate: (v: T) => boolean, label: string) {
  for (let i = 0; i < 240; i++) { const v = await read(); if (predicate(v)) return v; await Bun.sleep(50); }
  throw new Error("Wait expired: " + label);
}
let host: Awaited<ReturnType<typeof createFixtureHost>> | undefined;
try {
  host = await createFixtureHost({ plugins: mode === "disabled" ? [fromPromise(fixture)] : [fromPromise(fixture), instrumented], database: { path: join(root, "native-host.sqlite") }, models: { fetch: false }, config: { directory: join(root, "native-config"), project: false, claude: false }, fs: { filewatcher: false } });
  const location = { directory: join(root, "project") };
  await host.agent.list({ location });
  const rpc = host.rpc(Grayboard);
  await wait(async () => ctx, Boolean, "fixture setup");
  const native = await wait(async () => (await ctx.mcp.list()).data.find(x => x.name === "grayboard"), x => durable?.phase === "reload" ? !!x?.integrationID : x?.status.status === "needs_auth", "native discovery");
  assert(native?.integrationID);
  const integrationID = native.integrationID;
  if (durable?.phase !== "reload") {
  const method = (await ctx.integration.get({ integrationID })).data?.methods.find(m => m.type === "oauth"); assert(method);
  const attempt = await ctx.integration.oauth.connect({ integrationID, methodID: method.id });
  const auth = new URL(attempt.data.url), returned = new URL(auth.searchParams.get("redirect_uri")!); callbackOrigin = returned.origin;
  assert.equal(auth.searchParams.get("client_id"), "fixture-native-client");
  returned.searchParams.set("code", "fixture-code"); returned.searchParams.set("state", auth.searchParams.get("state")!); returned.searchParams.set("iss", issuer);
  assert.equal((await fetch(returned)).status, 200);
  }
  await wait(() => ctx.integration.connection.active(integrationID), Boolean, "native credential");
  await host.mcp.connect({ server: "grayboard", location });
  await wait(() => ctx.tool.list(), ts => ts.some(t => t.id === "grayboard_bind"), "native tool");
  if (durable) {
    await durableCases(durable, host, ctx, rpc, location, state, subscriberWork);
    assert.equal(codes, durable.phase === "reload" ? 0 : 1); assert.equal(refreshes, 0);
    console.log("DURABLE_NATIVE_AUTH_OK", JSON.stringify({ scenario: durable.scenario, boundary: durable.boundary, phase: durable.phase, codes, refreshes }));
    await Bun.write(join(root, "service.json"), JSON.stringify({ sessions: [...sessions], owners: [...ownerOf], nextOwnership }));
  } else {
  const a = await host.session.create({ location, title: "Root A", permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  if (mode === "disabled") {
    await host.session.switchModel({ sessionID: a.id, model: { providerID: "fixture", id: "fixture" } });
    await host.session.prompt({ sessionID: a.id, text: "Read my native binding" }); await host.session.wait({ sessionID: a.id });
    assert(calls.some(c => c.name === "whoami" && c.session === a.id && !c.subscriber));
    assert.deepEqual(state(a.id).held, []); assert.equal(state(a.id).ownership, null);
    assert.equal(calls.some(c => c.subscriber), false);
    console.log("NATIVE_DISABLED_HOST_OK", JSON.stringify({ codes, refreshes, root: a.id }));
  } else {
  const approved = await rpc.enroll({ sessionID: a.id }, { location });
  console.log("APPROVAL_STATUS", JSON.stringify(approved));
  assert.equal(approved.state, "unbound");
  assert.equal(calls.filter(c => c.name === "delivery_open").length, 0, "Approval alone never opens a lease");
  assert.equal(calls.filter(c => c.name === "bind").length, 0, "Approval alone never binds");
  async function invoke(id: string, name: string) {
    target = name; modelIssued = false;
    await host!.session.switchModel({ sessionID: id, model: { providerID: "fixture", id: "fixture" } });
    await host!.session.prompt({ sessionID: id, text: "Bind " + name }); await host!.session.wait({ sessionID: id });
  }
  await invoke(a.id, "first");
  await wait(async () => rpc.status({}, { location }), s => { if (s.state !== "active") console.log("WAIT_STATUS", JSON.stringify(s)); return s.state === "active"; }, "native bind -> lease");
  assert.equal(calls.filter(c => c.name === "delivery_open" && c.session === a.id).length, 1);
  const b = await host.session.create({ location, title: "Root B", permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  await rpc.enroll({ sessionID: b.id }, { location }); await invoke(b.id, "second");
  await wait(async () => calls, cs => cs.some(c => c.name === "delivery_open" && c.session === b.id), "root B lease");
  assert.deepEqual(state(a.id).held, ["first"]); assert.deepEqual(state(b.id).held, ["second"]); assert.notEqual(state(a.id).ownership, state(b.id).ownership);
  const child = await host.session.create({ location, parentID: a.id, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  const grandchild = await host.session.create({ location, parentID: child.id, permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  await invoke(grandchild.id, "ordinary-child");
  const registration = calls.find(c => c.name === "session_register" && c.args.child === grandchild.id);
  assert(registration); assert.equal(registration.session, a.id); assert.deepEqual(registration.args.via, [child.id]); assert.equal(children.get(grandchild.id), a.id);
  // #535: the intermediate registers on its own, for its own instructions; via never registers it (server suite).
  await wait(async () => children.get(child.id), root => root === a.id, "subagent registered for its instructions");
  assert(calls.some(c => c.name === "session_register" && c.args.child === child.id), "the intermediate registered through its own session_register");
  await invoke(child.id, "ordinary-child"); assert.equal(children.get(child.id), a.id);
  await invoke(grandchild.id, "refused-child-control");
  assert.equal(state(grandchild.id).ownership, null, "child bind is refused, not inherited as a successful root bind");
  assert.equal(calls.filter(c => c.name === "delivery_open").length, 2, "Children never receive their own leases");
  await host.session.update({ sessionID: child.id, archived: true });
  await wait(async () => calls, cs => cs.some(c => c.name === "session_end" && c.session === a.id && c.args.child === child.id), "child lifecycle");
  assert.deepEqual(state(a.id).held, ["first"]);
  await host.session.remove({ sessionID: a.id });
  await wait(async () => calls, cs => cs.some(c => c.name === "session_end" && c.session === a.id && c.args.child === undefined), "root lifecycle");
  const parallel = await host.session.create({ location, title: "Parallel root", permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  await rpc.enroll({ sessionID: parallel.id }, { location });
  await invoke(parallel.id, "parallel");
  // The parallel root's own record: status() speaks for the last live root, and root B is still live.
  await wait(async () => rootStatus(await rpc.status({}, { location }), parallel.id), s => { if (s?.state !== "active") console.log("WAIT_PARALLEL", JSON.stringify(s)); return s?.state === "active" && s.message.includes("parallel-final"); }, "final parallel binding active");
  await wait(async () => streams.get(parallel.id)?.size, n => n === 1, "exactly one live final stream");
  await wait(async () => receipted.has(parallel.id), Boolean, "final binding durable admission and receipt");
  assert.equal((await host.session.context({ sessionID: parallel.id })).filter((m: { id?: string; type?: string }) => m.type === "synthetic").length, 1);
  assert.deepEqual(opened.filter(o => o.session === parallel.id).map(o => o.held.join(",")), ["parallel-first", "parallel-first,parallel-final"]);
  assert.equal(new Set(opened.filter(o => o.session === parallel.id).map(o => o.ownership)).size, 1);
  assert.equal(calls.some(c => c.session === parallel.id && c.name === "delivery_release"), false);
  console.log("PARALLEL_FINAL_ACTIVE", JSON.stringify({ mode, opens: opened.filter(o => o.session === parallel.id), liveStreams: streams.get(parallel.id)?.size }));
  await rpc.pause({}, { location }); assert.deepEqual(state(b.id).held, []);
  assert.equal(codes, 1); assert.equal(refreshes, 0);
  console.log("NATIVE_HOST_OK", JSON.stringify({ mode, codes, refreshes, roots: [a.id, b.id], child: child.id, grandchild: grandchild.id, opens: calls.filter(c => c.name === "delivery_open").length }));
  }
  }
} finally { await host?.close(); subscriberWork.restore(); globalThis.fetch = fetch0; }
