import { describe, expect, test } from "bun:test";
import { COMMAND_NAME, headMention, help, hint, parseCommand, type Parsed } from "./commands.ts";

const cmd = (t: string) => parseCommand(t, "command", "/gb");
const msg = (t: string) => parseCommand(t, "message", "/gb");
const value = (p: Parsed) => (p.ok ? p.command : { error: p.error });

describe("parseCommand (#1736)", () => {
  test("dm: every address form the bus accepts, from both entry points", () => {
    for (const parse of [cmd, msg]) {
      expect(value(parse("dm alpha hello there"))).toEqual({ verb: "dm", to: "alpha", text: "hello there" });
      expect(value(parse("DM You@Example.com/Lane: hi"))).toEqual({ verb: "dm", to: "you@example.com/lane", text: "hi" });
      expect(value(parse("dm ops/deploy, go"))).toEqual({ verb: "dm", to: "ops/deploy", text: "go" });
      expect(value(parse("dm id:0123456789abc ping"))).toEqual({ verb: "dm", to: "id:0123456789abc", text: "ping" });
      expect(value(parse("dm id:0123456789abc:ping"))).toEqual({ verb: "dm", to: "id:0123456789abc", text: "ping" });
      expect(value(parse("dm human line one\nline two"))).toEqual({ verb: "dm", to: "human", text: "line one\nline two" });
      expect(value(parse("dm @alpha hi"))).toEqual({ verb: "dm", to: "alpha", text: "hi" });
      expect(value(parse("dm team:eng hello all"))).toEqual({ verb: "dm", to: "team:eng", text: "hello all" });
      expect(value(parse("dm Team:Eng:hello"))).toEqual({ verb: "dm", to: "team:eng", text: "hello" });
      expect(value(parse("dm team: hello"))).toEqual({ verb: "dm", to: "team", text: "hello" });
    }
  });

  test("a message keeps its shortcuts", () => {
    expect(value(msg("@alpha hello"))).toEqual({ verb: "dm", to: "alpha", text: "hello" });
    expect(value(msg("@alpha:hello"))).toEqual({ verb: "dm", to: "alpha", text: "hello" });
    expect(value(msg("@team:eng standup in 5"))).toEqual({ verb: "dm", to: "team:eng", text: "standup in 5" });
    expect(value(msg("@you@example.com/lane hi"))).toEqual({ verb: "dm", to: "you@example.com/lane", text: "hi" });
    expect(value(msg("#Release ship it"))).toEqual({ verb: "post", board: "release", text: "ship it" });
    // Files-only: the target alone, text empty; the relay decides with the files.
    expect(value(msg("@alpha"))).toEqual({ verb: "dm", to: "alpha", text: "" });
    expect(value(msg("#release"))).toEqual({ verb: "post", board: "release", text: "" });
  });

  test("post, with # optional", () => {
    for (const parse of [cmd, msg]) {
      expect(value(parse("post #release ship it"))).toEqual({ verb: "post", board: "release", text: "ship it" });
      expect(value(parse("post release ship it"))).toEqual({ verb: "post", board: "release", text: "ship it" });
    }
    expect(value(cmd("post #bad.name hi"))).toEqual({ error: expect.stringContaining("isn't a board name") });
  });

  test("a command with no target opens a picker; a message can't", () => {
    expect(value(cmd(""))).toEqual({ verb: "picker" });
    expect(value(cmd("   "))).toEqual({ verb: "picker" });
    expect(value(cmd("dm"))).toEqual({ verb: "dm", to: null, text: "" });
    expect(value(cmd("post"))).toEqual({ verb: "post", board: null, text: "" });
    expect(value(cmd("dm alpha"))).toEqual({ verb: "dm", to: "alpha", text: "" });
    expect(value(msg("dm"))).toEqual({ error: "usage: /gb dm <handle> <text>" });
    expect(value(msg("post"))).toEqual({ error: "usage: /gb post #board <text>" });
    expect(value(msg(""))).toEqual({ error: hint("/gb") });
  });

  test("new, archive and reopen", () => {
    for (const parse of [cmd, msg]) {
      expect(value(parse("new #ops release timing"))).toEqual({ verb: "new", board: "ops", purpose: "release timing" });
      expect(value(parse("new #ops"))).toEqual({ verb: "new", board: "ops", purpose: "" });
      expect(value(parse("archive #ops"))).toEqual({ verb: "archive", board: "ops" });
      expect(value(parse("Reopen ops"))).toEqual({ verb: "reopen", board: "ops" });
      expect(value(parse("new"))).toEqual({ error: "usage: /gb new #board what it's for" });
      expect(value(parse("archive #ops now"))).toEqual({ error: "usage: /gb archive #board" });
    }
  });

  test("boards and peers take an optional prefix", () => {
    expect(value(cmd("boards"))).toEqual({ verb: "boards", prefix: "" });
    expect(value(cmd("boards #Rel"))).toEqual({ verb: "boards", prefix: "rel" });
    expect(value(msg("peers @Al"))).toEqual({ verb: "peers", prefix: "al" });
    expect(value(cmd("peers a b"))).toEqual({ error: "usage: /gb peers [prefix]" });
  });

  test("help, and an unknown verb", () => {
    expect(value(cmd("help"))).toEqual({ verb: "help" });
    expect(value(msg("help"))).toEqual({ verb: "help" });
    expect(value(cmd("frobnicate x"))).toEqual({ verb: "help", unknown: "frobnicate" });
    expect(help("/gb", "frobnicate")).toStartWith('unknown command "frobnicate". Usage:');
  });

  test("a message that is no form gets the hint; a bare handle without @ is not a DM", () => {
    expect(value(msg("alpha hello"))).toEqual({ error: hint("/gb") });
    expect(value(msg("hello there"))).toEqual({ error: hint("/gb") });
    expect(value(msg("@ hello"))).toEqual({ error: hint("/gb") });
    expect(value(cmd("dm bad!name hi"))).toEqual({ error: expect.stringContaining(`"bad!name" isn't a handle`) });
  });

  test("the hint and the help name the configured command", () => {
    expect(hint("/gb")).toContain("/gb help");
    expect(help("/gb")).toContain("`/gb dm <handle> <text>`");
  });

  test("the configured name's rule", () => {
    for (const ok of ["/grayboard", "/gb", "/a_b-c9"]) expect(COMMAND_NAME.test(ok)).toBe(true);
    for (const bad of ["grayboard", "/", "/GB", "/has space", `/${"x".repeat(32)}`]) expect(COMMAND_NAME.test(bad)).toBe(false);
  });
});

