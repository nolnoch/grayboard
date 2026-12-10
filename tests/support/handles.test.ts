// #1716: expectNoHandleUnder tolerates a path that vanishes mid-walk, and nothing else.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectNoHandleUnder } from "./handles.ts";

const handle = `gbs_${"a".repeat(43)}`;
let dir: string;

afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

function fresh(): string {
  dir = mkdtempSync(join(tmpdir(), "grayboard-handles-"));
  return dir;
}

test("a directory that no longer exists holds no handle", () => {
  expect(() => expectNoHandleUnder(join(fresh(), "marketplace.staging"), [])).not.toThrow();
});

test("a handle in a nested file still fails, and a skipped dir is not read", () => {
  const root = fresh();
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "token"), handle);
  expect(() => expectNoHandleUnder(root, [join(root, "state")])).not.toThrow();
  mkdirSync(join(root, "logs"));
  writeFileSync(join(root, "logs", "out.log"), `x ${handle} y`);
  expect(() => expectNoHandleUnder(root, [join(root, "state")])).toThrow(/a session handle in .*out\.log/);
});

test.skipIf(process.getuid?.() === 0)("an error other than ENOENT still fails", () => {
  const root = fresh();
  writeFileSync(join(root, "f"), "x");
  chmodSync(root, 0o000);
  expect(() => expectNoHandleUnder(root, [])).toThrow(/EACCES/);
});
