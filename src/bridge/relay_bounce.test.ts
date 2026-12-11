// A reply in a mapped DM thread whose session ended (or no longer exists) is
// worded for the Slack reader, not in session ids and alias bookkeeping (#428).
import { expect, test } from "bun:test";
import type { ReachRow } from "../core/reach.ts";
import { Relay, threadBounce, type Bus, type ToolResult } from "./relay.ts";
import { Store } from "./store.ts";
import { SlackWeb, type Fetch } from "./web.ts";

const reachRow = (address: string, id = 0): ReachRow =>
  ({ id, address, scope_kind: "person", scope_ref: null, name: address.slice(address.lastIndexOf("/") + 1), last_seen: null });

const ENDED = "id:cx2k995b74z9r ended at 2026-10-30T15:00:10.516Z; it held no alias";

test("threadBounce words id_ended and not_found and leaves other refusals alone", () => {
  expect(threadBounce({ code: "id_ended", error: ENDED })).toBe("⚠️ Your reply wasn't sent: the agent session this thread was with has ended (2026-10-30T15:00:10.516Z), so replies here reach nobody. Start a new message to a named agent instead.");
  // Local mode's text carries the code in front; the clauses read the same.
  expect(threadBounce({ code: "id_ended", error: "id_ended: id:abc ended at 2026-10-30T15:00:10.516Z; it held `be`, `be-stream`" })).toBe("⚠️ Your reply wasn't sent: the agent session this thread was with has ended (2026-10-30T15:00:10.516Z), so replies here reach nobody. Its names outlive it: message `be`, `be-stream` to reach whoever holds them now.");
  expect(threadBounce({ code: "not_found", error: "no session id:abc" })).toContain("no longer exists");
  expect(threadBounce({ code: "no_delivery", error: "x" })).toBeUndefined();
  expect(threadBounce({ error: ENDED })).toBeUndefined();
});

function relayWith(result: ToolResult, known: string[] = []) {
  const store = new Store(":memory:");
  store.addThread({ thread_ts: "t.0", kind: "dm", board: null, root_id: 1, peer: "id:cx2k995b74z9r", last_id: 1 });
  const posts: Record<string, unknown>[] = [];
  const probed: string[] = [];
  const bus: Bus = { call: async () => result, attachment: async () => { throw new Error("unexpected attachment"); }, withFiles: async (_f, send) => send({}),
    reachableById: async () => undefined, postable: async () => [],
    reachable: async (prefix) => { probed.push(prefix); return known.filter(a => a.startsWith(prefix) || prefix === "").map(reachRow); } };
  const fetch: Fetch = async (url, init) => {
    if (url.endsWith("chat.postMessage")) posts.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, ts: "status.0" });
  };
  const relay = new Relay(store, bus, new SlackWeb("xoxb-test", "http://slack.test/api/", fetch), { channel: "G1", owner: "U1", onFatal: () => {}, retryMs: 1, log: () => {} });
  const reply = async (thread?: string, to = "id:cx2k995b74z9r") => {
    await relay.onEvent({ type: "event_callback", event: { type: "message", channel: "G1", user: "U1", text: `@${to} still there?`, ts: "r.1", ...(thread ? { thread_ts: thread } : {}) } });
    await relay.settled();
  };
  return { relay, posts, probed, reply };
}

test("a reply in a thread whose session ended is told so in the thread, in plain words", async () => {
  const f = relayWith({ ok: false, code: "id_ended", error: ENDED });
  try {
    await f.reply("t.0");
    expect(f.posts.map(p => [p.thread_ts, p.markdown_text])).toEqual([["t.0", threadBounce({ code: "id_ended", error: ENDED })]]);
  } finally { f.relay.stop(); }
});

test("an unmapped send to an ended id keeps the bus's own refusal text", async () => {
  const f = relayWith({ ok: false, code: "id_ended", error: ENDED });
  try {
    await f.reply();
    expect(f.posts.map(p => p.markdown_text)).toEqual([`⚠️ not sent: ${ENDED}`]);
  } finally { f.relay.stop(); }
});

// #1736 §4: did-you-mean. Only a new conversation's not_found gets suggestions, never an id: or a thread's bounce.
const UNKNOWN = { ok: false as const, code: "not_found", error: 'identity "deplyo" not found' };

test("an unknown handle is answered with the nearest reachable handles within the cutoff", async () => {
  const f = relayWith(UNKNOWN, ["deploy", "deploy-2", "dep", "review"]);
  try {
    await f.reply(undefined, "deplyo");
    // The cutoff is max(2, ⌊6/4⌋) = 2 edits: deploy is 2 away, dep 3 and deploy-2 4, so only deploy.
    expect(f.posts.map(p => p.markdown_text)).toEqual([`⚠️ not sent: ${UNKNOWN.error} Did you mean \`deploy\`?`]);
    expect(f.probed).toEqual(["", "de"]);
  } finally { f.relay.stop(); }
});

test("no suggestions for an id:, for a refusal that isn't not_found, or in a mapped thread", async () => {
  const near = ["id:cx2k995b74z9s"];
  const f = relayWith({ ok: false, code: "not_found", error: "no session id:cx2k995b74z9r" }, near);
  try {
    await f.reply();
    await f.reply("t.0");
    expect(f.posts.map(p => p.markdown_text)).toEqual(["⚠️ not sent: no session id:cx2k995b74z9r", threadBounce({ code: "not_found", error: "" })]);
    expect(f.probed).toEqual([]);
  } finally { f.relay.stop(); }
  const g = relayWith({ ok: false, error: "reachable only by their teammates" }, ["deploy"]);
  try {
    await g.reply(undefined, "deploy");
    expect(g.posts.map(p => p.markdown_text)).toEqual(["⚠️ not sent: reachable only by their teammates"]);
    expect(g.probed).toEqual([]);
  } finally { g.relay.stop(); }
});
