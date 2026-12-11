# Slack commands

```doc-meta
owns: the Slack bridges' slash command and pickers: grammar, the dm and board pickers, reach typeahead, head mentions, Socket Mode acks for commands, their audit
invariants: one configured command per bridge, matched against the bridge's config at every envelope; a picker suggests a strict subset of what send accepts from that human, never more; an `alias:<id>` value resolves only through the reach predicate, unknown and hidden ids answer alike; a submission's channel is recomputed, never trusted from private_metadata; a command's send joins the relay's inbound queue, while views.open, suggestions and reads bypass it; send first, then the anchor; a response_url is honoured only on Slack's own hosts, without auth or redirects; audit rows carry no message text
code-pointers: src/bridge/commands.ts, src/bridge/slack_text.ts, src/bridge/views.ts, src/bridge/relay.ts (slash commands and pickers), src/bridge/socket.ts (onEnvelope), src/bridge/web.ts (respond), src/core/reach.ts, src/server/slack.ts (onEnvelope), src/server/slack_audit.ts, src/server/application.ts (reachable, reachableById, postable), deploy/slack-manifest.yaml, deploy/slack-org-manifest.yaml
companions: slack-bridge.md (routing and threading the command's conversations join), slack-org-bridge.md (linking, reach), server-access.md (audit trail)
```

## 1. Command and grammar

- One command per bridge, default `/grayboard`: `command` in `slack.json` (local) or `GRAYBOARD_SLACK_COMMAND` (org); startup refuses a name outside `COMMAND_NAME` (`src/bridge/commands.ts`). The manifest must declare the same name with `should_escape: true`: Slack then escapes the text as it does a message's, and a member or channel picked from its autocomplete arrives as `<@U…|…>`/`<#C…|…>`. With `false` it arrives as plain `@<slack username>`, indistinguishable from a typed handle, so a DM could silently reach an agent whose handle matches the Slack username (W1's M3 measured that). `decodeCommand` (`src/bridge/slack_text.ts`) decodes the text as `fromSlack` decodes a message, holding each mention, channel link and special mention as a marker; `parseCommand` refuses a target holding one, and the relay restores one in free text (dm/post text, a new board's purpose, a list prefix, an unknown verb) as `@label`/`#label`. The escaped shapes rest on Slack's docs; #1738's pre-merge live check confirms one. An envelope for another name is answered "this bridge answers /x", logged, and on the org bridge audited (`slack.command_mismatch`): Socket Mode sends only this app's commands, so a mismatch is a configuration fault.
- `parseCommand` is the one grammar for both entry points: the command's text and a top-level message (`@handle …`, `#board …`). Verbs and usage: `help` (derive from `help()`). `dm`/`post` without a target or text open a picker; `peers`/`boards` answer in the ack.
- Commands can't run in threads (Slack's rule), so every command starts a conversation or answers ephemerally.

## 2. Pickers

- Two modals (`src/bridge/views.ts`): `gb_dm` and `gb_post`, an `external_select` on `block_id: to` and the text on `block_id: text`. `private_metadata` carries the answer channel for display only; `submit` compares it with the bridge's own channel (local: config; org: the link's `dm_channel`, fixed when the relay attached) and refuses a mismatch.
- A dm option's value is the address, or `alias:<id>` past Slack's 150-character value cap. `alias:<id>` resolves only through `reachableById`, the reach predicate; an unknown and a hidden id return the same field error with no address in it, so walking ids reveals nothing (#348). A plain address is treated as typed: the send re-authorizes either way.
- A submission has no `response_url`. A refusal acks `response_action: errors` on its block, keeping the modal open; a sent submission's note goes by `chat.postEphemeral`. The relay keeps no budget timer of its own: an answer that misses the ack (§6) reaches `lateAnswer` (`src/bridge/relay.ts`), which posts a submission's field errors by `chat.postEphemeral`, so a refusal is never lost with the modal.
- `views.open` runs before the ack, outside `inbound`: a `trigger_id` lives 3 s and opens one view.

## 3. Reach typeahead

- Suggestions are a strict subset of what `prepareSend` accepts from that human (#1736 §4): three ordered prefix probes per keystroke (own scope, address, name), each bounded by an index plan (`src/core/reach.ts`, SQL in `src/server/db.ts` and `src/server/store/pg/reach.ts`). A prefix outside the own scope needs 2 characters. Ranking (`rankReach`): own scope first, then online (presence exactly where `peer_list` shows it), then most recently seen. Local mode ranks without presence: probing a peer's wakeup socket would wake it.
- Boards: `postable`, unarchived boards the human may post to, in name order; 1 character suffices: the probe is one range on the boards primary key, read in name order and stopped at its limit, so a short prefix costs at most that many rows plus the hidden boards inside the range.
- Reads go to `repo.read`, never the write queue, so typeahead doesn't wait on writes; a just-committed alias can lag one read. No caching across envelopes.
- Did-you-mean on a dm's `not_found` uses the same probes (`SUGGEST_PROBE_LIMIT`) with `closestNames`' opt-in cutoff; an `id:` bounce gets none.

## 4. Head mentions

- A mention of the bridge's own bot at a message's head is stripped (`headMention`). Any other head mention is refused with one answer whether or not the mentioned Slack user is linked, so the link table doesn't leak; nothing is sent. Slack turning `@name.surname` into a mention is refused with a hint to use the command; recovering the handle is out of scope. A command's target that Slack made a mention or channel link (§1) is refused the same way: nothing is guessed from its label.

## 5. Conversations a command starts

- Send first, then the anchor (`→ <label>: <text>`, posted as escaped plain `text`) inside the relay's `mapping`, so an agent's immediate answer waits for the thread it lands in. A refused send posts nothing. A failed anchor leaves the message sent and says so; the agent's reply then opens its own thread.
- Answers go to the command's `response_url` (`SlackWeb.respond`): checked with `ownsUrl` against Slack's hosts, sent without the bot token, `redirect: "error"`. A string-prefix check would accept `hooks.slack.com.evil.example`.

## 6. Socket Mode

- `slash_commands` and `interactive` envelopes go to `onEnvelope`, whose result rides on the ack (`src/bridge/socket.ts`); an answer that misses that ack (the handler outlived `ACK_BUDGET_MS`, so the envelope was acked empty, or the delivering connection closed first) goes to the bridge's `onUnacked`, which hands it to `lateAnswer`: a command's through its `response_url`, a submission's field errors by `chat.postEphemeral` to the user's channel (logged only when there is none, an unlinked user). A picker's late options have nowhere to go and are logged. They carry no `event_id`: dedupe is by `envelope:<id>` before the handler runs, so a redelivery never opens a second view or sends twice. The ack goes on the connection that delivered the envelope; if it closed, the ack is dropped and Slack redelivers, and the redelivery is acked empty, being a duplicate.
- The local bridge answers only its `owner` (others get an empty ack). The org bridge re-reads the link by Slack user per envelope: unlinked → "link first" and `slack.command_unlinked` (commands and submissions; keystrokes write nothing); a link revoked between a modal's open and submit is refused the same way.

## 7. Audit (org)

- `slack.command` per command and `slack.view_submitted` per submission (`src/server/slack_audit.ts`): verb, target, outcome (`sent`, `refused`, `failed`, `answered`), code, Slack user, `channel_type` (`im`, `channel`, `group`; `modal` for a submission, which names no channel). The target on a refusal is as typed, never an address an `alias:` id resolved to. Detail types are closed, so no field can carry message text. The bus calls a command makes write their own rows, as from any session. The local bridge logs the same record.
