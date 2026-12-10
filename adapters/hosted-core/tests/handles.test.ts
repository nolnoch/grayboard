import { expect, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { sessionCall, type SessionSource } from "../src/handles.js";
import { ServerTooOld } from "../src/wire.js";
import { handleLine } from "../../../src/shared/session_meta.ts";

const DEAD = "gbs_" + "d".repeat(43), NEXT = "gbs_" + "n".repeat(43), MINTED = "gbs_" + "m".repeat(43);
const ended: CallToolResult = { isError: true, content: [{ type: "text", text: "session ended" }], structuredContent: { code: "session_ended" } };
const ok = (structured: Record<string, unknown> = {}): CallToolResult => ({ content: [{ type: "text", text: "ok" }], structuredContent: structured });

const ACTOR = "pi:R";
// A session whose stored handle the server ended: `recovered` is what recover() finds (a rebind's new handle, or
// nothing to rebind, after which the session resolves to `after`).
function source(recovered: string | undefined, after: string | undefined) {
  let current: string | undefined = DEAD;
  const minted: string[] = [];
  const sessions = {
    handle: async () => current,
    actor: () => ACTOR,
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

// A root restarting unbound after a sign-out (its holds ended with its session) drops the handle a call raced out on:
// the call goes once more as the principal, which answers whoami and the unbound reads and refuses the rest `unbound`.
test("with nothing to recover, a call is sent again as the session resolves now: an unbound root's whoami answers as the principal", async () => {
  const { sessions } = source(undefined, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "whoami", async handle => { sent.push(handle); return handle === DEAD ? ended : ok({ unbound: true }); });
  expect(sent).toEqual([DEAD, undefined]);
  expect(result.structuredContent).toEqual({ unbound: true });
});

test("with nothing to recover, a session-scoped call sent again as the principal answers the server's refusal", async () => {
  const unbound: CallToolResult = { isError: true, content: [{ type: "text", text: "unbound" }], structuredContent: { code: "unbound" } };
  const { sessions } = source(undefined, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "dm_send", async handle => { sent.push(handle); return handle === DEAD ? ended : unbound; });
  expect(sent).toEqual([DEAD, undefined]);
  expect(result).toBe(unbound);
});

test("with nothing to recover and the session still naming the dead handle, the call answers with the refusal", async () => {
  const { sessions } = source(undefined, DEAD), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "dm_send", async handle => { sent.push(handle); return ended; });
  expect(sent).toEqual([DEAD]);
  expect(result).toBe(ended);
});

test("with nothing to recover, a bind is sent again as the session resolves now: a root's mints a new session (#1690 §9)", async () => {
  const { sessions, minted } = source(undefined, undefined), sent: (string | undefined)[] = [];
  const result = await sessionCall(sessions, "R", "bind", async handle => {
    sent.push(handle);
    return handle === DEAD ? ended : { content: [{ type: "text", text: `Bound. ${handleLine(MINTED)}` }], structuredContent: { name: "lead", session: MINTED, actor: ACTOR } };
  });
  expect(sent).toEqual([DEAD, undefined]);
  expect(minted).toEqual([MINTED]);
  // The model never sees the handle (§7).
  expect(result.structuredContent).toEqual({ name: "lead", actor: ACTOR });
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
    actor: () => ACTOR,
    recover: async () => undefined,
    minted: async (_id: string, handle: string) => { minted.push(handle); current = handle; },
  } as unknown as SessionSource;
  const sent: (string | undefined)[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bind = (name: string) => sessionCall(sessions, "R", "bind", async handle => {
    sent.push(handle);
    if (!handle) await gate;
    return ok(handle ? { name, actor: ACTOR } : { name, session: MINTED, actor: ACTOR });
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

// #1691 §7: every dispatch names the session's actor; a bind the server answers without one is an older server's.
test("each dispatch carries the session's actor, the resent one included", async () => {
  const { sessions } = source(NEXT, undefined), actors: string[] = [];
  await sessionCall(sessions, "R", "dm_send", async (handle, actor) => { actors.push(actor); return handle === DEAD ? ended : ok(); });
  expect(actors).toEqual([ACTOR, ACTOR]);
});

test("a bind answered without the actor it named is ServerTooOld, never a session", async () => {
  const { sessions, minted } = source(undefined, undefined);
  let first = true;
  const call = sessionCall(sessions, "R", "bind", async () => { if (first) { first = false; return ended; } return ok({ name: "lead", session: MINTED }); });
  await expect(call).rejects.toBeInstanceOf(ServerTooOld);
  expect(minted).toEqual([]);
  const answered = await sessionCall(sessions, "R", "bind", async () => ok({ name: "lead", session: MINTED, actor: ACTOR }));
  expect(answered.isError).toBeUndefined();
});
