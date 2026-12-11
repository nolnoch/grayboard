// #1736 §8: the org bridge's command and submission rows, as they land in access_log.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { accessAudits } from "../../tests/support/audit.ts";
import { TestServer } from "../../tests/support/server.ts";
import { auditCommand, auditMismatch, auditSubmission, auditUnlinked } from "./slack_audit.ts";

let srv: TestServer;
beforeEach(async () => { srv = await TestServer.open(); });
afterEach(async () => { await srv.stop(); });

test("each action's row: its actor, its target, and a detail with no message text", async () => {
  const repo = srv.app.repo;
  auditCommand(repo, repo.read, "alice@example.com", { verb: "dm", target: "be", outcome: "sent", slack_user: "U0ALICE", channel_type: "im" });
  auditCommand(repo, repo.read, "alice@example.com", { verb: "help", outcome: "answered", slack_user: "U0ALICE", channel_type: "channel" });
  auditSubmission(repo, repo.read, "alice@example.com", { verb: "dm", target: "eng/fe", outcome: "refused", code: "not_found", slack_user: "U0ALICE", channel_type: "im", callback_id: "gb_dm" });
  auditUnlinked(repo, repo.read, "U0BOB");
  auditMismatch(repo, repo.read, "/other", "U0ALICE");
  // Each write is its own fire-and-forget transaction; on Postgres's several writers two can commit in either order.
  const commands = (await accessAudits(srv, "slack.command")).sort((a, b) => String(a.detail.verb).localeCompare(String(b.detail.verb)));
  expect(commands).toMatchObject([
    { actor: "alice@example.com", target: "be", detail: { verb: "dm", target: "be", outcome: "sent", slack_user: "U0ALICE", channel_type: "im" } },
    { actor: "alice@example.com", target: null, detail: { verb: "help", outcome: "answered", slack_user: "U0ALICE", channel_type: "channel" } },
  ]);
  expect(await accessAudits(srv, "slack.view_submitted")).toMatchObject([
    { actor: "alice@example.com", target: "eng/fe", detail: { callback_id: "gb_dm", outcome: "refused", code: "not_found" } },
  ]);
  expect(await accessAudits(srv, "slack.command_unlinked")).toMatchObject([{ actor: null, target: "U0BOB", detail: { slack_user: "U0BOB" } }]);
  expect(await accessAudits(srv, "slack.command_mismatch")).toMatchObject([{ actor: null, target: "U0ALICE", detail: { command: "/other", slack_user: "U0ALICE" } }]);
});
