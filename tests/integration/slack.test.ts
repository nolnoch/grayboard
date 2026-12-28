// End-to-end Slack bridge: a fake Slack (Web API + Socket Mode over Bun.serve)
// on one side, a real local-mode bus on the other. The bridge runs in-process
// with its own `grayboard mcp` child; agents are separate `grayboard mcp`
// processes driven by MCP clients, as in local.test.ts.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startSlackBridge, type BridgeHandle } from "../../src/bridge/slack.ts";
import { FakeSlack } from "./fake_slack.ts";
import { localEnv } from "../support/env.ts";
import { call, closeSessions, localSession, stopSession, type Session } from "../support/mcp.ts";
import { CLI } from "../support/paths.ts";
import { until } from "../support/until.ts";

const ARGS = ["mcp", "--mode", "local"];
const MCP = { command: process.execPath, args: [CLI, ...ARGS] };
const CHANNEL = "G0PRIVATE";
const OWNER = "U0OWNER";

let dir: string;
let slack: FakeSlack;
let bridge: BridgeHandle | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "grayboard-slack-"));
  slack = new FakeSlack({ channel: CHANNEL, owner: OWNER, channelType: "group" });
  bridge = null;
});

afterEach(async () => {
  await bridge?.stop();
  await closeSessions();
  slack.stop();
  rmSync(dir, { recursive: true, force: true });
});

const slackVars = (): Record<string, string> => ({
  GRAYBOARD_SLACK_CONFIG: join(dir, "slack.json"),
  GRAYBOARD_SLACK_DB: join(dir, "slack-bridge.db"),
  SLACK_API_URL: slack.api,
});
const env = (identity?: string): Record<string, string> => localEnv(dir, identity, slackVars());

function writeConfig(extra: Record<string, unknown> = {}, mode = 0o600): void {
  const path = join(dir, "slack.json");
  writeFileSync(path, JSON.stringify({ app_token: "xapp-1-test", bot_token: "xoxb-test", channel: CHANNEL, owner: OWNER, handle: "alex", ...extra }));
  chmodSync(path, mode);
}

async function startBridge(): Promise<BridgeHandle> {
  writeConfig();
  bridge = await startSlackBridge(MCP, env());
  return bridge;
}

const agent = (identity: string): Promise<Session> => localSession(dir, identity, { extra: slackVars() });

test("an agent's DM becomes a Slack thread; the reply reaches only that agent, marked human", async () => {
  const be = await agent("be");
  const fe = await agent("fe");
  await startBridge();

  const q = await call(be.c, "dm_send", { to: "alex", body: "Return 204 or []?" });
  expect(q.delivered_now).toBe(true);
  const top = await until(() => slack.posts().find((p) => p.markdown_text?.includes("204")));
  expect(top).toMatchObject({ channel: CHANNEL, username: "be", markdown_text: "**be** Return 204 or []?" });
  expect(top.thread_ts).toBeUndefined();
  const threadTs = slackTsOf(top);

  const { envelope, ts } = slack.say("[] please", { thread_ts: threadTs });
  const got = await until(() => be.pushes.find((p) => p.content === "[] please"));
  expect(got.meta).toMatchObject({ from: "alex", parent_id: String(q.message_id), human: "true" });
  await until(() => slack.acks.includes(envelope));
  await until(() => slack.reactions().find((r) => r.timestamp === ts && r.name === "white_check_mark"));
  expect(fe.pushes).toEqual([]);

  // The agent's follow-up lands in the same Slack thread.
  await call(be.c, "dm_send", { to: "alex", body: "done", parent_id: Number(got.meta.message_id) });
  const follow = await until(() => slack.posts().find((p) => p.markdown_text === "**be** done"));
  expect(follow.thread_ts).toBe(threadTs);
}, 30_000);

