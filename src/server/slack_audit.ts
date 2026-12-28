// The org bridge's audit rows for slash commands and modal submissions (#1736 §8). Each detail is a closed type, not a
// free record, so no field can carry message text: that lives in the DM or post the command made. The bus calls a
// command makes (dm_send, board_post, board_create) write their own rows and policy decisions, from the user's human
// session, as they always have; suggestion queries are reads and write none, as peer_list doesn't.
import type { Command } from "../bridge/commands.ts";
import { writeAudit } from "./audit.ts";
import type { Repo } from "./db.ts";
import type { Read } from "./store/tx.ts";

/** How a command or submission ended: a send accepted or refused, a Slack call that failed, or an answer in the ack. */
export type CommandOutcome = "sent" | "refused" | "failed" | "answered";

export type CommandAudit = {
  verb: Command["verb"];
  /**
   * The handle or board: as resolved when the send was accepted; on a refusal, as typed, never an address resolved from
   * an `alias:` id or a hidden handle (#348).
   */
  target?: string;
  outcome: CommandOutcome;
  /** A refusal's code, or a views.open failure's Slack error code. */
  code?: string;
  slack_user: string;
  channel_type: string;
};

/** A modal's submission: the command's fields and which modal. */
export type SubmissionAudit = CommandAudit & { callback_id: "gb_dm" | "gb_post" };

/** One row per command envelope from a linked user, `email` its actor. */
export function auditCommand(repo: Repo, h: Read, email: string, d: CommandAudit): void {
  writeAudit(repo, h, "slack.command", email, d.target ?? null, d);
}

/** One row per submission. */
export function auditSubmission(repo: Repo, h: Read, email: string, d: SubmissionAudit): void {
  writeAudit(repo, h, "slack.view_submitted", email, d.target ?? null, d);
}

/** A command from a Slack user with no link: no actor, the Slack user its target. */
export function auditUnlinked(repo: Repo, h: Read, slackUser: string): void {
  writeAudit(repo, h, "slack.command_unlinked", null, slackUser, { slack_user: slackUser });
}

/** An envelope for a command other than the configured one: the manifest and the config disagree (§1). */
export function auditMismatch(repo: Repo, h: Read, command: string, slackUser: string): void {
  writeAudit(repo, h, "slack.command_mismatch", null, slackUser, { command, slack_user: slackUser });
}
