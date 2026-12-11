// The Slack bridges' pickers (#1736 §3): the DM and board modals a command opens, the options a block_suggestion
// answers with, and a submission read back. Pure Block Kit shapes; the relay does the I/O.

/** The DM picker's and the board picker's callback_id. */
export const DM_VIEW = "gb_dm";
export const POST_VIEW = "gb_post";
export type PickerKind = typeof DM_VIEW | typeof POST_VIEW;

// Slack's limits: an option's text and value, options per answer, a plain_text_input's length.
export const OPTION_TEXT_MAX = 75;
export const OPTION_VALUE_MAX = 150;
export const OPTIONS_MAX = 100;
const INPUT_MAX = 3000;

/** A handle option's value when its address is longer than an option value may be: the alias row's id. */
export const ALIAS_VALUE = /^alias:(\d{1,15})$/;

export type Option = { text: { type: "plain_text"; text: string }; value: string };

/** A command envelope's ack that answers in place, seen only by the invoking user. */
export function ephemeralAck(text: string): Record<string, unknown> {
  return { response_type: "ephemeral", text };
}

/** Text cut to `max` characters with an ellipsis in the middle, so both a long scope and the name stay readable. */
export function middleCut(text: string, max = OPTION_TEXT_MAX): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (max - 1 - head)).join("")}`;
}

export function option(text: string, value: string): Option {
  return { text: { type: "plain_text", text: middleCut(text) }, value };
}

/** A handle's option: shown as the relay labels it, valued by its address, or `alias:<id>` when that's too long. */
export function handleOption(row: { id: number; address: string }, label: (address: string) => string): Option {
  return option(label(row.address), row.address.length <= OPTION_VALUE_MAX ? row.address : `alias:${row.id}`);
}

/**
 * The picker modal. `channel` is where answers go (the org bridge's app DM, the local bridge's channel); it rides in
 * private_metadata for the record, and a submission is judged against the bridge's own, never trusted. `initial`
 * preselects a target typed with the command (`dm be`, `post #ops`).
 */
export function pickerView(kind: PickerKind, channel: string, initial?: Option): Record<string, unknown> {
  const dm = kind === DM_VIEW;
  return {
    type: "modal",
    callback_id: kind,
    private_metadata: JSON.stringify({ kind, channel }),
    title: { type: "plain_text", text: dm ? "Message an agent" : "Post on a board" },
    submit: { type: "plain_text", text: dm ? "Send" : "Post" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "to",
        label: { type: "plain_text", text: dm ? "To" : "Board" },
        element: {
          type: "external_select",
          action_id: "to",
          placeholder: { type: "plain_text", text: dm ? "Type 2 letters of a handle" : "Type a board's first letter" },
          // A handle outside the own scope needs 2 characters (§4); a board's one-probe range is bounded at 1.
          min_query_length: dm ? 2 : 1,
          ...(initial ? { initial_option: initial } : {}),
        },
      },
      {
        type: "input",
        block_id: "text",
        label: { type: "plain_text", text: "Message" },
        element: { type: "plain_text_input", action_id: "text", multiline: true, max_length: INPUT_MAX },
      },
    ],
  };
}

export type Submission = { kind: PickerKind; channel: string | null; to: string | null; text: string };

/** A view_submission's picker, metadata channel, chosen value and text; null if the view isn't one of ours. */
export function readSubmission(view: Record<string, any> | undefined): Submission | null {
  const kind = view?.callback_id;
  if (kind !== DM_VIEW && kind !== POST_VIEW) return null;
  let channel: string | null = null;
  try {
    const meta = JSON.parse(String(view!.private_metadata ?? ""));
    if (typeof meta?.channel === "string") channel = meta.channel;
  } catch {}
  const values = view!.state?.values ?? {};
  const to = values.to?.to?.selected_option?.value;
  const text = values.text?.text?.value;
  return { kind, channel, to: typeof to === "string" && to ? to : null, text: typeof text === "string" ? text.trim() : "" };
}
