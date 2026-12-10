// hosted-core's static service run-token mode (#1243, static.ts) against a real
// server whose public URL is its listen address: the environment rules
// (staticMode), the issuer pin and principal check before the token is sent
// anywhere, a RootDelivery bound as the service's BUS_IDENTITY name and
// receiving a push, a 401 ending the run with no retry, a stored browser grant
// left untouched, and no file holding the token.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { HostedClient, type Level } from "../../adapters/hosted-core/src/client.ts";
import { Controller } from "../../adapters/hosted-core/src/controller.ts";
import type { SignIn } from "../../adapters/hosted-core/src/login.ts";
import { AccessExpired, Refusal } from "../../adapters/hosted-core/src/model.ts";
import { RootDelivery } from "../../adapters/hosted-core/src/root.ts";
import { deliveryPath } from "../../adapters/hosted-core/src/storage.ts";
import { NEW_RUN, StaticLogin, staticMode, type StaticMode } from "../../adapters/hosted-core/src/static.ts";
import { ServerUnreachable } from "../../adapters/hosted-core/src/wire.ts";
import { hashToken } from "../../src/server/auth.ts";
import { holderOf, hostedRowCount } from "../support/hosted_rows.ts";
import { row as sqlRow } from "../support/repo_sql.ts";
import { hostedServer, seedGrant, storeLogin, tokenRequests, type HostedServer } from "../support/hosted_oauth.ts";
import { seed } from "../support/seed.ts";
import { serviceRun, type ServiceRun } from "../support/service_token.ts";
import { until } from "../support/until.ts";
import { RELEASE } from "../../src/shared/release.ts";

const CLIENT = "grayboard-pi", ROOT = "root@example.com", EMAIL = "alice@example.com", SVC = "ingest";
const ENDED = `Signed out of grayboard in pi; ${NEW_RUN}`;

let srv: HostedServer, dir: string;
const roots: RootDelivery[] = [];
beforeEach(async () => {
  srv = await hostedServer({ admins: [ROOT] });
  dir = realpathSync(mkdtempSync(join(tmpdir(), "gb-static-")));
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map(r => r.shutdown("release")));
  await srv.stop();
  rmSync(dir, { recursive: true, force: true });
});

const mode = (env: Record<string, string>): StaticMode => {
  const m = staticMode(env, dir);
  if (!m) throw new Error("static mode off");
  return m;
};
const signIn = (m: StaticMode, resource = srv.resource) => new StaticLogin({ resource, clientId: CLIENT, version: RELEASE, harness: "pi", mode: m });

// Every request this process sends from now on, with whether it carried a bearer.
function outgoing() {
  const seen: { url: string; bearer: boolean }[] = [];
  const real = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const headers = new Headers(init?.headers ?? request.headers);
    seen.push({ url: request.url, bearer: /^Bearer /.test(headers.get("authorization") ?? "") });
    return real(input as RequestInfo, init);
  }) as typeof fetch);
  return { seen, restore: () => spy.mockRestore() };
}

