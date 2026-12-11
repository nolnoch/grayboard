// scripts/slack_measure.ts (#1736 §0) against FakeSlack, with this test as the operator: each instruction is answered
// with what Slack would send, so the W1 run itself isn't the script's first.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headMention } from "../../src/bridge/commands.ts";
import { ackBudget, measure, redact, summary } from "../../scripts/slack_measure.ts";
import { until } from "../support/until.ts";
import { FakeSlack } from "./fake_slack.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The operator at Slack: each instruction gets what Slack would send for it.
function doAt(slack: FakeSlack, text: string) {
  const run = /`\/grayboard ([^`]+)`/.exec(text) ?? /run: \/grayboard (.+)$/.exec(text);
  if (run) {
    // Slack writes a member picked from the autocomplete into a command's text as their username (W1's M3).
    slack.command(run[1]!.replace("@alex", "@alex.smith"), { channel: text.includes("private") ? "G0PRIVATE12" : "D0DMCHANNEL1", userName: "owner.person" });
  } else if (text.includes("send exactly: ")) {
    const typed = text.split("send exactly: ")[1]!.split("  (")[0]!;
    const raw = typed.replace("@alex", "<@U0ALEXID123>");
    slack.say(raw, { extra: { blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: "U0ALEXID123" }, { type: "text", text: raw.split(">")[1] }] }] }] } });
  } else if (text.includes("type one letter")) {
    slack.interact({ type: "block_suggestion", action_id: "pick", value: "a" });
  } else if (text.includes("press Submit")) {
    slack.interact({ type: "view_submission", view: { id: "V1" } });
  }
}

function setup() {
  const slack = new FakeSlack({ channel: "D0DMCHANNEL1", owner: "U0OWNERID12", channelType: "im" });
  slack.names.set("U0ALEXID123", { name: "alex.smith", real_name: "Alex Smithson", display_name: "Alexander" });
  const root = mkdtempSync(join(tmpdir(), "slack-measure-"));
  dirs.push(root);
  const base = { appToken: "xapp-test", botToken: "xoxb-test", command: "/grayboard", apiUrl: slack.api, runDir: join(root, "run"), fixtureDir: join(root, "fixtures"), delays: [10, 40], redeliveryMs: 20 };
  return { slack, root, fixtureDir: base.fixtureDir, base };
}

test("every step runs against a Socket Mode app, and the fixtures carry no Slack ID or member name", async () => {
  const { slack, root, fixtureDir, base } = setup();
  const said: string[] = [];
  try {
    const results = await measure({
      ...base,
      steps: ["m1", "m3", "m4", "m2"],
      waitMs: 2_000,
      ask: async (q) => (said.push(`? ${q}`), q.includes("which workspace member") ? "alex" : q.includes("40 ms") ? "operation_timeout" : "y"),
      instruct: (text) => (said.push(text), doAt(slack, text)),
    });

    expect(results.m1!.map((m) => m.received)).toEqual([true, true]);
    expect(results.m4).toEqual({ text: "dm fe a&lt;b &amp; c", escaped: true });
    expect(results.m2!.slash_commands.map((r) => [r.delay, r.accepted])).toEqual([[10, true], [40, false]]);
    expect(results.m2!.view_submission.map((r) => r.seen)).toEqual(["y", "operation_timeout"]);
    expect(results.ackBudgetMs).toBe(0);
    expect(slack.views()[0]!.view.blocks.map((b: any) => b.block_id)).toEqual(["m2_pick", "m2_text"]);
    // The acks carried what each step measures, the view_submission errors on the text block.
    const payloads = [...slack.ackPayloads.values()];
    expect(payloads).toContainEqual({ response_action: "errors", errors: { m2_text: "acked after 40 ms" } });
    expect(payloads).toContainEqual({ options: [{ text: { type: "plain_text", text: "acked after 10 ms" }, value: "d10" }] });
    expect(summary(results)).toContain("M4: text \"dm fe a&lt;b &amp; c\": entity-escaped");

    expect(readdirSync(fixtureDir).sort()).toEqual(["m3-mangled-command.json", "m3-mangled-message.json", "m3-plain-command.json", "m3-plain-message.json", "m4-command.json"]);
    for (const f of readdirSync(fixtureDir)) {
      const body = readFileSync(join(fixtureDir, f), "utf8");
      // The typed name, the mentioned member's names and the sender's username, none of them in the typed text alone.
      expect(body).not.toMatch(/alex|smith|person|owner|U0ALEXID123|U0OWNERID12|D0DMCHANNEL1/i);
    }
    const mangled = JSON.parse(readFileSync(join(fixtureDir, "m3-mangled-message.json"), "utf8"));
    expect(mangled.text).toBe("<@U0EXAMPLE1>.surname@example.com/lane hello");
    expect(mangled.blocks[0].elements[0].elements[0].user_id).toBe("U0EXAMPLE1");
    expect(headMention(mangled.text, null).ok).toBe(false);
    expect(JSON.parse(readFileSync(join(fixtureDir, "m3-mangled-command.json"), "utf8")).text).toBe("dm @name.surname@example.com/lane hello");
    // The raw frames stay in the run dir, uncommitted.
    expect(readFileSync(join(root, "run", "frames.jsonl"), "utf8")).toContain("U0ALEXID123");
  } finally {
    slack.stop();
  }
}, 30_000);

test("the budget is the longest delay every kind accepted, less the trip back", () => {
  const rows = (ok: number[]) => [1000, 2000, 2500, 3000, 3500].map((delay) => ({ delay, accepted: ok.includes(delay), seen: "", redelivered: 0 }));
  expect(ackBudget({ slash_commands: rows([1000, 2000, 2500, 3000]), block_suggestion: rows([1000, 2000, 2500, 3000, 3500]), view_submission: rows([1000, 2000, 2500, 3000]) })).toBe(2500);
  // A refusal ends the run of accepted delays even if a longer one was accepted after it.
  expect(ackBudget({ slash_commands: rows([1000, 2500]), block_suggestion: rows([1000, 2000]), view_submission: rows([1000, 2000]) })).toBe(500);
});

test("redaction maps each ID to one stand-in of its kind and replaces every name and each word of one", () => {
  expect(redact({ a: "<@U0123ABCD> hi Alex", b: ["U0123ABCD", "T0TEAM12345"] }, ["alex"])).toEqual({ a: "<@U0EXAMPLE1> hi name", b: ["U0EXAMPLE1", "T0EXAMPLE2"] });
  // A username whole, then a two-word name's words wherever they appear alone (W1's command text and mailto).
  expect(redact({ a: "dm @alex.smith Smith.surname@example.com/lane hello" }, ["Alex Smith", "alex.smith"])).toEqual({ a: "dm @name name.surname@example.com/lane hello" });
});

test("a command sent while the script asks the operator is acked in Slack's 3 s, and the step takes the one sent when asked", async () => {
  const { slack, base } = setup();
  try {
    let stray: { envelope: string; ms: number } | undefined;
    const results = await measure({
      ...base,
      steps: ["m3"],
      waitMs: 2_000,
      strayMs: 200,
      ask: async (q) => {
        if (!q.includes("which workspace member")) return "y";
        // Run 1's failure: the command went in while the script sat in a question, and nothing acked it.
        const t0 = Date.now();
        const { envelope } = slack.command("dm @alex early");
        await until(() => slack.ackPayloads.has(envelope), 2_500, "the stray command's ack");
        stray = { envelope, ms: Date.now() - t0 };
        return "alex";
      },
      instruct: (text) => doAt(slack, text),
    });
    expect(stray!.ms).toBeLessThan(3_000);
    expect(slack.ackPayloads.get(stray!.envelope)).toEqual({ response_type: "ephemeral", text: "`/grayboard dm @alex early` arrived while the script wasn't waiting for it; run what the terminal asks for, when it asks." });
    // Each command step took the command run for it, not the stray.
    expect(results.m3!["m3-plain-command"]!.text).toBe("dm @alex.smith hello");
    expect(results.m3!["m3-mangled-command"]!.text).toBe("dm @alex.smith.surname@example.com/lane hello");
  } finally {
    slack.stop();
  }
}, 30_000);

test("a wait that runs out asks the operator: Enter repeats the instruction, and a command sent while asking is taken", async () => {
  const { slack, base } = setup();
  try {
    const said: string[] = [];
    let dmTries = 0;
    const results = await measure({
      ...base,
      steps: ["m1"],
      waitMs: 100,
      ask: (q, signal) => {
        said.push(`? ${q}`);
        // The DM: Enter, then the repeated instruction is acted on.
        if (dmTries === 1) return Promise.resolve("");
        // The private channel: the command arrives while the question is open, which the script then abandons.
        doAt(slack, "`/grayboard m1` in a private channel");
        return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      },
      instruct: (text) => {
        said.push(text);
        if (!text.startsWith("M1:")) return;
        if (text.includes("Messages tab") && ++dmTries === 2) doAt(slack, text);
      },
    });
    expect(results.m1!.map((m) => [m.received, m.channel_id])).toEqual([[true, "D0DMCHANNEL1"], [true, "G0PRIVATE12"]]);
    expect(dmTries).toBe(2);
    const asked = said.filter((s) => s.startsWith("? Nothing arrived in"));
    expect(asked).toHaveLength(2);
    // Only a wait with no envelope at all since connecting points at another app holding the command.
    expect(asked[0]).toContain("if another installed app also has /grayboard");
    expect(asked[1]).not.toContain("another installed app");
    expect(said.find((s) => s.startsWith("M1:"))).toContain("type m1 anyway");
  } finally {
    slack.stop();
  }
}, 30_000);

test("an operator's answer to a wait that ran out is recorded by M1 and stops a step that needs the payload", async () => {
  const { slack, base } = setup();
  try {
    const results = await measure({ ...base, steps: ["m1"], waitMs: 50, ask: async () => "dispatch_failed", instruct: () => {} });
    expect(results.m1!.map((m) => [m.received, m.seen])).toEqual([[false, "dispatch_failed"], [false, "dispatch_failed"]]);
    await expect(measure({ ...base, steps: ["m4"], waitMs: 50, ask: async () => "dispatch_failed", instruct: () => {} })).rejects.toThrow("m4-command: nothing arrived; Slack showed: dispatch_failed");
  } finally {
    slack.stop();
  }
}, 30_000);
