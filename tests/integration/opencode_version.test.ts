// The OpenCode V2 adapter moves with the release (AGENTS.md §Releasing): it sends its VERSION as Grayboard-Release, which
// a server judges against its client release floor (#1735), so a package that lagged package.json would be refused or
// told to update while current. No install needed.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const version = (path: string) => (JSON.parse(readFileSync(join(root, path), "utf8")) as { version: string }).version;

test("the OpenCode V2 adapter's package.json and its sent VERSION carry package.json's version", () => {
  const release = version("package.json");
  expect(version("adapters/opencode-v2/package.json")).toBe(release);
  const lifecycle = readFileSync(join(root, "adapters/opencode-v2/src/lifecycle.ts"), "utf8");
  expect(lifecycle.match(/^const VERSION = "([^"]+)";$/m)?.[1]).toBe(release);
});
