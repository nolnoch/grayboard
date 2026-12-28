// Slack's text as plain text, for the Slack bridges (#1736): a message event's
// text, and a slash command's text, which the manifest's should_escape: true
// makes Slack escape the same way.

/** Slack message text as plain text: links unwrapped, entities unescaped. */
export function fromSlack(s: string): string {
  return s
    .replace(/<([^<>|]+)\|([^<>]*)>/g, (_, target: string, label: string) => {
      if (target.startsWith("#C") || target.startsWith("#G")) return `#${label}`;
      if (target.startsWith("@") || target.startsWith("!")) return `@${label}`;
      if (target.startsWith("mailto:")) return label || target.slice(7);
      return !label || label === target ? target : `${label} (${target})`;
    })
    .replace(/<([^<>]+)>/g, (_, t: string) => (t.startsWith("mailto:") ? t.slice(7) : t.startsWith("!") ? `@${t.slice(1)}` : t))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Brackets a held Slack entity in decodeCommand's text; private-use characters, so nothing typed collides in practice. */
export const ENTITY_OPEN = "";
const ENTITY_CLOSE = "";
const ENTITY = /<[@#!][^<>]*>/g;
const MARKER = /(\d+)/g;

/**
 * A slash command's escaped text, decoded for parsing. Each Slack mention, channel link or special mention
 * (`<@U…|name>`, `<#C…|name>`, `<!here>`) becomes a marker, so the parser can refuse one where a handle or board
 * belongs: Slack picked it from its autocomplete, and what was typed can't be recovered. Everything else is decoded as
 * fromSlack decodes a message (an email link back to the address, `<url|text>`, `&amp; &lt; &gt;`). `restore` turns
 * the markers in a parsed field back into `@label`/`#label` for the text an agent reads.
 */
export function decodeCommand(raw: string): { text: string; restore: (s: string) => string } {
  const held: string[] = [];
  const text = fromSlack(raw.replace(ENTITY, (e) => `${ENTITY_OPEN}${held.push(e) - 1}${ENTITY_CLOSE}`));
  const restore = (s: string) => s.replace(MARKER, (m, i: string) => (held[Number(i)] === undefined ? m : fromSlack(held[Number(i)]!)));
  return { text, restore };
}
