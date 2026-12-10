// scripts/slack_measure.ts (#1736 §0) against FakeSlack, with this test as the operator: each instruction is answered
// with what Slack would send, so the W1 run itself isn't the script's first.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headMention } from "../../src/bridge/commands.ts";
import { ackBudget, measure, redact, summary } from "../../scripts/slack_measure.ts";
import { FakeSlack } from "./fake_slack.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("every step runs against a Socket Mode app, and the fixtures carry no Slack ID or member name", async () => {
  const slack = new FakeSlack({ channel: "D0DMCHANNEL1", owner: "U0OWNERID12", channelType: "im" });
  const root = mkdtempSync(join(tmpdir(), "slack-measure-"));
  dirs.push(root);
  const fixtureDir = join(root, "fixtures");
  const said: string[] = [];
  let view: string | undefined;
  try {
    const results = await measure({
      appToken: "xapp-test",
      botToken: "xoxb-test",
      command: "/grayboard",
      steps: ["m1", "m3", "m4", "m2"],
      apiUrl: slack.api,
      runDir: join(root, "run"),
      fixtureDir,
      delays: [10, 40],
      waitMs: 2_000,
      redeliveryMs: 20,
      ask: async (q) => (said.push(`? ${q}`), q.includes("which workspace member") ? "alex" : q.includes("40 ms") ? "operation_timeout" : "y"),
      instruct: (text) => {
        said.push(text);
        const run = /`\/grayboard ([^`]+)`/.exec(text) ?? /run: \/grayboard (.+)$/.exec(text);
        if (run) {
          slack.command(run[1]!, { channel: text.includes("private") ? "G0PRIVATE12" : "D0DMCHANNEL1" });
        } else if (text.includes("send exactly: ")) {
          const typed = text.split("send exactly: ")[1]!.split("  (")[0]!;
          const raw = typed.replace("@alex", "<@U0ALEXID123>");
          slack.say(raw, { extra: { blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: "U0ALEXID123" }, { type: "text", text: raw.split(">")[1] }] }] }] } });
        } else if (text.includes("type one letter")) {
          slack.interact({ type: "block_suggestion", action_id: "pick", value: "a" });
        } else if (text.includes("press Submit")) {
          slack.interact({ type: "view_submission", view: { id: (view ??= "V1") } });
        }
      },
    });

    expect(results.m1!.map((m) => m.received)).toEqual([true, true]);
    expect(results.m4).toEqual({ text: "dm fe a<b & c", escaped: false });
    expect(results.m2!.slash_commands.map((r) => [r.delay, r.accepted])).toEqual([[10, true], [40, false]]);
    expect(results.m2!.view_submission.map((r) => r.seen)).toEqual(["y", "operation_timeout"]);
    expect(results.ackBudgetMs).toBe(0);
    expect(slack.views()[0]!.view.blocks.map((b: any) => b.block_id)).toEqual(["m2_pick", "m2_text"]);
    // The acks carried what each step measures, the view_submission errors on the text block.
    const payloads = [...slack.ackPayloads.values()];
    expect(payloads).toContainEqual({ response_action: "errors", errors: { m2_text: "acked after 40 ms" } });
    expect(payloads).toContainEqual({ options: [{ text: { type: "plain_text", text: "acked after 10 ms" }, value: "d10" }] });
    expect(summary(results)).toContain("M4: text \"dm fe a<b & c\": not escaped");

    expect(readdirSync(fixtureDir).sort()).toEqual(["m3-mangled-command.json", "m3-mangled-message.json", "m3-plain-command.json", "m3-plain-message.json", "m4-command.json"]);
    for (const f of readdirSync(fixtureDir)) {
      const body = readFileSync(join(fixtureDir, f), "utf8");
      expect(body).not.toMatch(/alex|U0ALEXID123|U0OWNERID12|D0DMCHANNEL1/i);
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

test("redaction maps each ID to one stand-in of its kind and replaces the member's name", () => {
  expect(redact({ a: "<@U0123ABCD> hi Alex", b: ["U0123ABCD", "T0TEAM12345"] }, "alex")).toEqual({ a: "<@U0EXAMPLE1> hi name", b: ["U0EXAMPLE1", "T0EXAMPLE2"] });
});