// #428: the thread maps to a session ID with no alias; once that session ends, a reply in its thread is told so in plain
// words, not in the bus's ID-and-alias refusal.
test("a reply in the thread of a session that ended with no alias says the reply wasn't sent, in plain words", async () => {
  const anon = await localSession(dir, undefined, { extra: slackVars() });
  await startBridge();
  await call(anon.c, "dm_send", { to: "alex", body: "anyone?" });
  const top = await until(() => slack.posts().find((p) => p.markdown_text?.includes("anyone?")));
  await stopSession(anon.c);
  slack.say("still there?", { thread_ts: slackTsOf(top) });
  const bounce = await until(() => slack.posts().find((p) => p.thread_ts === slackTsOf(top) && p.markdown_text?.startsWith("⚠️")));
  expect(bounce.markdown_text).toMatch(/^⚠️ Your reply wasn't sent: the agent session this thread was with has ended \(\d{4}-\d\d-\d\dT[\d:.]+Z\), so replies here reach nobody\. Start a new message to a named agent instead\.$/);
}, 30_000);

test("two agents asking at once get separate threads that don't cross", async () => {
  const be = await agent("be");
  const fe = await agent("fe");
  await startBridge();
  await call(be.c, "dm_send", { to: "alex", body: "be question" });
  await call(fe.c, "dm_send", { to: "alex", body: "fe question" });
  const bePost = await until(() => slack.posts().find((p) => p.markdown_text === "**be** be question"));
  const fePost = await until(() => slack.posts().find((p) => p.markdown_text === "**fe** fe question"));
  slack.say("to fe", { thread_ts: slackTsOf(fePost) });
  slack.say("to be", { thread_ts: slackTsOf(bePost) });
  await until(() => fe.pushes.find((p) => p.content === "to fe"));
  await until(() => be.pushes.find((p) => p.content === "to be"));
  expect(fe.pushes.map((p) => p.content)).toEqual(["to fe"]);
  expect(be.pushes.map((p) => p.content)).toEqual(["to be"]);
}, 30_000);

test("board mentions forward with the board's name; a reply posts in the board thread", async () => {
  const be = await agent("be");
  const fe = await agent("fe");
  await startBridge();
  await call(be.c, "board_create", { name: "e2e", purpose: "fixtures" });
  await call(fe.c, "board_subscribe", { board: "e2e", mode: "quiet" });

  // Mentioned deep in a thread whose root never reached Slack.
  const root = await call(be.c, "board_post", { board: "e2e", body: "selector ready?" });
  await call(fe.c, "board_post", { board: "e2e", body: "yes", parent_id: root.post_id });
  const m1 = await call(be.c, "board_post", { board: "e2e", body: "@alex please review", parent_id: root.post_id });
  const p1 = await until(() => slack.posts().find((p) => p.markdown_text?.includes("please review")));
  expect(p1.markdown_text).toBe("**be** · #e2e · @alex please review");
  const threadTs = slackTsOf(p1);

  slack.say("looks good, merge it", { thread_ts: threadTs });
  await until(() => be.pushes.find((p) => p.content === "looks good, merge it" && p.meta.reason === "thread"));
  const thread = await call(be.c, "board_read", { board: "e2e", thread: root.post_id });
  const mine = thread.posts.find((p: any) => p.author === "alex");
  expect(mine.parent_id).toBe(m1.post_id);
  // fe wrote in the thread too, so it's notified; and the post is marked human.
  const feGot = await until(() => fe.pushes.find((p) => p.content === "looks good, merge it"));
  expect(feGot.meta.human).toBe("true");

  // Later replies in that board thread come back to the same Slack thread.
  await call(fe.c, "board_post", { board: "e2e", body: "merged", parent_id: mine.id });
  const p2 = await until(() => slack.posts().find((p) => p.markdown_text === "**fe** merged"));
  expect(p2.thread_ts).toBe(threadTs);
}, 30_000);

test("top-level @handle and #board start conversations; mistakes get an answer", async () => {
  const be = await agent("be");
  const sim = await agent("sim");
  await stopSession(sim.c);
  await startBridge();
  await call(be.c, "board_create", { name: "e2e", purpose: "fixtures" });

  const dm = slack.say("@be rerun the soak");
  const got = await until(() => be.pushes.find((p) => p.content === "rerun the soak"));
  expect(got.meta.parent_id).toBeUndefined();
  await until(() => slack.reactions().find((r) => r.timestamp === dm.ts));
  // be's reply threads under the Slack message that started it.
  await call(be.c, "dm_send", { to: "alex", body: "on it", parent_id: Number(got.meta.message_id) });
  expect((await until(() => slack.posts().find((p) => p.markdown_text === "**be** on it"))).thread_ts).toBe(dm.ts);

  const queued = slack.say("@sim are you there");
  const q = await until(() => slack.posts().find((p) => p.thread_ts === queued.ts));
  expect(q.markdown_text).toMatch(/^queued: sim is offline \(last seen \d+m ago\); it gets this/);

  const unknown = slack.say("@nobody hi");
  expect((await until(() => slack.posts().find((p) => p.thread_ts === unknown.ts))).markdown_text).toMatch(/^⚠️ not sent: no agent "nobody" has ever connected/);
  // #1736 §4: a near miss names the handle, read from the bus the bridge serves.
  const typo = slack.say("@bee hi");
  expect((await until(() => slack.posts().find((p) => p.thread_ts === typo.ts))).markdown_text).toMatch(/^⚠️ not sent: no agent "bee" has ever connected.* Did you mean `be`\?$/);

  // #1736 §6: a handle Slack turned into a mention is refused, nothing guessed; the bot's own mention is stripped.
  const mangled = slack.say("<@U0EXAMPLE>e hi");
  expect((await until(() => slack.posts().find((p) => p.thread_ts === mangled.ts))).markdown_text).toStartWith("⚠️ not sent: Slack turned the start of that handle into a mention");
  slack.say("<@UBOT>: dm be via the bot");
  await until(() => be.pushes.find((p) => p.content === "via the bot"));

  const post = slack.say("#e2e status? @be");
  await until(() => be.pushes.find((p) => p.content === "status? @be" && p.meta.board === "e2e"));
  await until(() => slack.reactions().find((r) => r.timestamp === post.ts));

  const hint = slack.say("hello?");
  expect((await until(() => slack.posts().find((p) => p.thread_ts === hint.ts))).markdown_text).toContain('"@handle"');
  const stray = slack.say("in a thread nobody knows", { thread_ts: "1.000000" });
  expect((await until(() => slack.posts().find((p) => p.thread_ts === "1.000000"))).markdown_text).toContain("isn't connected");
  await until(() => slack.acks.includes(stray.envelope));
}, 30_000);

// #332: a post whose @id: names a session that can't receive is refused whole (#284 S9); the human sees why in the
// Slack thread, both for a new #board post and for a reply in a mapped board thread.
test("a post mentioning an ended @id: is refused, and the refusal reaches the Slack thread", async () => {
  const be = await agent("be");
  const sim = await agent("sim");
  const { id } = await call(sim.c, "whoami");
  await stopSession(sim.c);
  await startBridge();
  await call(be.c, "board_create", { name: "e2e", purpose: "fixtures" });
  const ended = new RegExp(`^⚠️ not posted: ${id} ended at \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z; it held \`sim\`$`);

  const top = slack.say(`#e2e ping @${id}`);
  expect((await until(() => slack.posts().find((p) => p.thread_ts === top.ts))).markdown_text).toMatch(ended);
  await until(() => slack.acks.includes(top.envelope));
  // An id that never existed reads as the org bridge words it (#779): the detail, no bus code.
  const unknown = slack.say("#e2e ping @id:0123456789abz");
  expect((await until(() => slack.posts().find((p) => p.thread_ts === unknown.ts))).markdown_text).toBe("⚠️ not posted: no session id:0123456789abz");

  const root = await call(be.c, "board_post", { board: "e2e", body: "@alex who owns the soak?" });
  const p1 = await until(() => slack.posts().find((p) => p.markdown_text?.includes("who owns the soak")));
  slack.say(`ask @${id}`, { thread_ts: slackTsOf(p1) });
  expect((await until(() => slack.posts().find((p) => p.thread_ts === slackTsOf(p1) && p.markdown_text?.startsWith("⚠️")))).markdown_text).toMatch(ended);

  // Nothing reached the board.
  const thread = await call(be.c, "board_read", { board: "e2e", thread: root.post_id });
  expect(thread.posts.map((p: any) => p.body)).toEqual(["@alex who owns the soak?"]);
  expect((await call(be.c, "board_read", { board: "e2e" })).posts.some((p: any) => p.body.includes("@id:"))).toBe(false);
}, 30_000);

test("only the owner's new messages are relayed; duplicates once; every envelope acked", async () => {
  const be = await agent("be");
  await startBridge();
  const envs = [
    slack.say("@be from someone else", { user: "U0STRANGER" }),
    slack.say("@be from a bot", { extra: { bot_id: "B0OTHER" } }),
    slack.say("@be edited", { extra: { subtype: "message_changed" } }),
    slack.say("@be first", { event_id: "EvSAME" }),
    slack.say("@be first", { event_id: "EvSAME" }),
    slack.say("@be last"),
  ].map((e) => e.envelope);
  await until(() => be.pushes.find((p) => p.content === "last"));
  await until(() => envs.every((e) => slack.acks.includes(e)));
  expect(be.pushes.map((p) => p.content)).toEqual(["first", "last"]);
}, 30_000);

test("a post Slack can't take stays in the outbox and goes out when it can", async () => {
  const be = await agent("be");
  slack.failPosts = 1;
  await startBridge();
  await call(be.c, "dm_send", { to: "alex", body: "eventually" });
  // One 503, then the relay's retry (5s backoff) posts it.
  const ok = await until(() => slack.posts().find((p) => p.markdown_text === "**be** eventually" && slack.postTs.has(p)), 15_000);
  expect(slack.posts().filter((p) => p.markdown_text === "**be** eventually")).toHaveLength(2);
  expect(ok.thread_ts).toBeUndefined();
}, 30_000);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const share = (files: Record<string, any>[]) => ({ extra: { subtype: "file_share", files } });
const firstId = (meta: string) => Number(meta.split(":")[0]);

test("an agent's attachments and text reach Slack as one message, whose thread maps back", async () => {
  const be = await agent("be");
  await startBridge();
  writeFileSync(join(dir, "shot.png"), PNG);
  writeFileSync(join(dir, "notes.md"), "# notes\n");
  const q = await call(be.c, "dm_send", { to: "alex", body: "see attached", attachments: ["shot.png", "notes.md"] });
  const s = await until(() => slack.shares()[0]);
  expect(s).toMatchObject({ channel_id: CHANNEL, blocks: [{ type: "markdown", text: "**be** see attached" }] });
  // Slack ignores username on completeUploadExternal (measured); the name rides in the text.
  expect(s.username).toBeUndefined();
  expect(s.thread_ts).toBeUndefined();
  expect(s.files.map((f: { title: string }) => f.title)).toEqual(["shot.png", "notes.md"]);
  expect(slack.uploaded.get(s.files[0].id)).toEqual(PNG);
  expect(new TextDecoder().decode(slack.uploaded.get(s.files[1].id))).toBe("# notes\n");
  expect(slack.calls.find((c) => c.method === "files.getUploadURLExternal")!.body).toEqual({ filename: "shot.png", length: String(PNG.length) });
  expect(slack.posts()).toEqual([]);

  // Slack's answer doesn't name the message; files.info's shares do, and the thread maps to it.
  slack.say("thanks", { thread_ts: s.ts });
  const got = await until(() => be.pushes.find((p) => p.content === "thanks"));
  expect(got.meta.parent_id).toBe(String(q.message_id));
  // The agent's follow-up with a file lands in that thread.
  await call(be.c, "dm_send", { to: "alex", body: "one more", parent_id: Number(got.meta.message_id), attachments: ["notes.md"] });
  const s2 = await until(() => slack.shares()[1]);
  expect(s2).toMatchObject({ thread_ts: s.ts, blocks: [{ type: "markdown", text: "**be** one more" }] });
}, 30_000);

test("a file Slack refuses still lets the text through with a warning, and goes back to its sender", async () => {
  const be = await agent("be");
  slack.refuseUploads = "file_type_not_allowed";
  await startBridge();
  writeFileSync(join(dir, "shot.png"), PNG);
  const q = await call(be.c, "dm_send", { to: "alex", body: "see attached", attachments: ["shot.png"] });
  const top = await until(() => slack.posts().find((p) => p.markdown_text?.startsWith("**be** see attached")));
  expect(top.markdown_text).toBe("**be** see attached\n\n⚠️ not delivered to Slack: shot.png: file_type_not_allowed");
  expect(slack.shares()).toEqual([]);
  const back = await until(() => be.pushes.find((p) => p.meta.from === "alex"));
  expect(back.meta.parent_id).toBe(String(q.message_id));
  expect(back.content).toBe(`[Slack bridge] Files on your message ${q.message_id} didn't reach Slack, so the human hasn't seen them: shot.png: file_type_not_allowed. The text did reach them.`);
}, 30_000);

test("files the owner shares in Slack ride on the reply or the new conversation", async () => {
  const be = await agent("be");
  await startBridge();
  await call(be.c, "dm_send", { to: "alex", body: "send the log?" });
  const top = await until(() => slack.posts().find((p) => p.markdown_text === "**be** send the log?"));

  // Files only, in the thread: the body names them.
  slack.say("", { thread_ts: slackTsOf(top), ...share([slack.host("run.log", "line 1\nline 2\n")]) });
  const got = await until(() => be.pushes.find((p) => p.meta.attachments));
  expect(got.content).toBe("run.log");
  expect(got.meta.attachments).toMatch(/^\d+:run\.log text\/plain 14B sha256:[0-9a-f]{64}$/);
  const saved = await call(be.c, "attachment_get", { id: firstId(got.meta.attachments), dir });
  expect(readFileSync(saved.path, "utf8")).toBe("line 1\nline 2\n");

  // Top level, and a file the event names only by id (files.info has the rest).
  const m = slack.say("@be the screenshot", share([slack.host("shot.png", PNG, { idOnly: true })]));
  const got2 = await until(() => be.pushes.find((p) => p.content === "the screenshot"));
  expect(got2.meta.attachments).toMatch(/^\d+:shot\.png image\/png 12B sha256:[0-9a-f]{64}$/);
  expect(new Uint8Array(readFileSync((await call(be.c, "attachment_get", { id: firstId(got2.meta.attachments), dir })).path))).toEqual(PNG);
  await until(() => slack.reactions().find((r) => r.timestamp === m.ts));

  // "#board" alone with a file is a whole post.
  await call(be.c, "board_create", { name: "e2e", purpose: "fixtures" });
  await call(be.c, "board_subscribe", { board: "e2e", mode: "push" });
  slack.say("#e2e", share([slack.host("plan.md", "1. ship\n")]));
  const post = await until(() => be.pushes.find((p) => p.meta.board === "e2e"));
  expect(post.content).toBe("plan.md");
  expect(post.meta.attachments).toMatch(/^\d+:plan\.md text\/markdown 8B sha256:[0-9a-f]{64}$/);
}, 30_000);

test("a Slack file that can't come along refuses the whole message, in its thread", async () => {
  const be = await agent("be");
  await startBridge();
  const answer = async (text: string, files: Record<string, any>[]) => {
    const { ts } = slack.say(text, share(files));
    return (await until(() => slack.posts().find((p) => p.thread_ts === ts))).markdown_text as string;
  };
  expect(await answer("@be binary", [slack.host("blob.bin", new Uint8Array([0, 1, 2]))])).toBe(
    "⚠️ not sent: file blob.bin: not an image (PNG, JPEG, GIF, WebP), a PDF, or UTF-8 text",
  );
  expect(await answer("@be big", [slack.host("big.png", PNG, { size: 11 * 1024 * 1024 })])).toBe("⚠️ not sent: file big.png: 11MB exceeds the 10MB limit per file");
  // An app without files:read gets 403 from Slack, or (as Slack once did) its sign-in page, not the file (#626).
  expect(await answer("@be scoped", [slack.host("x.png", PNG, { size: 5 })])).toMatch(/^⚠️ not sent: file x\.png: Slack didn't serve it \(does the app have files:read/);
  expect(await answer("@be denied", [slack.host("y.png", PNG, { forbidden: true })])).toMatch(/^⚠️ not sent: file y\.png: Slack didn't serve it \(does the app have files:read/);
  expect(await answer("@be many", Array.from({ length: 6 }, (_, i) => slack.host(`${i}.md`, "x")))).toBe("⚠️ not sent: at most 5 attachments per message");
  expect(await answer("new #docs specs", [slack.host("a.md", "x")])).toBe('⚠️ not created: files don\'t come along when making a board; make #docs first, then post them with "#docs …"');
  expect(be.pushes).toEqual([]);
}, 30_000);

test("agents learn about the human: instructions, peer_list; digests stay off Slack", async () => {
  const before = await agent("be");
  expect(before.c.getInstructions()).not.toContain("Humans on this bus");
  await startBridge();
  const after = await agent("fe");
  expect(after.c.getInstructions()).toContain('Humans on this bus: "alex"');
  const peers = (await call(after.c, "peer_list")).peers;
  expect(peers.find((p: any) => p.handle === "alex")).toMatchObject({ online: true, human: true });
  expect(peers.find((p: any) => p.handle === "be").human).toBeUndefined();

  // A digest-mode board doesn't reach Slack; a mention on it does.
  await call(before.c, "board_create", { name: "noise", purpose: "chatter" });
  const n = slack.posts().length;
  await call(before.c, "board_post", { board: "noise", body: "chatter" });
  await call(before.c, "board_post", { board: "noise", body: "@alex not chatter" });
  await until(() => slack.posts().find((p) => p.markdown_text?.includes("not chatter")));
  expect(slack.posts().length).toBe(n + 1);
}, 30_000);

test("#announce from Slack reaches every live agent marked human; acks come back to the thread", async () => {
  const be = await agent("be");
  const fe = await agent("fe");
  await startBridge();
  const a = slack.say("#announce shutting down in 30 min");
  const got = await until(() => be.pushes.find((p) => p.content === "shutting down in 30 min"));
  expect(got.meta).toMatchObject({ board: "announce", from: "alex", human: "true" });
  await until(() => fe.pushes.find((p) => p.content === "shutting down in 30 min"));
  await call(be.c, "board_post", { board: "announce", body: "be: ack", parent_id: Number(got.meta.post_id) });
  expect((await until(() => slack.posts().find((p) => p.markdown_text?.includes("be: ack")))).thread_ts).toBe(a.ts);
  // Barrier: a later post in the thread that does reach fe; be's ack, if it
  // were fanned out to fe, is ahead of it in fe's outbox.
  await call(be.c, "board_post", { board: "announce", body: "probe @fe", parent_id: Number(got.meta.post_id) });
  await until(() => fe.pushes.find((p) => p.content === "probe @fe"));
  expect(fe.pushes.some((p) => p.content === "be: ack")).toBe(false);
}, 30_000);

test("the bridge declares its handle the human, and refuses if someone else is declared", async () => {
  await startBridge();
  await bridge!.stop();
  bridge = null;
  writeConfig({ handle: "sam" });
  await expect(startSlackBridge(MCP, env())).rejects.toThrow(/"alex" is the declared human handle/);
}, 30_000);

test("the bridge holds the handle; a second bridge can't start", async () => {
  await startBridge();
  await expect(startSlackBridge(MCP, env())).rejects.toThrow(/another session using that handle/);
}, 30_000);

test("Slack's disconnect warning brings up a new connection", async () => {
  const be = await agent("be");
  await startBridge();
  expect(slack.opens).toBe(1);
  slack.send({ type: "disconnect", reason: "refresh_requested" });
  await until(() => slack.opens === 2);
  await Bun.sleep(200);
  slack.say("@be still here");
  await until(() => be.pushes.find((p) => p.content === "still here"));
}, 30_000);

test("in server mode the bridge refuses to start", async () => {
  writeConfig();
  await expect(startSlackBridge(MCP, { ...env(), GRAYBOARD_TOKEN: "t" })).rejects.toThrow(/local mode only/);
}, 30_000);

test("--mode local starts the bridge on a signed-in machine, with a local child", async () => {
  const be = await agent("be");
  writeConfig();
  // No --mode in the base invocation: only the bridge's own pin keeps the child off the server.
  const bare = { command: process.execPath, args: [CLI, "mcp"] };
  bridge = await startSlackBridge(bare, { ...env(), GRAYBOARD_TOKEN: "t" }, "local");
  slack.say("@be from a signed-in machine");
  await until(() => be.pushes.find((p) => p.content === "from a signed-in machine"));
}, 30_000);

test("a bad app token fails startup instead of hanging, and frees the handle", async () => {
  writeConfig();
  slack.badAppToken = true;
  await expect(startSlackBridge(MCP, env())).rejects.toThrow(/invalid_auth/);
  slack.badAppToken = false;
  await Bun.sleep(300); // the child exits and drops its socket
  await startBridge();
}, 30_000);

test("a config file others can read is refused", async () => {
  writeConfig({}, 0o644);
  await expect(startSlackBridge(MCP, env())).rejects.toThrow(/chmod 600/);
});

function slackTsOf(post: Record<string, any>): string {
  const ts = slack.postTs.get(post);
  if (!ts) throw new Error("post not found");
  return ts;
}

// #1736: the slash command on the local bridge: only its owner, its conversations in the bridge's channel.
test("#1736: /grayboard dm and post send and anchor in the channel; the picker offers bare names; a non-owner gets an empty ack", async () => {
  const be = await agent("be");
  await startBridge();
  const answer = (url: string) => until(() => slack.responses.get(new URL(url).pathname)?.[0]?.text as string | undefined, 5000);
  const ack = (envelope: string) => until(() => slack.acks.includes(envelope) && { payload: slack.ackPayloads.get(envelope) }, 5000);

  const dm = slack.command("dm be rerun the soak");
  expect(await answer(dm.responseUrl)).toBe("sent to be; replies thread in this bridge's channel.");
  const got = await until(() => be.pushes.find((p) => p.content === "rerun the soak"));
  expect(got.meta).toMatchObject({ from: "alex", human: "true" });
  const anchor = await until(() => slack.posts().find((p) => p.text === "→ be: rerun the soak"));
  expect(anchor.channel).toBe(CHANNEL);
  await call(be.c, "dm_send", { to: "alex", body: "on it", parent_id: Number(got.meta.message_id) });
  expect((await until(() => slack.posts().find((p) => p.markdown_text === "**be** on it"))).thread_ts).toBe(slackTsOf(anchor));

  await call(be.c, "board_create", { name: "e2e", purpose: "fixtures" });
  const post = slack.command("post #e2e by command");
  expect(await answer(post.responseUrl)).toBe("posted on #e2e; replies thread in this bridge's channel.");
  await until(() => slack.posts().find((p) => p.text === "→ #e2e: by command"));
  // A purpose is any agent's text: a <url|label> in it is escaped, never the bridge's own link (#1736 audit 5).
  await call(be.c, "board_create", { name: "lure", purpose: "see <https://evil.example|the docs>" });
  const boards = slack.command("boards lu");
  expect((await ack(boards.envelope)).payload).toEqual({ response_type: "ephemeral", text: "Boards you can post to starting with \"lu\":\n• #lure: see &lt;https://evil.example|the docs&gt;" });

  const typed = slack.interact({ type: "block_suggestion", action_id: "to", block_id: "to", value: "be", view: { callback_id: "gb_dm" } });
  expect(((await ack(typed)).payload as { options: unknown[] }).options).toEqual([{ text: { type: "plain_text", text: "be" }, value: "be" }]);

  const pushed = be.pushes.length;
  const stranger = slack.command("dm be not the owner", { user: "U0OTHER" });
  expect((await ack(stranger.envelope)).payload).toBeUndefined();
  const other = slack.command("dm be wrong name", { command: "/other" });
  expect((await ack(other.envelope)).payload).toEqual({ response_type: "ephemeral", text: "this bridge answers /grayboard" });
  await new Promise((r) => setTimeout(r, 200));
  expect(be.pushes.length).toBe(pushed);
}, 30_000);

test("#1736: a mention Slack made of a command's target is refused, and the text's escaping is decoded", async () => {
  const be = await agent("be");
  await startBridge();
  const { responseUrl, envelope } = slack.command("dm <@U0EXAMPLE>.surname hi", { raw: true });
  await until(() => slack.acks.includes(envelope));
  const text = await until(() => (slack.ackPayloads.get(envelope)?.text as string | undefined) ?? slack.responses.get(new URL(responseUrl).pathname)?.[0]?.text, 5000);
  expect(text).toBe("⚠️ not sent: Slack turned that into a Slack mention or channel link; type the handle (or #board) without picking it from Slack's autocomplete (/grayboard dm <handle> <text>)");
  expect(be.pushes).toEqual([]);

  // In the text, Slack's escaping is decoded and a mention reads as @name.
  slack.command("dm be a<b & c");
  expect((await until(() => be.pushes.find((p) => p.content.startsWith("a<b")))).content).toBe("a<b & c");
  slack.command("dm be ask <@U0EXAMPLE|alex> &amp; co", { raw: true });
  expect((await until(() => be.pushes.find((p) => p.content.startsWith("ask")))).content).toBe("ask @alex & co");
}, 30_000);
