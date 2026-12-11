import { errorDiagnostic } from "./diagnostics.ts";

type Operation = "oauth.sweep" | "oauth.actor_touch" | "oauth.exchange" | "oauth.upstream" | "oauth.federation" | "oauth.request" | "oauth.replay" | "delivery.changed" | "delivery.closed" | "resources.changed" | "resources.closed" | "resources.finish" | "resources.authorize" | "hosted.sweep" | "hosted.reconcile" | "hosted.heartbeat" | "hosted.refusal_row" | "hosted.settle" | "mcp.hint" | "mcp.binding" | "mcp.stream" | "mcp.resource" | "mcp.subscriber" | "mcp.write_refused" | "mcp.tool_refused" | "mcp.events_refused" | "attachments.upload" | "attachments.download" | "attachments.release" | "client.release_touch";

// Deliberately accepts no request-derived strings; an error contributes only its class and an allowlisted code.
export function hostedFailure(operation: Operation | "mcp.legacy" | "rate_limit.end", error?: unknown, level: "error" | "warning" = "error") {
  console[level === "warning" ? "warn" : "error"](`[grayboard] ${JSON.stringify({ operation, category: "failure", level, ...errorDiagnostic(error) })}`);
}
