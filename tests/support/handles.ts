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
export function expectNoHandleUnder(root: string, skip: string[]): void {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (skip.includes(path)) continue;
    const st = statSync(path, { throwIfNoEntry: false });
    if (st?.isDirectory()) expectNoHandleUnder(path, skip);
    else if (st?.isFile()) expectNoHandle(path, readFileSync(path, "latin1"));
  }
}
