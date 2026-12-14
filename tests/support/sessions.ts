// A SessionSource (adapters/hosted-core/src/handles.ts) held in memory, for a test that drives hosted-core's
// ToolProxy without a Controller or a state file: each raw session ID's handle is the one its bind minted (#1690 §2),
// `handles` preset or read by the test; a refused handle is forgotten and the call's refusal stands.
import type { SessionSource } from "../../adapters/hosted-core/src/handles.ts";

export function memorySessions(handles = new Map<string, string>()): SessionSource & { handles: Map<string, string> } {
  return {
    handles,
    handle: async (sessionID) => handles.get(sessionID),
    minted: async (sessionID, handle) => { handles.set(sessionID, handle); },
    recover: async (sessionID, handle) => { if (handles.get(sessionID) === handle) handles.delete(sessionID); return undefined; },
  };
}
