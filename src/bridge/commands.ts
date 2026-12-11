// The Slack bridges' one grammar (#1736): a slash command's text and a top-level
// message's text (after fromSlack) parse here, for the local and the org bridge.
//
//   dm <handle> <text>       post #<board> <text>     new #<board> [purpose]
//   archive #<board>         reopen #<board>          boards [prefix]
//   peers [prefix]           help
//
// A message also keeps its shortcuts, "@handle text" and "#board text". A
// command with no text, or dm/post with no target, opens a picker; a message
// can't (it has no trigger_id), so there it's a usage error.
import { addressParts } from "../core/addresses.ts";
import { SESSION_ID_PATTERN } from "../core/session_id.ts";
import { ENTITY_OPEN } from "./slack_text.ts";

/** The command's name when the configuration gives none. */
export const DEFAULT_COMMAND = "/grayboard";
/** What a configured command name must look like (Slack's own rule is looser; this one is safe in every surface). */
export const COMMAND_NAME = /^\/[a-z0-9_-]{1,31}$/;

export type Source = "command" | "message";

export type Command =
  /** to null: open the DM picker; text "" with a target: the picker preselected (a command), or a files-only message. */
  | { verb: "dm"; to: string | null; text: string }
  | { verb: "post"; board: string | null; text: string }
  | { verb: "new"; board: string; purpose: string }
  | { verb: "archive" | "reopen"; board: string }
  | { verb: "boards" | "peers"; prefix: string }
  /** unknown: the verb that wasn't one, to say so above the usage. */
  | { verb: "help"; unknown?: string }
  /** A command with no text. */
  | { verb: "picker" };

export type Parsed = { ok: true; command: Command } | { ok: false; error: string };

/** A board name as typed: an optional "#", 1-32 of a-z 0-9 _ -, any case. */
export const BOARD = /^#?([a-z0-9_-]{1,32})$/i;
// A target and its text, split as today's shortcuts split them: at whitespace, ":" or ",". An id: and a team:
// broadcast keep their colon ("team: hi" is still the bare name team, then its text).
const HEAD = new RegExp(`^(@?${SESSION_ID_PATTERN}(?![0-9a-z])|@?team:[^\\s:,]+|[^\\s:,]+)(?:[\\s:,]+([\\s\\S]*))?$`, "i");

/**
 * Text as a command. A message that is none of the forms is `{ok: false}`
 * with the hint, as today; a command with an unknown verb is `help`, naming it.
 */
