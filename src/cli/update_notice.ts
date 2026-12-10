// The CLI's update notice (#1735 S3): after a command, one stderr line when this CLI's release is behind the release
// the server answered with (Grayboard-Server-Release), at most once a day per server and only on a TTY. Agent and hook
// runs (no TTY) get the hosted notice in bind and whoami instead, and scripts see nothing.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { credentialsPath } from "./api.ts";
import { writeJsonFile } from "./json_file.ts";
import { RELEASE } from "../shared/release.ts";
import { behind, VERSION } from "../shared/semver.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
// The last server this process heard a release from, and that release.
let heard: { server: string; release: string } | null = null;

/** Records the release a server answered with (ApiClient's every response). */
export function heardServerRelease(server: string, release: string | null): void {
  if (release !== null && VERSION.test(release)) heard = { server, release: release.replace(/^v/, "") };
}

/** The stamp file, beside the credentials file. */
export function noticePath(env = process.env): string {
  return join(dirname(credentialsPath(env)), "update-notice.json");
}

/** Prints the notice if it's due and stamps it; never fails the command it follows. */
export function printUpdateNotice({ env = process.env, now = Date.now(), tty = !!process.stderr.isTTY, mine = RELEASE, write = (line: string) => { process.stderr.write(`${line}\n`); } } = {}): void {
  if (!tty || heard === null || !behind(mine, heard.release)) return;
  const path = noticePath(env);
  let stamps: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stamps = Object.fromEntries(Object.entries(parsed).filter((e): e is [string, number] => typeof e[1] === "number" && now - e[1] < DAY_MS));
  } catch {}
  if (stamps[heard.server] !== undefined) return;
  write(`grayboard ${heard.release} is on this server (you have ${mine}): run \`grayboard update\``);
  // A failed stamp only means the notice may show again: a cosmetic line never fails the command.
  try { writeJsonFile(path, { ...stamps, [heard.server]: now }); } catch {}
}