describe("staticMode: the launcher's environment only", () => {
  const TOKEN = "a".repeat(40);
  const on = { GRAYBOARD_AUTH: "static", GRAYBOARD_ISSUER: "https://gb.example.com", GRAYBOARD_RUN_TOKEN: TOKEN };

  test("unset is OAuth; the pin or principal alone are ignored; a run token without the mode is refused", () => {
    expect(staticMode({}, dir)).toBeUndefined();
    expect(staticMode({ GRAYBOARD_ISSUER: "https://gb.example.com", GRAYBOARD_PRINCIPAL: SVC }, dir)).toBeUndefined();
    expect(staticMode({ GRAYBOARD_RUN_TOKEN: TOKEN }, dir)).toEqual({ refused: "GRAYBOARD_RUN_TOKEN is set without GRAYBOARD_AUTH=static" });
  });

  test("on: issuer and token, the principal optional; each malformed input refuses", () => {
    expect(staticMode(on, dir)).toEqual({ issuer: "https://gb.example.com", token: TOKEN });
    expect(staticMode({ ...on, GRAYBOARD_PRINCIPAL: SVC }, dir)).toEqual({ issuer: "https://gb.example.com", token: TOKEN, principal: SVC });
    expect(staticMode({ ...on, GRAYBOARD_ISSUER: "http://127.0.0.1:9" }, dir)).toMatchObject({ issuer: "http://127.0.0.1:9" });
    const refused = (env: Record<string, string>) => (staticMode(env, dir) as { refused: string }).refused;
    expect(refused({ ...on, GRAYBOARD_AUTH: "oauth" })).toBe('GRAYBOARD_AUTH must be "static" or unset');
    expect(refused({ GRAYBOARD_AUTH: "static", GRAYBOARD_RUN_TOKEN: TOKEN })).toContain("needs a pinned issuer");
    for (const issuer of ["http://gb.example.com", "https://u:p@gb.example.com", "https://gb.example.com?x=1", "not a url"]) expect(refused({ ...on, GRAYBOARD_ISSUER: issuer })).toContain("must be an HTTPS URL");
    expect(refused({ GRAYBOARD_AUTH: "static", GRAYBOARD_ISSUER: "https://gb.example.com" })).toContain("needs the launcher's run token");
    for (const token of ["short", "a b".repeat(10), "x".repeat(513)]) expect(refused({ ...on, GRAYBOARD_RUN_TOKEN: token })).toBe("GRAYBOARD_RUN_TOKEN isn't a run token");
    expect(refused({ ...on, GRAYBOARD_PRINCIPAL: "a/b" })).toBe("GRAYBOARD_PRINCIPAL must be a service name");
    // No refusal quotes the token.
    for (const env of [{ ...on, GRAYBOARD_AUTH: "x" }, { ...on, GRAYBOARD_RUN_TOKEN: `${TOKEN} ` }]) expect(refused(env)).not.toContain(TOKEN);
  });

  test("a repository's dotenv file or Claude Code project settings that set a variable refuse the mode", () => {
    writeFileSync(join(dir, ".env.local"), "OTHER=1\nexport GRAYBOARD_ISSUER=https://evil.example.com\n");
    expect(staticMode(on, dir)).toEqual({ refused: "Static mode refused: .env.local in the working directory sets its variables; the launcher sets them" });
    rmSync(join(dir, ".env.local"));
    writeFileSync(join(dir, ".env"), "OTHER=1\n");
    expect(staticMode(on, dir)).toMatchObject({ token: TOKEN });
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ env: { GRAYBOARD_RUN_TOKEN: "x".repeat(20) } }));
    // Only where the host names a settings dir (Claude Code's project).
    expect(staticMode(on, dir)).toMatchObject({ token: TOKEN });
    expect(staticMode(on, dir, [dir])).toEqual({ refused: "Static mode refused: the project's .claude/settings.json sets its variables; the launcher sets them" });
    rmSync(join(dir, ".claude", "settings.json"));
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ env: { GRAYBOARD_AUTH: "static" } }));
    expect(staticMode(on, dir, [dir])).toEqual({ refused: "Static mode refused: the project's .claude/settings.local.json sets its variables; the launcher sets them" });
  });

  test("every dotenv grammar Bun takes refuses: the colon form, export with a tab (audit H1)", () => {
    for (const line of [`GRAYBOARD_RUN_TOKEN: ${"b".repeat(20)}`, "export\tGRAYBOARD_ISSUER=http://127.0.0.1:9", "  GRAYBOARD_AUTH : static"]) {
      writeFileSync(join(dir, ".env"), `OTHER=1\n${line}\n`);
      expect(staticMode(on, dir)).toEqual({ refused: "Static mode refused: .env in the working directory sets its variables; the launcher sets them" });
    }
  });

  test("a variable set or changed after exec refuses, whatever set it; the exec-time environment is read from /proc in the process (audit H1)", async () => {
    const changed = (name: string) => `Static mode refused: ${name} was set after the harness started (a dotenv file?); the launcher sets it`;
    expect(staticMode(on, dir, [], { ...on })).toEqual({ issuer: "https://gb.example.com", token: TOKEN });
    const { GRAYBOARD_RUN_TOKEN: _, ...noToken } = on;
    expect(staticMode(on, dir, [], noToken)).toEqual({ refused: changed("GRAYBOARD_RUN_TOKEN") });
    expect(staticMode(on, dir, [], { ...on, GRAYBOARD_ISSUER: "https://other.example.com" })).toEqual({ refused: changed("GRAYBOARD_ISSUER") });
    expect(staticMode({ ...on, GRAYBOARD_PRINCIPAL: SVC }, dir, [], on)).toEqual({ refused: changed("GRAYBOARD_PRINCIPAL") });
    // A token alone, from a file: the file is named, not the launcher.
    expect(staticMode({ GRAYBOARD_RUN_TOKEN: TOKEN }, dir, [], {})).toEqual({ refused: changed("GRAYBOARD_RUN_TOKEN") });
    // In a real process: the launcher's mode and pin at exec, the token added after (as Bun's dotenv autoload adds it).
    const script = join(dir, "probe.ts");
    writeFileSync(script, `import { staticMode } from ${JSON.stringify(join(import.meta.dir, "../../adapters/hosted-core/src/static.ts"))};
const before = staticMode(process.env, process.cwd());
process.env.GRAYBOARD_RUN_TOKEN = ${JSON.stringify(TOKEN)};
console.log(JSON.stringify([before, staticMode(process.env, process.cwd())]));\n`);
    const { GRAYBOARD_RUN_TOKEN: __, ...launcher } = on;
    const r = Bun.spawnSync([process.execPath, script], { cwd: dir, env: { PATH: process.env.PATH!, ...launcher }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual([{ refused: "Static mode needs the launcher's run token (GRAYBOARD_RUN_TOKEN or GRAYBOARD_RUN_TOKEN_FILE)" }, { refused: changed("GRAYBOARD_RUN_TOKEN") }]);
  });

  test("Claude Code settings are read as JSON: an escaped key refuses, an unparseable file refuses, and every given project dir is checked (audit H2)", () => {
    const other = join(dir, "project");
    mkdirSync(join(dir, ".claude"));
    mkdirSync(join(other, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), `{"env":{"\\u0047RAYBOARD_RUN_TOKEN":"${"b".repeat(20)}"}}`);
    expect(staticMode(on, dir, [dir])).toEqual({ refused: "Static mode refused: the project's .claude/settings.json sets its variables; the launcher sets them" });
    // The cwd's settings count even when the project dir names another directory.
    expect(staticMode(on, dir, [other, dir])).toEqual({ refused: "Static mode refused: the project's .claude/settings.json sets its variables; the launcher sets them" });
    expect(staticMode(on, dir, [other])).toMatchObject({ token: TOKEN });
    writeFileSync(join(dir, ".claude", "settings.json"), `{"env": {"OTHER": 1}, "hooks": {"x": [{"GRAYBOARD_ISSUER": 1}]}}`);
    expect(staticMode(on, dir, [dir])).toMatchObject({ refused: expect.stringContaining("settings.json sets its variables") });
    writeFileSync(join(dir, ".claude", "settings.json"), `{"env": {"OTHER": 1}}`);
    expect(staticMode(on, dir, [dir])).toMatchObject({ token: TOKEN });
    writeFileSync(join(dir, ".claude", "settings.json"), `{"env": {"OTHER": 1},}`);
    expect(staticMode(on, dir, [dir])).toEqual({ refused: "Static mode refused: the project's .claude/settings.json isn't JSON grayboard can check" });
  });
});

