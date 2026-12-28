import { expect, test } from "bun:test";
import { parseCommand } from "./commands.ts";
import { decodeCommand, fromSlack } from "./slack_text.ts";

test("fromSlack unwraps links and unescapes entities", () => {
  expect(fromSlack("a &lt;b&gt; &amp; c")).toBe("a <b> & c");
  expect(fromSlack("see <https://x.dev/a|the doc> and <https://x.dev/b>")).toBe("see the doc (https://x.dev/a) and https://x.dev/b");
  expect(fromSlack("<https://x.dev|https://x.dev>")).toBe("https://x.dev");
  expect(fromSlack("<#C123|e2e> status")).toBe("#e2e status");
  expect(fromSlack("<mailto:a@b.co|a@b.co>")).toBe("a@b.co");
  expect(fromSlack("<!here> ping")).toBe("@here ping");
  expect(fromSlack("@be plain")).toBe("@be plain");
});

// A command's text as Slack sends it with should_escape: true (#1736 §6), decoded and parsed as Relay.onCommand does.
const command = (raw: string) => {
  const { text, restore } = decodeCommand(raw);
  const r = parseCommand(text, "command", "/gb");
  return { r, restore };
};

test("decodeCommand: escaped text reads as typed, an email link as its address", () => {
  expect(decodeCommand("dm fe a&lt;b &amp; c &gt; d").text).toBe("dm fe a<b & c > d");
  expect(decodeCommand("dm <mailto:alice@example.com|alice@example.com>/be hi").text).toBe("dm alice@example.com/be hi");
  expect(decodeCommand("dm be see <https://x.dev/a|the doc>").text).toBe("dm be see the doc (https://x.dev/a)");
  expect(command("dm <mailto:alice@example.com|alice@example.com>/be hi").r).toEqual({ ok: true, command: { verb: "dm", to: "alice@example.com/be", text: "hi" } });
  // What was typed as an entity stays text: Slack escaped its brackets, so it isn't one.
  expect(decodeCommand("dm be &lt;@U0EXAMPLE1&gt;").text).toBe("dm be <@U0EXAMPLE1>");
});

test("decodeCommand: a mention or channel link Slack made is held, and restored as @name/#name", () => {
  const { text, restore } = decodeCommand("dm be ask <@U0EXAMPLE1|alex> in <#C0EXAMPLE1|ops> &amp; <!here>, or <@W0EXAMPLE2>");
  expect(text).not.toContain("<");
  expect(restore(text)).toBe("dm be ask @alex in #ops & @here, or @W0EXAMPLE2");
  // A marker the decoding didn't make is left alone.
  expect(decodeCommand("x").restore("9")).toBe("9");
});

test("a mention as a dm target, or a channel link as a board, is refused, nothing guessed", () => {
  const refused = (raw: string) => {
    const { r } = command(raw);
    return r.ok ? JSON.stringify(r.command) : r.error;
  };
  for (const raw of ["dm <@U0EXAMPLE1|alex> hi", "dm <@U0EXAMPLE1> hi", "dm <@U0EXAMPLE1>.surname hi", "dm @<@U0EXAMPLE1|alex> hi", "dm <!here> hi"]) {
    expect(refused(raw)).toBe("⚠️ not sent: Slack turned that into a Slack mention or channel link; type the handle (or #board) without picking it from Slack's autocomplete (/gb dm <handle> <text>)");
  }
  expect(refused("post <#C0EXAMPLE1|e2e> hi")).toEndWith("(/gb post #board <text>)");
  expect(refused("post <#C0EXAMPLE1|e2e> hi")).toStartWith("⚠️ not sent: Slack turned that into");
  expect(refused("new <#C0EXAMPLE1|e2e> fixtures")).toStartWith("⚠️ not sent: Slack turned that into");
  expect(refused("archive <#C0EXAMPLE1|e2e>")).toStartWith("⚠️ not sent: Slack turned that into");
  expect(refused("reopen <#C0EXAMPLE1>")).toStartWith("⚠️ not sent: Slack turned that into");
});

test("a mention inside the text comes back as @name", () => {
  const { r, restore } = command("dm be ping <@U0EXAMPLE1|alex> about <#C0EXAMPLE1|ops>");
  expect(r.ok && r.command.verb === "dm" && restore(r.command.text)).toBe("ping @alex about #ops");
  const n = command("new #e2e for <@U0EXAMPLE1|alex>");
  expect(n.r.ok && n.r.command.verb === "new" && n.restore(n.r.command.purpose)).toBe("for @alex");
});