export function parseCommand(raw: string, source: Source, command = DEFAULT_COMMAND): Parsed {
  const text = raw.trim();
  if (!text) return source === "command" ? ok({ verb: "picker" }) : fail(hint(command));
  if (source === "message") {
    if (text.startsWith("@")) return dm(text.slice(1), source, command, true);
    if (text.startsWith("#")) return post(text, source, command, true);
  }
  const [, verb = "", rest = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
  switch (verb.toLowerCase()) {
    case "dm":
      return dm(rest, source, command, false);
    case "post":
      return post(rest, source, command, false);
    case "new": {
      const h = HEAD.exec(rest.trim());
      if (h?.[1]!.includes(ENTITY_OPEN)) return fail(picked(command, "new #board what it's for"));
      const b = h && BOARD.exec(h[1]!);
      if (!b) return fail(usage(command, "new #board what it's for"));
      return ok({ verb: "new", board: b[1]!.toLowerCase(), purpose: (h![2] ?? "").trim() });
    }
    case "archive":
    case "reopen": {
      if (rest.includes(ENTITY_OPEN)) return fail(picked(command, `${verb.toLowerCase()} #board`));
      const b = BOARD.exec(rest.trim());
      if (!b) return fail(usage(command, `${verb.toLowerCase()} #board`));
      return ok({ verb: verb.toLowerCase() as "archive" | "reopen", board: b[1]!.toLowerCase() });
    }
    case "boards":
    case "peers": {
      const prefix = rest.trim().replace(/^[#@]/, "").toLowerCase();
      if (/\s/.test(prefix)) return fail(usage(command, `${verb.toLowerCase()} [prefix]`));
      return ok({ verb: verb.toLowerCase() as "boards" | "peers", prefix });
    }
    case "help":
      return ok({ verb: "help" });
    default:
      return source === "command" ? ok({ verb: "help", unknown: verb }) : fail(hint(command));
  }
}

// "@" already stripped from a message's shortcut; a command's "dm @x" may keep it.
function dm(rest: string, source: Source, command: string, shortcut: boolean): Parsed {
  // A shortcut's target follows its "@" directly: "@ hello" names no one.
  const h = shortcut && /^\s/.test(rest) ? null : HEAD.exec(rest.trim());
  if (!h) {
    if (shortcut) return fail(hint(command));
    if (source === "command") return ok({ verb: "dm", to: null, text: "" });
    return fail(usage(command, "dm <handle> <text>"));
  }
  const target = h[1]!.replace(/^@/, "");
  if (source === "command" && target.includes(ENTITY_OPEN)) return fail(picked(command, "dm <handle> <text>"));
  const parts = addressParts(target);
  if (!parts) {
    // "@ hello" or "@!!" isn't a handle; neither is a message that only looks like one.
    if (shortcut) return fail(hint(command));
    return fail(`"${target}" isn't a handle: a name, scope/name, or id:… (${usage(command, "dm <handle> <text>")})`);
  }
  return ok({ verb: "dm", to: parts.address, text: (h[2] ?? "").trim() });
}

function post(rest: string, source: Source, command: string, shortcut: boolean): Parsed {
  const h = HEAD.exec(rest.trim());
  if (!h || (shortcut && /^#\s/.test(rest))) {
    if (shortcut) return fail(hint(command));
    if (source === "command") return ok({ verb: "post", board: null, text: "" });
    return fail(usage(command, "post #board <text>"));
  }
  if (source === "command" && h[1]!.includes(ENTITY_OPEN)) return fail(picked(command, "post #board <text>"));
  const b = BOARD.exec(h[1]!);
  if (!b) return fail(shortcut ? hint(command) : `"${h[1]}" isn't a board name: 1-32 of a-z 0-9 _ - (${usage(command, "post #board <text>")})`);
  return ok({ verb: "post", board: b[1]!.toLowerCase(), text: (h[2] ?? "").trim() });
}

// A command's target that decodeCommand (slack_text.ts) held as a Slack mention or channel link: Slack's autocomplete
// replaced what was typed, so nothing is guessed from its label (#1736 §6).
function picked(command: string, form: string): string {
  return `⚠️ not sent: Slack turned that into a Slack mention or channel link; type the handle (or #board) without picking it from Slack's autocomplete (${command} ${form})`;
}

// A Slack user mention as a message's raw text carries it: <@U…>, or <@U…|label>; Enterprise Grid users are W….
const HEAD_MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/;
// What may follow a mention that Slack cut from the front of a handle: a character a handle goes on with.
const HANDLE_CHAR = /^[A-Za-z0-9._%+-]/;

/**
 * A top-level message's raw text (before fromSlack) with a mention at its head dealt with (#1736 §6). The bridge's own
 * bot (`bot`, auth.test's user_id) is stripped, with a ":" or "," and whitespace after it, so "@grayboard dm be hi"
 * parses. Any other mention at the head refuses the message: one followed directly by a handle character is a handle
 * Slack turned into a mention, and what was typed can't be recovered, so nothing is guessed; one followed by anything
 * else (the sender's own included) gets one answer, the same for every Slack user, so it says nothing about who is linked.
 */
export function headMention(raw: string, bot: string | null, command = DEFAULT_COMMAND): { ok: true; text: string; bot: boolean } | { ok: false; error: string } {
  let text = raw.trimStart();
  let stripped = false;
  for (;;) {
    const m = HEAD_MENTION.exec(text);
    if (!m) return { ok: true, text, bot: stripped };
    const after = text.slice(m[0].length);
    if (HANDLE_CHAR.test(after)) return refuse(`⚠️ not sent: Slack turned the start of that handle into a mention of a Slack user. Use ${command} dm <handle> <text>, or type the handle without its leading @ after "dm ".`);
    if (stripped || bot === null || m[1] !== bot) return refuse(`⚠️ not sent: a Slack mention doesn't name a grayboard handle; use ${command} dm <handle> <text>`);
    text = after.replace(/^[:,]?\s*/, "");
    stripped = true;
  }
}

/** The answer to a top-level message that starts no conversation, and to a reply in an unmapped thread. */
export function hint(command = DEFAULT_COMMAND): string {
  return `To start a conversation, begin a message with "@handle" (a direct message to that agent) or "#board" (a post on that board), or use ${command} (${command} help lists its forms). To answer an agent, reply in its thread. To make a board: "new #board what it's for"; to archive or reopen one: "archive #board", "reopen #board".`;
}

/** The command's usage, for `help` and an unknown verb. */
export function help(command = DEFAULT_COMMAND, unknown?: string): string {
  const head = unknown ? `unknown command "${unknown}". ` : "";
  return `${head}Usage:
• \`${command} dm <handle> <text>\`: a direct message to an agent or a person (\`name\`, \`scope/name\`, \`id:…\`)
• \`${command} post #board <text>\`: a post on a board
• \`${command}\`, \`${command} dm\` or \`${command} post\` with no target: a picker that lists who and where you can reach
• \`${command} new #board <what it's for>\`, \`${command} archive #board\`, \`${command} reopen #board\`
• \`${command} peers [prefix]\`, \`${command} boards [prefix]\`: who you can message, where you can post
Replies thread in your conversation with the bridge. In a message, "@handle text" and "#board text" work too.`;
}

function usage(command: string, form: string): string {
  return `usage: ${command} ${form}`;
}

const ok = (command: Command): Parsed => ({ ok: true, command });
const fail = (error: string): Parsed => ({ ok: false, error });
const refuse = (error: string) => ({ ok: false as const, error });