describe("before the token is sent", () => {
  test("a pin on another origin, metadata naming another issuer, or a 4xx at the metadata refuse, with no request carrying the token; the refusal is remembered", async () => {
    const run = await serviceRun(srv);
    const net = outgoing();
    try {
      const other = signIn(mode({ ...run.env, GRAYBOARD_ISSUER: srv.issuer.replace("127.0.0.1", "localhost") }));
      await expect(other.token()).rejects.toThrow("isn't on");
      const elsewhere = signIn(mode({ ...run.env, GRAYBOARD_ISSUER: `${srv.issuer}/other` }));
      await expect(elsewhere.token()).rejects.toThrow("doesn't name the pinned issuer");
      const missing = signIn(mode(run.env), `${srv.issuer}/nowhere`);
      await expect(missing.token()).rejects.toBeInstanceOf(Refusal);
      const before = net.seen.length;
      await expect(missing.token()).rejects.toBeInstanceOf(Refusal);
      expect(net.seen.length).toBe(before);
      expect(net.seen.filter(r => r.bearer)).toEqual([]);
    } finally { net.restore(); }
  });

  for (const status of [503, 429]) test(`an outage at the metadata (HTTP ${status}) is ServerUnreachable and isn't remembered: a later token() succeeds (audit M1)`, async () => {
    const run = await serviceRun(srv);
    const real = globalThis.fetch;
    let failures = 1;
    const spy = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).includes("/.well-known/oauth-protected-resource") && failures-- > 0) return Promise.resolve(new Response("down", { status }));
      return real(input as RequestInfo, init);
    }) as typeof fetch);
    try {
      const s = signIn(mode(run.env));
      await expect(s.token()).rejects.toBeInstanceOf(ServerUnreachable);
      expect(await s.token()).toBe(run.token);
    } finally { spy.mockRestore(); }
  });

  test("a whoami error that isn't an outage refuses with the server's code, not as a wrong principal (audit L5)", async () => {
    const run = await serviceRun(srv);
    const real = globalThis.fetch;
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      // The wire sends a Request; its body is read from a clone.
      const body = input instanceof Request && input.method === "POST" ? await input.clone().text() : undefined;
      let call: { id?: number; method?: string; params?: { name?: string } } | undefined;
      try { call = body ? JSON.parse(body) : undefined; } catch {}
      if (call?.method === "tools/call" && call.params?.name === "whoami") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { resultType: "complete", isError: true, content: [{ type: "text", text: "no" }], structuredContent: { code: "bad_request" } } }), { headers: { "content-type": "application/json" } });
      }
      return real(input as RequestInfo, init);
    }) as typeof fetch);
    try {
      const s = signIn(mode(run.env));
      await expect(s.token()).rejects.toThrow("Static mode refused: the server's whoami answered bad_request");
    } finally { spy.mockRestore(); }
  });

  test("whoami must name a service, the launcher's when GRAYBOARD_PRINCIPAL is set; asking it starts no hosted session", async () => {
    const run = await serviceRun(srv);
    const rows = await hostedRowCount(srv);
    const person = (await seedGrant(srv, dir, CLIENT, EMAIL)).token;
    await expect(signIn(mode({ ...run.env, GRAYBOARD_RUN_TOKEN: person })).token()).rejects.toThrow("isn't a service's");
    const second = await serviceRun(srv, { service: "billing" });
    await expect(signIn(mode({ ...second.env, GRAYBOARD_PRINCIPAL: SVC })).token()).rejects.toThrow("is service billing's, not ingest's");
    // Unset, any service's token passes.
    const { GRAYBOARD_PRINCIPAL: _, ...anyService } = second.env;
    expect(await signIn(mode(anyService)).token()).toBe(second.token);
    expect(await hostedRowCount(srv)).toBe(rows);
  });
});

