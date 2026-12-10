// A SessionSource (adapters/hosted-core/src/handles.ts) held in memory, for a test that drives hosted-core's
// ToolProxy without a Controller or a state file: each raw session ID's handle is the one its bind minted (#1690 §2),
// `handles` preset or read by the test; a refused handle is forgotten and the call's refusal stands.
import type { SessionSource } from "../../adapters/hosted-core/src/handles.ts";
import { actorLabel } from "../../adapters/hosted-core/src/wire.ts";

// `client`: the client name whose actor label each session's calls carry (#1691 §7); the extension's own, for a proxy
// that shares a session it runs.
export function memorySessions(handles = new Map<string, string>(), client = "grayboard-test"): SessionSource & { handles: Map<string, string> } {
  return {
    handles,
    handle: async (sessionID) => handles.get(sessionID),
    actor: sessionID => actorLabel(client, sessionID),
    minted: async (sessionID, handle) => { handles.set(sessionID, handle); },
    recover: async (sessionID, handle) => { if (handles.get(sessionID) === handle) handles.delete(sessionID); return undefined; },
  };
}
