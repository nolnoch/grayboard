// #1736 §0 M3 and M4: what a real Slack sent, recorded by scripts/slack_measure.ts into tests/fixtures/slack-live/, run
// through the parsers the bridge runs it through. W1 measured them on the dev test app with should_escape: false.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { headMention, parseCommand } from "./commands.ts";
import { decodeCommand } from "./slack_text.ts";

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
  // Measured with the manifest's should_escape: false, which W1's app then had. Slack wrote the member picked from its
  // autocomplete into the text as plain "@<slack username>", indistinguishable from a typed handle: "dm @name…" parses
  // as a DM to the Slack username, which may be another agent's handle. That silent misdelivery is why the manifest
  // is now should_escape: true, under which the pick arrives as <@U…|…> and the parser refuses it (slack_text.test.ts;
  // the escaped shape rests on Slack's docs, and #1738's pre-merge live check).
  test("unescaped, a picked member reads as a typed handle: the hazard should_escape: true removes", () => {
    for (const f of [mangledCommand!, plainCommand!]) {
      expect(f.text).not.toContain("<@");
      const r = parseCommand(decodeCommand(f.text).text, "command", f.command);
      expect(r).toMatchObject({ ok: true, command: { verb: "dm", to: "name" } });
    }
  });
});

// Measured unescaped too. Through the decoding Relay.onCommand applies, unescaped text a mention didn't touch still
// reads as typed; escaped text is covered in slack_text.test.ts.
describe.skipIf(!m4)("M4: a command's text with &, < and >", () => {
  test("an agent receives what was typed", () => {
    const r = parseCommand(decodeCommand(m4!.text).text, "command", m4!.command);
    expect(r).toMatchObject({ ok: true, command: { verb: "dm", text: "a<b & c" } });
  });
});