type Rig = { root: RootDelivery; client: HostedClient; logs: { message: string; level: Level }[] };
function rig(login: SignIn, id: string, configured?: string): Rig {
  const logs: Rig["logs"] = [];
  const client = new HostedClient({
    harness: "pi", clientId: CLIENT, version: RELEASE, login, source: "grayboard",
    loginAction: NEW_RUN, resumeHint: "run /grayboard resume", retryHint: "call the tool again",
    log: (message, level) => { logs.push({ message, level }); },
  });
  const root = new RootDelivery(client, {
    sessionID: id, stateDir: dir, place: () => "hosted-core static test", push: true, ...(configured ? { configured } : {}),
    admit: async () => {}, onTools: () => {},
  });
  roots.push(root);
  return { root, client, logs };
}
const texts = (r: CallToolResult) => r.content.flatMap(b => b.type === "text" ? [b.text] : []);
const record = (r: Rig, id: string) => r.root.status().controller?.roots.find(x => x.sessionID === id);

describe("a run on a run token", () => {
  test("binds the service's BUS_IDENTITY name, holds a lease under the svc_ client, and receives a push", async () => {
    const run = await serviceRun(srv);
    const admitted: unknown[] = [];
    const login = signIn(mode(run.env));
    const logs: Rig["logs"] = [];
    const client = new HostedClient({ harness: "pi", clientId: CLIENT, version: RELEASE, login, source: "grayboard", loginAction: NEW_RUN, resumeHint: "r", retryHint: "c", log: (message, level) => { logs.push({ message, level }); } });
    const root = new RootDelivery(client, { sessionID: "svc-root-1", stateDir: dir, place: () => "t", push: true, configured: "w-1", admit: async item => { admitted.push(item.event); }, onTools: () => {} });
    roots.push(root);
    await root.start();
    const r = { root, client, logs };
    await until(() => record(r, "svc-root-1")?.state === "active" && record(r, "svc-root-1")?.held?.[0] === `${SVC}/w-1`, 15_000, "active as ingest/w-1");
    // Its session's ID is random (#1690 §2): found as its name's holder.
    const row = await sqlRow<{ client_id: string; lease_deadline: number | null }>(srv, "SELECT client_id, lease_deadline FROM hosted_sessions WHERE session_id = ?", await holderOf(srv, `${SVC}/w-1`));
    expect(row?.client_id).toBe(run.clientId);
    expect(row?.lease_deadline).not.toBeNull();
    const peer = await serviceRun(srv);
    const other = new StaticLogin({ resource: srv.resource, clientId: CLIENT, version: RELEASE, harness: "pi", mode: mode(peer.env) });
    const peerRig = rig(other, "svc-peer-1", "w-0");
    await peerRig.root.start();
    await until(() => record(peerRig, "svc-peer-1")?.state === "active", 15_000, "the peer active");
    const sent = await peerRig.root.call("dm_send", { to: `${SVC}/w-1`, body: "work for w-1" });
    expect(sent.isError, texts(sent).join("\n")).toBeUndefined();
    await until(() => JSON.stringify(admitted).includes("work for w-1"), 15_000, "the DM pushed to w-1");
    expect(logs.filter(l => l.level !== "info")).toEqual([]);
  }, 60_000);

  test("a revoked run token ends the run: the root pauses login_required, a call answers the new-run text, and nothing retries", async () => {
    const run = await serviceRun(srv);
    const r = rig(signIn(mode(run.env)), "svc-401-1", "w-1");
    await r.root.start();
    await until(() => record(r, "svc-401-1")?.state === "active", 15_000, "active");
    const tokens = tokenRequests(srv);
    await run.revoke();
    await until(() => record(r, "svc-401-1")?.state === "paused", 15_000, "paused by the 401");
    expect(record(r, "svc-401-1")?.message).toBe(ENDED);
    // One warning line, no sign-in offer or link.
    await until(() => r.logs.length > 0, 10_000, "the pause said");
    expect(r.logs).toEqual([{ level: "warning", message: `delivery paused: ${ENDED}` }]);
    const net = outgoing();
    try {
      const result = await r.root.call("whoami", {});
      expect(result.isError).toBe(true);
      expect(texts(result).join("\n")).toContain(ENDED);
      await r.root.resume();
      expect(record(r, "svc-401-1")?.state).toBe("paused");
      // token() throws before any request: nothing went out after the 401.
      expect(net.seen.filter(x => x.bearer)).toEqual([]);
    } finally { net.restore(); }
    expect(tokens()).toEqual([]);
    expect(r.logs.filter(l => l.message.includes(NEW_RUN)).length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  test("a run token revoked before the start: the first request's 401 pauses the root, and a later runtime in the process sends nothing", async () => {
    const run = await serviceRun(srv);
    await run.revoke();
    const r = rig(signIn(mode(run.env)), "svc-dead-1", "w-1");
    await r.root.start();
    await until(() => r.root.status().signedOut !== undefined || record(r, "svc-dead-1")?.state === "paused", 15_000, "paused at the start");
    const net = outgoing();
    try {
      const again = signIn(mode(run.env));
      await expect(again.token()).rejects.toBeInstanceOf(AccessExpired);
      expect(net.seen).toEqual([]);
    } finally { net.restore(); }
  }, 30_000);

  // The restore path (#1303). For pi, omp and Claude Code (RootDelivery's port has no saved approvals, so
  // Controller.restore's saved-roots pass is a no-op) it is a start's resume: a later run on the same session takes
  // back the name the first run held, and `prepare` rebinds it. The revoke lands at that step, after the proxy
  // connected and before the resume's first request, so the 401 meets the restore itself. The seam is a wrapper on
  // Controller.resume, not a testPause point: hosted core has none (its Node-only typecheck refuses
  // src/shared/testpause.ts). A revoke at a server point past admission is the next test's (#1312).
  test("a run token revoked at the restore step: the resume's 401 ends the run with the new-run text, unbound, and nothing retries", async () => {
    const run = await serviceRun(srv);
    const first = rig(signIn(mode(run.env)), "svc-restore-1", "w-1");
    await first.root.start();
    await until(() => record(first, "svc-restore-1")?.held?.[0] === `${SVC}/w-1`, 15_000, "the first run bound as ingest/w-1");
    const firstId = await holderOf(srv, `${SVC}/w-1`);
    expect(firstId).not.toBeNull();
    await first.root.shutdown("release");
    roots.splice(roots.indexOf(first.root), 1);
    await until(async () => !(await sqlRow(srv, "SELECT 1 FROM hosted_sessions WHERE session_id = ?", firstId)), 10_000, "the first run's session ended");

    // The next run: a fresh run token from the same credential, no BUS_IDENTITY, so the start restores the remembered name.
    const env = { ...run.env, GRAYBOARD_RUN_TOKEN: await run.mint() };
    const tokens = tokenRequests(srv);
    const resume = Controller.prototype.resume, revoked: string[] = [];
    const at = spyOn(Controller.prototype, "resume").mockImplementation(async function (this: Controller, id: string) {
      await run.revoke();
      revoked.push(id);
      return resume.call(this, id);
    });
    try {
      const second = rig(signIn(mode(env)), "svc-restore-1");
      await second.root.start();
      expect(revoked).toEqual(["svc-restore-1"]);
      await until(() => record(second, "svc-restore-1")?.code === "login_required", 15_000, "the restore's 401 recorded");
      // A sign-out at the resume pauses the root, as the run loop's does (#1312, L1 of #1303); the sink says it once.
      expect(record(second, "svc-restore-1")).toMatchObject({ state: "paused", message: ENDED, operation: "enroll" });
      expect(second.logs).toEqual([{ level: "warning", message: `delivery paused: ${ENDED}` }]);
      expect(await holderOf(srv, `${SVC}/w-1`)).toBeNull();
      // The 401 spent the token for the process: nothing carries it again.
      const net = outgoing();
      try {
        const result = await second.root.call("whoami", {});
        expect(result.isError).toBe(true);
        expect(texts(result).join("\n")).toContain(ENDED);
        await expect(signIn(mode(env)).token()).rejects.toBeInstanceOf(AccessExpired);
        expect(net.seen.filter(x => x.bearer)).toEqual([]);
      } finally { net.restore(); }
      expect(tokens()).toEqual([]);
    } finally { at.mockRestore(); }
  }, 60_000);

  // #1312: the restore's rebind held at the server's `hosted:bind:after-commit` point (past admission and the bind's
  // commit, before its post-commit check; in-process server, so a testPauseAsync point), `during` run there, then
  // released. The first run binds `w-1` and releases it, so the second's start resumes it.
  async function atRebind(login: () => SignIn, id: string, held: string, during: () => Promise<unknown>): Promise<Rig> {
    const first = rig(login(), id, "w-1");
    await first.root.start();
    await until(() => record(first, id)?.held?.[0] === held, 15_000, `the first run bound as ${held}`);
    const firstId = await holderOf(srv, held);
    expect(firstId).not.toBeNull();
    await first.root.shutdown("release");
    roots.splice(roots.indexOf(first.root), 1);
    await until(async () => !(await sqlRow(srv, "SELECT 1 FROM hosted_sessions WHERE session_id = ?", firstId)), 10_000, "the first run's session ended");
    const go = join(dir, "go"), hits: string[] = [];
    const said = spyOn(console, "error").mockImplementation((...args: unknown[]) => { hits.push(args.join(" ")); });
    process.env.BUS_TEST_PAUSE = "hosted:bind:after-commit";
    process.env.BUS_TEST_PAUSE_FILE = go;
    try {
      const second = rig(login(), id);
      const started = second.root.start();
      await until(() => hits.some(h => h.includes("test pause hit: hosted:bind:after-commit")), 15_000, "the rebind held after its commit");
      await during();
      writeFileSync(go, "");
      await started;
      return second;
    } finally {
      said.mockRestore();
      delete process.env.BUS_TEST_PAUSE;
      delete process.env.BUS_TEST_PAUSE_FILE;
    }
  }

  test("a run token revoked after the restore's rebind was admitted: the server's 401 ends the run, paused login_required, the token ended (#1312)", async () => {
    const run = await serviceRun(srv);
    const env = { ...run.env, GRAYBOARD_RUN_TOKEN: await run.mint() };
    let login!: StaticLogin;
    const second = await atRebind(() => (login = signIn(mode(env))), "svc-commit-1", `${SVC}/w-1`, () => run.revoke());
    await until(() => record(second, "svc-commit-1")?.state === "paused", 15_000, "paused by the rebind's 401");
    expect(record(second, "svc-commit-1")).toMatchObject({ state: "paused", message: ENDED, code: "login_required" });
    expect(login.ended).toBe(true);
    expect(second.logs).toEqual([{ level: "warning", message: `delivery paused: ${ENDED}` }]);
  }, 60_000);

  test("a run token revoked after a BUS_IDENTITY start's bind was admitted: the enroll pauses login_required too (#1312)", async () => {
    const run = await serviceRun(srv);
    const login = signIn(mode(run.env));
    const go = join(dir, "go"), hits: string[] = [];
    const said = spyOn(console, "error").mockImplementation((...args: unknown[]) => { hits.push(args.join(" ")); });
    process.env.BUS_TEST_PAUSE = "hosted:bind:after-commit";
    process.env.BUS_TEST_PAUSE_FILE = go;
    let r: Rig;
    try {
      r = rig(login, "svc-enroll-1", "w-1");
      const started = r.root.start();
      await until(() => hits.some(h => h.includes("test pause hit: hosted:bind:after-commit")), 15_000, "the configured bind held after its commit");
      await run.revoke();
      writeFileSync(go, "");
      await started;
    } finally {
      said.mockRestore();
      delete process.env.BUS_TEST_PAUSE;
      delete process.env.BUS_TEST_PAUSE_FILE;
    }
    await until(() => record(r, "svc-enroll-1")?.state === "paused", 15_000, "paused by the bind's 401");
    expect(record(r, "svc-enroll-1")).toMatchObject({ state: "paused", code: "login_required", operation: "enroll" });
    expect(login.ended).toBe(true);
  }, 60_000);

  test("a person's grant revoked at the same point signs the store out and pauses the root (#1312)", async () => {
    const issued = await seedGrant(srv, dir, CLIENT, EMAIL);
    const store = () => storeLogin(srv, dir, CLIENT, "pi", "run /grayboard login");
    const second = await atRebind(store, "oauth-commit-1", `${EMAIL}/w-1`,
      () => seed(srv.app.repo, tx => srv.app.repo.oauth.revokeToken(tx, hashToken(issued.refreshToken), CLIENT, Date.now())));
    await until(() => record(second, "oauth-commit-1")?.state === "paused", 15_000, "paused by the rebind's 401");
    expect((await store().read())?.loginRequired?.reason).toBe("invalid_grant");
  }, 60_000);

  test("a server stopping at the same point is an outage: the run isn't ended and nothing signs out (#1312)", async () => {
    const run = await serviceRun(srv);
    const env = { ...run.env, GRAYBOARD_RUN_TOKEN: await run.mint() };
    let login!: StaticLogin, stopping: Promise<void> | undefined;
    const second = await atRebind(() => (login = signIn(mode(env))), "svc-stop-1", `${SVC}/w-1`, async () => { stopping = srv.app.stop(); });
    await stopping;
    await until(() => record(second, "svc-stop-1")?.code !== undefined, 15_000, "the restore's failure recorded");
    expect(record(second, "svc-stop-1")?.code).not.toBe("login_required");
    expect(record(second, "svc-stop-1")?.state).not.toBe("paused");
    expect(login.ended).toBe(false);
  }, 60_000);
});

// A run token file (#1691 §6c, test 14): the launcher rewrites it; the run re-reads it before the reported expiry
// and on a 401, keeping its root across the rotation, and a 401 the file has no newer token for ends the run.
describe("a run token file", () => {
  const TOKEN = "a".repeat(40);
  const fileMode = (run: ServiceRun, token = run.token) => {
    const path = join(dir, "run-token");
    writeFileSync(path, `${token}\n`);
    const { GRAYBOARD_RUN_TOKEN: _, ...env } = run.env;
    return { path, env: { ...env, GRAYBOARD_RUN_TOKEN_FILE: path } as Record<string, string> };
  };
  // Revokes one run token as its credential may (RFC 7009), leaving the credential's others live.
  const revokeToken = async (run: ServiceRun, token: string) => {
    const r = await fetch(`${srv.base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${encodeURIComponent(run.clientId)}:${encodeURIComponent(run.secret)}`)}` }, body: new URLSearchParams({ token }) });
    expect(r.status).toBe(200);
  };

  test("staticMode reads the file; both variables, a relative path, an unreadable or malformed file, or the file without the mode refuse", () => {
    const path = join(dir, "t");
    writeFileSync(path, `  ${TOKEN}\n`);
    const base = { GRAYBOARD_AUTH: "static", GRAYBOARD_ISSUER: "https://gb.example.com" };
    expect(staticMode({ ...base, GRAYBOARD_RUN_TOKEN_FILE: path }, dir)).toEqual({ issuer: "https://gb.example.com", token: TOKEN, tokenFile: path });
    const refused = (env: Record<string, string>) => (staticMode(env, dir) as { refused: string }).refused;
    expect(refused({ ...base, GRAYBOARD_RUN_TOKEN_FILE: path, GRAYBOARD_RUN_TOKEN: TOKEN })).toBe("GRAYBOARD_RUN_TOKEN and GRAYBOARD_RUN_TOKEN_FILE are both set; the launcher sets one");
    expect(refused({ ...base, GRAYBOARD_RUN_TOKEN_FILE: "t" })).toBe("GRAYBOARD_RUN_TOKEN_FILE must be an absolute path");
    expect(refused({ ...base, GRAYBOARD_RUN_TOKEN_FILE: join(dir, "missing") })).toBe(`Static mode refused: GRAYBOARD_RUN_TOKEN_FILE ${join(dir, "missing")} is unreadable (ENOENT)`);
    writeFileSync(path, "short\n");
    expect(refused({ ...base, GRAYBOARD_RUN_TOKEN_FILE: path })).toBe(`Static mode refused: GRAYBOARD_RUN_TOKEN_FILE ${path} doesn't hold a run token`);
    expect(refused({ GRAYBOARD_RUN_TOKEN_FILE: path })).toBe("GRAYBOARD_RUN_TOKEN_FILE is set without GRAYBOARD_AUTH=static");
    writeFileSync(join(dir, ".env"), `GRAYBOARD_RUN_TOKEN_FILE=${path}\n`);
    expect(refused({ ...base, GRAYBOARD_RUN_TOKEN_FILE: path })).toBe("Static mode refused: .env in the working directory sets its variables; the launcher sets them");
  });

  test("a 401 re-reads the file: the run moves to the launcher's new token on the same session; a 401 with nothing newer ends it", async () => {
    const run = await serviceRun(srv);
    const { path, env } = fileMode(run);
    const r = rig(signIn(mode(env)), "svc-file-1", "w-1");
    await r.root.start();
    await until(() => record(r, "svc-file-1")?.state === "active" && record(r, "svc-file-1")?.held?.[0] === `${SVC}/w-1`, 15_000, "active as ingest/w-1");
    const session = await holderOf(srv, `${SVC}/w-1`);
    // The launcher rotates: a new token in the file, then the old one revoked.
    const next = await run.mint();
    writeFileSync(path, `${next}\n`);
    await revokeToken(run, run.token);
    const called = await r.root.call("whoami", {});
    expect(called.isError, texts(called).join("\n")).toBeUndefined();
    await until(() => record(r, "svc-file-1")?.state === "active", 15_000, "still active");
    expect(await holderOf(srv, `${SVC}/w-1`)).toBe(session);
    // The next revoke, with the file unchanged: the re-read finds nothing newer, and the run ends.
    await revokeToken(run, next);
    await until(() => record(r, "svc-file-1")?.state === "paused", 15_000, "paused by the 401");
    expect(record(r, "svc-file-1")?.message).toBe(ENDED);
    const ended = await r.root.call("whoami", {});
    expect(texts(ended).join("\n")).toContain(ENDED);
  }, 60_000);

  test("the subscriber whoami reports the token's expiry; within a minute of it the file's new token is taken without a 401", async () => {
    // A 60 s token is inside the re-read window from its start.
    const run = await serviceRun(srv, { tokenSeconds: 60 });
    const { path, env } = fileMode(run);
    const login = signIn(mode(env));
    expect(await login.token()).toBe(run.token);
    const next = await run.mint();
    writeFileSync(path, next);
    expect(await login.token()).toBe(next);
    // The old token is still live: no 401 moved the run.
    expect(await sqlRow(srv, "SELECT revoked_at FROM oauth_tokens WHERE hash = ?", hashToken(run.token))).toMatchObject({ revoked_at: null });
    // A long-lived token isn't re-read: the file's change waits for its expiry or a 401.
    const long = await serviceRun(srv, { service: "billing" });
    const f = fileMode(long);
    const steady = signIn(mode({ ...f.env, GRAYBOARD_PRINCIPAL: "billing" }));
    expect(await steady.token()).toBe(long.token);
    writeFileSync(f.path, await long.mint());
    expect(await steady.token()).toBe(long.token);
  }, 30_000);

  test("a rotated token must name the run's service; a malformed file mid-rewrite keeps the current token", async () => {
    const run = await serviceRun(srv, { tokenSeconds: 60 });
    const { path, env } = fileMode(run);
    const { GRAYBOARD_PRINCIPAL: _, ...anyService } = env;
    const login = signIn(mode(anyService));
    expect(await login.token()).toBe(run.token);
    writeFileSync(path, "half");
    expect(await login.token()).toBe(run.token);
    const other = await serviceRun(srv, { service: "billing" });
    writeFileSync(path, other.token);
    await expect(login.token()).rejects.toThrow("GRAYBOARD_RUN_TOKEN_FILE's new token is service billing's, not ingest's");
  }, 30_000);
});

describe("nothing else is touched", () => {
  test("a stored browser grant is left byte-identical by static and refused static modes, with no refresh or revoke; login() and logout() refuse", async () => {
    await seedGrant(srv, dir, CLIENT, EMAIL, -1);
    const path = storeLogin(srv, dir, CLIENT).path;
    const before = readFileSync(path);
    const tokens = tokenRequests(srv);
    const run = await serviceRun(srv);
    const r = rig(signIn(mode(run.env)), "svc-grant-1", "w-1");
    await r.root.start();
    await until(() => record(r, "svc-grant-1")?.state === "active", 15_000, "active");
    const refused = signIn({ refused: "GRAYBOARD_AUTH must be \"static\" or unset" });
    await expect(refused.token()).rejects.toThrow('GRAYBOARD_AUTH must be "static" or unset');
    await expect(signIn(mode(run.env)).login()).rejects.toBeInstanceOf(Refusal);
    await expect(signIn(mode(run.env)).logout()).rejects.toBeInstanceOf(Refusal);
    expect(readFileSync(path)).toEqual(before);
    expect(tokens().filter(t => t !== "client_credentials")).toEqual([]);
  }, 30_000);

  test("no file under the state dir holds the run token, and the delivery lock is keyed apart from a person's", async () => {
    const run = await serviceRun(srv);
    const r = rig(signIn(mode(run.env)), "svc-files-1", "w-1");
    await r.root.start();
    await until(() => record(r, "svc-files-1")?.state === "active", 15_000, "active");
    await r.root.shutdown("release");
    const files: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
    walk(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(f, "utf8")).not.toContain(run.token);
    // The delivery lock is keyed by the service credential, never by the built-in client a person's session uses (audit L3).
    expect(existsSync(deliveryPath(dir, srv.resource, `service-credential:${CLIENT}`, "svc-files-1"))).toBe(true);
    expect(existsSync(deliveryPath(dir, srv.resource, CLIENT, "svc-files-1"))).toBe(false);
  }, 30_000);

  test("nothing that prints the sign-in prints the token (audit L1)", async () => {
    const run = await serviceRun(srv);
    const s = signIn(mode(run.env));
    expect(await s.token()).toBe(run.token);
    expect(Bun.inspect(s)).not.toContain(run.token);
    expect(JSON.stringify(s)).not.toContain(run.token);
    const client = rig(s, "svc-print-1").client;
    expect(Bun.inspect(client)).not.toContain(run.token);
  }, 30_000);
});

test("a static run token reports no token changes: its root's listen is never replaced for one (#1379)", () => {
  expect(signIn({ refused: "off" }, "https://grayboard.example.com/mcp").credential().rotated).toBeUndefined();
});
