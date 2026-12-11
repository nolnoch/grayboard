// #1752: one server per SQLite file, end to end. The second server process on the file exits 1 naming the first; the
// first keeps serving; once it stops, another starts.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { ROOT as REPO_ROOT } from "../support/paths.ts";
import { ServerProcess } from "../support/server.ts";
import { until } from "../support/until.ts";

const MAIN = [process.execPath, join(REPO_ROOT, "src/server/main.ts")];
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test("a second server on the same SQLite file exits 1 naming the first, which keeps serving", async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "gb-lock-int-")));
  const dbPath = join(dir, "bus.db");
  const first = await ServerProcess.start(MAIN, { dbPath });
  try {
    // Printed after the listening line that ends start().
    await until(() => first.log().includes(`grayboard server: instance lock ${dbPath}.lock`));
    let refused = "";
    try { await ServerProcess.start(MAIN, { dbPath }); } catch (e) { refused = (e as Error).message; }
    expect(refused).toContain("exited before listening (code 1)");
    expect(refused).toContain(`another grayboard-server holds ${dbPath}.lock (pid ${first.proc.pid} on ${hostname()}, release ${pkg.version}, since `);
    expect((await fetch(`${first.base}/healthz`)).status).toBe(200);
  } finally {
    await first.stop();
  }
  const next = await ServerProcess.start(MAIN, { dbPath });
  await next.stop();
});
