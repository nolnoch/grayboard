// #1690 test 5: no session handle reaches a model, a transcript or a log. The pattern is the server's minted form
// (src/server/hosted.ts SESSION_HANDLE), unanchored.
import { expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const HANDLE = /gbs_[A-Za-z0-9_-]{43}/;

// Fails naming `where` and the text around the first handle found, never the whole text.
export function expectNoHandle(where: string, text: string): void {
  const found = HANDLE.exec(text);
  expect(found && text.slice(Math.max(0, found.index - 120), found.index + 60), `a session handle in ${where}`).toBeNull();
}

// Every file under `root`, read as text, except under `skip` (an adapter's state dir, where handles persist by design).
// A path that vanishes mid-walk holds no handle: Claude Code renames its plugins/marketplaces/*.staging dirs while the
// walk runs (#1716). Any other error still fails.
export function expectNoHandleUnder(root: string, skip: string[]): void {
  const names = unlessGone(() => readdirSync(root));
  for (const name of names ?? []) {
    const path = join(root, name);
    if (skip.includes(path)) continue;
    const st = statSync(path, { throwIfNoEntry: false });
    if (st?.isDirectory()) expectNoHandleUnder(path, skip);
    else if (st?.isFile()) {
      const text = unlessGone(() => readFileSync(path, "latin1"));
      if (text !== null) expectNoHandle(path, text);
    }
  }
}

// The read's result, or null if its path no longer exists.
function unlessGone<T>(read: () => T): T | null {
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
