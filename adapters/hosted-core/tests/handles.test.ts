import { expect, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { sessionCall, type SessionSource } from "../src/handles.js";
import { handleLine } from "../../../src/shared/session_meta.ts";

const DEAD = "gbs_" + "d".repeat(43), NEXT = "gbs_" + "n".repeat(43), MINTED = "gbs_" + "m".repeat(43);
const ended: CallToolResult = { isError: true, content: [{ type: "text", text: "session ended" }], structuredContent: { code: "session_ended" } };
const ok = (structured: Record<string, unknown> = {}): CallToolResult => ({ content: [{ type: "text", text: "ok" }], structuredContent: structured });

// A session whose stored handle the server ended: `recovered` is what recover() finds (a rebind's new handle, or
// nothing to rebind, after which the session resolves to `after`).
function source(recovered: string | undefined, after: string | undefined) {
  let current: string | undefined = DEAD;
  const minted: string[] = [];
  const sessions = {
    handle: async () => current,
    recover: async () => { current = recovered ?? after; return recovered; },
    minted: async (_id: string, handle: string) => { minted.push(handle); },
  } as unknown as SessionSource;
  return { sessions, minted };
}

test("a call under an ended handle is sent again once under the recovered handle", async () => {
  const { sessions } = source(NEXT, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "dm_send", async handle => { sent.push(handle); return handle === DEAD ? ended : ok(); });
  expect(sent).toEqual([DEAD, NEXT]);
  expect(result.isError).toBeUndefined();
});

test("with nothing to recover, a call other than bind answers with the refusal", async () => {
  const { sessions } = source(undefined, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "dm_send", async handle => { sent.push(handle); return ended; });
  expect(sent).toEqual([DEAD]);
  expect(result).toBe(ended);
});

test("with nothing to recover, a bind is sent again as the session resolves now: a root's mints a new session (#1690 §9)", async () => {
  const { sessions, minted } = source(undefined, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "bind", async handle => {
    sent.push(handle);
    return handle === DEAD ? ended : { content: [{ type: "text", text: `Bound. ${handleLine(MINTED)}` }], structuredContent: { name: "lead", session: MINTED } };
  });
  expect(sent).toEqual([DEAD, undefined]);
  expect(minted).toEqual([MINTED]);
  // The model never sees the handle (§7).
  expect(result.structuredContent).toEqual({ name: "lead" });
  expect(JSON.stringify(result.content)).not.toContain(MINTED);
});

test("an aborted call is never sent again", async () => {
  const { sessions } = source(NEXT, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "bind", async handle => { sent.push(handle); return ended; }, () => true);
  expect(sent).toEqual([DEAD]);
  expect(result).toBe(ended);
});

test("two binds sent at once from an unbound session mint one session; the second goes under its handle", async () => {
  let current: string | undefined;
  const minted: string[] = [];
  const sessions = {
    handle: async () => current,
    recover: async () => undefined,
    minted: async (_id: string, handle: string) => { minted.push(handle); current = handle; },
  } as unknown as SessionSource;
  const sent: (string | undefined)[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bind = (name: string) => sessionCall(sessions, "R", "bind", async handle => {
    sent.push(handle);
    if (!handle) await gate;
    return ok(handle ? { name } : { name, session: MINTED });
  });
  const first = bind("first"), second = bind("second");
  await Bun.sleep(0);
  // The second waits for the first's mint rather than sending a bind of its own with no session.
  expect(sent).toEqual([undefined]);
  release();
  await Promise.all([first, second]);
  expect(sent).toEqual([undefined, MINTED]);
  expect(minted).toEqual([MINTED]);
});
