// The CLI's update notice (#1735 S3): once a day per server, TTY only, only when this CLI is behind a final release.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heardServerRelease, noticePath, printUpdateNotice } from "./update_notice.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function env() {
  const dir = mkdtempSync(join(tmpdir(), "gb-notice-"));
  dirs.push(dir);
  return { GRAYBOARD_CREDENTIALS: join(dir, "credentials") } as NodeJS.ProcessEnv;
}
function shown(e: NodeJS.ProcessEnv, o: { now?: number; tty?: boolean; mine?: string } = {}): string[] {
  const lines: string[] = [];
  printUpdateNotice({ env: e, now: o.now ?? 1_000_000, tty: o.tty ?? true, mine: o.mine ?? "4.1.0", write: line => { lines.push(line); } });
  return lines;
}

test("a CLI behind the server's release says so once a day per server, stamped beside the credentials", () => {
  const e = env();
  heardServerRelease("https://a.example", "4.2.0");
  expect(shown(e)).toEqual(["grayboard 4.2.0 is on this server (you have 4.1.0): run `grayboard update`"]);
  expect(JSON.parse(readFileSync(noticePath(e), "utf8"))).toEqual({ "https://a.example": 1_000_000 });
  expect(shown(e, { now: 1_000_000 + DAY_MS - 1 })).toEqual([]);
  heardServerRelease("https://b.example", "v4.2.0");
  expect(shown(e, { now: 1_000_001 })).toHaveLength(1);
  heardServerRelease("https://a.example", "4.2.0");
  expect(shown(e, { now: 1_000_000 + DAY_MS })).toHaveLength(1);
  // A day-old stamp is dropped when the file is rewritten: it never grows past the servers of the last day.
  expect(JSON.parse(readFileSync(noticePath(e), "utf8"))).toEqual({ "https://b.example": 1_000_001, "https://a.example": 1_000_000 + DAY_MS });
  heardServerRelease("https://c.example", "4.2.0");
  expect(shown(e, { now: 1_000_001 + DAY_MS })).toHaveLength(1);
  expect(Object.keys(JSON.parse(readFileSync(noticePath(e), "utf8")))).toEqual(["https://a.example", "https://c.example"]);
});

test("no notice without a TTY, when current or ahead, from a pre-release server, or for an unreadable release", () => {
  const e = env();
  heardServerRelease("https://a.example", "4.2.0");
  expect(shown(e, { tty: false })).toEqual([]);
  expect(shown(e, { mine: "4.2.0" })).toEqual([]);
  expect(shown(e, { mine: "4.3.0" })).toEqual([]);
  heardServerRelease("https://p.example", "4.2.0-rc1");
  expect(shown(e)).toEqual([]);
  // An unreadable header is ignored: the last release heard stands (here the pre-release one).
  heardServerRelease("https://x.example", "nonsense");
  expect(shown(e)).toEqual([]);
});

test("an unreadable stamp file is treated as empty and replaced", async () => {
  const e = env();
  await Bun.write(noticePath(e), "{not json");
  heardServerRelease("https://a.example", "4.2.0");
  expect(shown(e)).toHaveLength(1);
  expect(JSON.parse(readFileSync(noticePath(e), "utf8"))).toEqual({ "https://a.example": 1_000_000 });
});
