// #1690 §14 test 18: a 4.0.0 client against a 3.2.0 server. The server names sessions by `_meta`, which this tree's
// clients no longer send, and its bind mints no handle; the client must fail visibly on its first bind, never carry
// on as if bound. The client is hosted-core's tool proxy (pi H, omp H and Claude Code H forward through it), on the
// 3.2.0 release's own server binary, with a token from that server's own OAuth endpoints.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { attachRoots } from "../../src/shared/attachments.ts";
import { ToolProxy } from "../../adapters/hosted-core/src/proxy.ts";
import { releaseBinaries } from "../support/releases.ts";
import { releaseToken } from "../support/release_token.ts";
import { ServerProcess } from "../support/server.ts";
import { memorySessions } from "../support/sessions.ts";
import { HOSTED_CLIENT } from "../support/hosted_session.ts";

const FROM = "v3.2.0";
let dir: string, server: ServerProcess | undefined;
const proxies: ToolProxy[] = [];
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "gb-old-server-")));
  const rel = await releaseBinaries(FROM);
  server = await ServerProcess.start(rel.server, { dbPath: join(dir, "grayboard.db") }, { GRAYBOARD_HOSTED_REQUEST_BURST: "10000", GRAYBOARD_HOSTED_REQUEST_PER_SEC: "10000" });
}, 120_000);
afterAll(async () => {
  await Promise.all(proxies.splice(0).map(p => p.close()));
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const textOf = (result: CallToolResult) => result.content.map(c => c.type === "text" ? c.text : "").join("\n");

test(`18: this tree's client against a ${FROM} server fails visibly on its first bind`, async () => {
  await server!.login("alice@example.com");
  const token = await releaseToken(server!, join(dir, "grayboard.db"), "alice@example.com");
  const sessions = memorySessions();
  const p = new ToolProxy({
    sessions,
    wire: { url: `${server!.base}/mcp`, client: { name: HOSTED_CLIENT, version: "4.0.0" } },
    harness: "pi", loginAction: "run /grayboard login", auth: { token: async () => token }, roots: attachRoots({ BUS_ATTACH_ROOTS: dir }, dir), env: { GRAYBOARD_ATTACHMENTS_DIR: join(dir, "saved") },
    report: () => {},
  });
  proxies.push(p);
  await p.connect();
  // The first bind is an error the model sees, naming what the old server wanted; it minted nothing to keep.
  const bound = await p.call("bind", { name: "be", create: true }, "pi-root");
  expect(bound.isError).toBe(true);
  expect(bound.structuredContent).toEqual({ code: "unbound" });
  expect(textOf(bound)).toContain("io.github.nolnoch.grayboard/sessionID");
  expect(sessions.handles.size).toBe(0);
  // Nothing after it acts as bound: the principal's whoami, and a write refused unbound.
  expect(JSON.parse(textOf(await p.call("whoami", {}, "pi-root")))).toMatchObject({ id: null, held: [], unbound: true });
  const write = await p.call("board_create", { name: "e2e", purpose: "test 18" }, "pi-root");
  expect(write.isError).toBe(true);
  expect(write.structuredContent).toEqual({ code: "unbound" });
}, 60_000);
