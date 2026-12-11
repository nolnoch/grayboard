// #1736 §0 M3 and M4: what a real Slack sent, recorded by scripts/slack_measure.ts into tests/fixtures/slack-live/, run
// through the parsers the bridge runs it through. Until the dev test app (W1) has been measured the directory is empty
// and these are skipped; the PR merges only after the fixtures are committed.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { headMention, parseCommand } from "./commands.ts";

const DIR = join(import.meta.dir, "../../tests/fixtures/slack-live");
const load = (name: string): Record<string, any> | null => {
  const path = join(DIR, `${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};

const mangledMessage = load("m3-mangled-message");
const plainMessage = load("m3-plain-message");
const mangledCommand = load("m3-mangled-command");
const plainCommand = load("m3-plain-command");
const m4 = load("m4-command");

describe.skipIf(!mangledMessage || !plainMessage)("M3: a message starting with a mention", () => {
  // W1's operator typed a two-word member name, so Slack's mention ended at the space and the rest of the handle came
  // as an email link: "<@U…> <mailto:…>/lane hello". That is a mention followed by whitespace, which §6 answers as a
  // plain mention. A mention running straight into handle characters ("<@U…>.surname…") wasn't seen live; FakeSlack's
  // shape for it is tested in tests/integration/slack.test.ts. Either way nothing is sent and no handle is guessed.
  test("a handle Slack turned into a mention is refused, nothing guessed", () => {
    const r = headMention(mangledMessage!.text, null, "/grayboard");
    expect(r.ok ? r.text : r.error).toStartWith("⚠️ not sent: a Slack mention doesn't name a grayboard handle");
  });

  test("a plain mention at the head gets the one mention answer", () => {
    const r = headMention(plainMessage!.text, null, "/grayboard");
    expect(r.ok ? r.text : r.error).toStartWith("⚠️ not sent: a Slack mention doesn't name a grayboard handle");
  });
});

describe.skipIf(!mangledCommand || !plainCommand)("M3: a command naming a mention", () => {
  // A command's text is escaped only with the manifest's should_escape, which is false: the typed handle should arrive
  // as typed. If Slack sends a <@U…> instead, the parser refuses it as no handle (tests/integration/slack.test.ts).
  test("the typed handle reaches dm, or a mention is refused as no handle", () => {
    for (const [f, to] of [[mangledCommand!, "name.surname@example.com/lane"], [plainCommand!, "name"]] as const) {
      const r = parseCommand(f.text, "command", f.command);
      if (f.text.includes("<@")) {
        expect(r.ok ? "" : r.error).toContain("isn't a handle");
      } else {
        expect(r).toMatchObject({ ok: true, command: { verb: "dm", text: "hello" } });
        expect(JSON.stringify(r)).toContain(to);
      }
    }
  });
});

// If Slack escapes them, Relay.onCommand decodes the text as fromSlack does for a message (audit item 12), and this
// test runs the fixture through that decoding.
describe.skipIf(!m4)("M4: a command's text with &, < and >", () => {
  test("an agent receives what was typed", () => {
    const r = parseCommand(m4!.text, "command", m4!.command);
    expect(r).toMatchObject({ ok: true, command: { verb: "dm", text: "a<b & c" } });
  });
});
