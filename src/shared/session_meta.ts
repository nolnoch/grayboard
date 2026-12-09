// Session wire constants shared by the modes and adapters. Hosted requests carry no `_meta` keys (#1690 §3): a hosted
// session is named by its `session` argument.
// On a native tool result, not a request (#453): the result carries an alias_lost notice, so the root's holds
// changed and a host that caches the session's instructions (hosted-core's proxy) fetches them again.
export const GRAYBOARD_ALIAS_LOST_META = "io.github.nolnoch.grayboard/alias_lost";
// The connect sentence every native client is told (#1690 §3). First-party adapters inject `session` themselves and
// replace exactly this sentence in the text they hand their model (hosted-core's proxy).
export const PASS_SESSION = "Call bind with a task name; pass the returned session to every tool.";
// The line a minting bind's text carries its handle in (#1690 §2), and the pattern first-party adapters strip it with
// before the model, its transcript or a log sees the result (hosted-core's `redacted`). One definition, so a rewording
// can't leave the strip matching nothing.
export const handleLine = (handle: string): string => `Your session handle is ${handle}; pass it as "session" to every tool.`;
export const HANDLE_LINE = new RegExp(`\\s*${handleLine("HANDLE").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("HANDLE", "gbs_[A-Za-z0-9_-]{43}")}`, "g");
// Local mode only (#523): on a tool call to `grayboard mcp`, the raw ID of the harness subagent making it, so the
// call is that subagent's child session, acting under this session's addresses (src/local/mcp.ts).
// Harness-asserted: it grants nothing beyond the root's powers, and only attributes the write (`via`).
export const GRAYBOARD_AGENT_META = "io.github.nolnoch.grayboard/agent";

/** A harness-asserted raw session ID as every mode accepts one: 1–1024 characters, no control characters. */
export function validSourceId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 1024 && !/[\x00-\x1f\x7f]/.test(raw);
}