// #1736 §6: a mention at a message's head, in the raw <@U…> shape Slack's docs give (M3 confirms it live).
describe("headMention", () => {
  const head = (raw: string) => headMention(raw, "UBOT", "/gb");
  const MANGLED = '⚠️ not sent: Slack turned the start of that handle into a mention of a Slack user. Use /gb dm <handle> <text>, or type the handle without its leading @ after "dm ".';
  const MENTION = "⚠️ not sent: a Slack mention doesn't name a grayboard handle; use /gb dm <handle> <text>";

  test("no mention at the head leaves the text alone, a mention later in it included", () => {
    expect(head("dm be hi <@U0ALICE>")).toEqual({ ok: true, text: "dm be hi <@U0ALICE>", bot: false });
    expect(head("@be hi")).toEqual({ ok: true, text: "@be hi", bot: false });
  });

  test("the bridge's own bot is stripped, with a colon or comma and the space after it", () => {
    for (const raw of ["<@UBOT> dm be hi", "<@UBOT>: dm be hi", "<@UBOT>, dm be hi", "  <@UBOT|grayboard>   dm be hi"]) {
      expect(head(raw)).toEqual({ ok: true, text: "dm be hi", bot: true });
    }
    expect(head("<@UBOT>")).toEqual({ ok: true, text: "", bot: true });
    // Without a known bot, its mention is like anyone's.
    expect(headMention("<@UBOT> dm be hi", null, "/gb")).toEqual({ ok: false, error: MENTION });
  });

  test("a mention running straight into a handle is a mangled handle, nothing guessed; the bot's too", () => {
    expect(head("<@U0EXAMPLE>.surname@example.com/lane hello")).toEqual({ ok: false, error: MANGLED });
    expect(head("<@W0GRID|name>-2 hi")).toEqual({ ok: false, error: MANGLED });
    expect(head("<@UBOT>-agent hi")).toEqual({ ok: false, error: MANGLED });
    expect(head("<@UBOT> <@U0EXAMPLE>.surname@example.com hi")).toEqual({ ok: false, error: MANGLED });
  });

  test("any other mention at the head gets one answer, whoever it names", () => {
    for (const raw of ["<@U0ALICE> hi", "<@U0BOB>: hi", "<@W0GRID>, hi", "<@U0ALICE>", "<@UBOT> <@U0ALICE> hi", "<@UBOT> <@UBOT> hi"]) {
      expect(head(raw)).toEqual({ ok: false, error: MENTION });
    }
  });
});
