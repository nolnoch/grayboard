// The installers, run as a user runs them, in a temp HOME: install.sh fetching
// from a local release server (GRAYBOARD_RELEASES_URL), `grayboard setup` with
// stub claude, omp, opencode and pi on PATH (claude records its argv; setup
// only looks the others up), and `grayboard update` from an older release to
// the build under test, which then refreshes the push adapters. Releases are
// signed by test keys (#162): the builds and the install.sh copy list test
// keys a and b in place of the real list.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { adapterBundle, adapterSource } from "../../src/cli/adapters.ts";
import { REPO, TARGET } from "../../src/cli/update.ts";
import { buildCli } from "../support/build.ts";
import { runCli, type CliResult } from "../support/cli.ts";
import { cleanEnv } from "../support/env.ts";
import { sign, signSums, testInstallSh, testKey, testKeys } from "../support/release_keys.ts";
import { ReleaseServer } from "../support/release_server.ts";
import { previousRelease, releaseBinaries, releaseSource, signedRelease } from "../support/releases.ts";
import { hostedServer } from "../support/hosted_oauth.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { outdatedMessage } from "../../src/server/client_gate.ts";
import { MIN_CLIENT_RELEASE } from "../../src/shared/release.ts";
import { Wire } from "../../adapters/hosted-core/src/wire.ts";
import { keep } from "../support/run_dir.ts";
import { TestServer } from "../support/server.ts";
import { copyFileSync } from "node:fs";
import { RELEASE_KEYS } from "../../src/shared/release_keys.ts";
import { claudeHooks } from "../../src/cli/claude_hooks.ts";

const ASSET = `grayboard-${TARGET}`;
const TAG = `v${pkg.version}`;
// The release the update test starts from (scripts/e2e.sh runs it per tag).
const FROM = process.env.GRAYBOARD_UPGRADE_FROM ?? (await previousRelease());

let buildDir: string;
let built: string;
let dir: string;
let label: string;
let home: string;
let bin: string;
let releases: ReleaseServer | undefined;
let srv: { stop(): void } | undefined;

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), "grayboard-built-"));
  built = await buildCli(join(buildDir, "grayboard"), { keys: testKeys() });
}, 60_000);

afterAll(() => {
  rmSync(buildDir, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "grayboard-installers-"));
  home = join(dir, "home");
  bin = join(home, ".local", "bin");
  mkdirSync(join(dir, "stubs"), { recursive: true });
  for (const name of ["claude", "omp", "opencode", "pi"]) {
    const p = join(dir, "stubs", name);
    writeFileSync(p, `#!/bin/sh\necho "${name} $*" >> "${join(dir, "argv.log")}"\n`);
    chmodSync(p, 0o755);
  }
  // Server mode's Claude Code plugin needs Bun on PATH.
  symlinkSync(process.execPath, join(dir, "stubs", "bun"));
});

// Under scripts/e2e.sh each test keeps its temp HOME (less the installed
// binaries), the stubs' argv.log and the release server's requests.
afterEach(() => {
  if (releases) writeFileSync(join(dir, "requests.log"), releases.requests.join("\n") + "\n");
  releases?.stop();
  releases = undefined;
  srv?.stop();
  srv = undefined;
  keep(label, dir, (p) => p.startsWith(bin + "/") || p.startsWith(join(dir, "grayboard-")));
  rmSync(dir, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}): Record<string, string> =>
  cleanEnv({ HOME: home, PATH: `${join(dir, "stubs")}:${bin}:/usr/bin:/bin`, GRAYBOARD_RELEASES_URL: releases!.url, ...extra });

const install = (extra: Record<string, string> = {}): Promise<CliResult> =>
  runCli([testInstallSh(dir)], { bin: "/bin/bash", env: env({ INSTALL_DIR: bin, GRAYBOARD_NO_SETUP: "1", ...extra }), timeoutMs: 30_000 });

const grayboard = (...args: string[]): Promise<CliResult> => runCli(args, { bin: join(bin, "grayboard"), env: env(), cwd: dir });

async function expectOk(r: Promise<CliResult>): Promise<string> {
  const { code, out, err } = await r;
  expect(code, `${out}\n${err}`).toBe(0);
  return out;
}

const json = (...path: string[]) => JSON.parse(readFileSync(join(home, ...path), "utf8"));
const ADAPTERS = {
  omp: [".omp", "agent", "extensions", "grayboard.ts"],
  opencode: [".config", "opencode", "plugin", "grayboard.ts"],
  pi: [".pi", "agent", "extensions", "grayboard.ts"],
} as const;
// The tools-only entries releases before the adapters served the tools wrote.
function writeOldEntries(exe: string, extraEnv: Record<string, string> = {}): void {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ mcp: { grayboard: { type: "local", command: [exe, "mcp"], environment: { BUS_PUSH: "off", ...extraEnv } } } }));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "mcp.json"),
    JSON.stringify({ mcpServers: { grayboard: { command: exe, args: ["mcp"], env: { BUS_PUSH: "off", ...extraEnv }, exposure: "direct" } } }));
}
const CREDENTIALS = () => join(home, ".grayboard", "credentials");

// Every registration setup writes, each naming the installed binary. With
// `server`, Claude Code gets the hosted plugin, and omp and pi the hosted
// extension and its config, with no entries, instead.
function expectRegistered(server?: string): void {
  // A compiled binary's execPath is its resolved path.
  const exe = realpathSync(join(bin, "grayboard"));
  const argv = readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n");
  if (server) {
    expect(argv).toEqual([`claude plugin marketplace add ${REPO}`, "claude plugin marketplace update grayboard",
      `claude plugin install grayboard@grayboard --config server_url=${server}/mcp`, "claude mcp remove --scope user grayboard"]);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  } else {
    expect(argv).toEqual(["claude mcp remove --scope user grayboard", `claude mcp add --scope user grayboard -- ${exe} mcp`]);
    expect(json(".claude", "settings.json").hooks).toEqual(claudeHooks([exe]));
  }
  if (server) {
    // opencode reaches a server only through its hosted entry (setup-opencode), which setup doesn't write (#282).
    expect(existsSync(join(home, ".config", "opencode", "opencode.json"))).toBe(false);
    expect(existsSync(join(home, ...ADAPTERS.opencode))).toBe(false);
  } else {
    // Disabled: the opencode and local omp and pi adapters serve the tools and read their command here.
    expect(json(".config", "opencode", "opencode.json").mcp.grayboard).toEqual({ type: "local", command: [exe, "mcp"], enabled: false, environment: { BUS_PUSH: "off" } });
    for (const harness of ["omp", "opencode", "pi"] as const) expect(readFileSync(join(home, ...ADAPTERS[harness]), "utf8"), harness).toBe(harness === "omp" ? adapterBundle("omp", "local") : adapterSource(harness));
  }
  if (server) {
    for (const [harness, dot] of [["omp", ".omp"], ["pi", ".pi"]] as const) {
      const entry = existsSync(join(home, dot, "agent", "mcp.json")) ? json(dot, "agent", "mcp.json").mcpServers?.grayboard : undefined;
      expect(entry, harness).toBeUndefined();
      expect(existsSync(join(home, ...ADAPTERS[harness])), harness).toBe(false);
      expect(readFileSync(join(home, dot, "agent", "extensions", "grayboard.js"), "utf8"), harness).toBe(adapterBundle(harness));
      expect(json(dot, "agent", "grayboard", "config.json"), harness).toEqual({ url: `${server}/mcp` });
    }
  } else {
    for (const dot of [".omp", ".pi"]) expect(json(dot, "agent", "mcp.json").mcpServers.grayboard, dot).toEqual({ command: exe, args: ["mcp"], enabled: false, env: { BUS_PUSH: "off" } });
    for (const dot of [".omp", ".pi"]) expect(existsSync(join(home, dot, "agent", "extensions", "grayboard.js")), dot).toBe(false);
  }
}

test("install.sh installs the latest release; setup --local registers it with every harness", async () => {
  label = "install-setup-local";
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built } });
  expect(await expectOk(install())).toContain(`installing ${TAG}`);
  expect(releases.requests).toEqual(expect.arrayContaining([`HEAD /${REPO}/releases/latest`, `GET /${REPO}/releases/download/${TAG}/${ASSET}`]));
  expect((await expectOk(grayboard("--version"))).trim()).toBe(pkg.version);

  writeOldEntries(realpathSync(join(bin, "grayboard")), { GRAYBOARD_X: "1" });
  const out = await expectOk(grayboard("setup", "-y", "--local"));
  expect(out).toContain("Using local mode.");
  expect(out).toContain(`The repo's name (in ~/code/api, "api") is suggested first. To bind a name at start, set BUS_IDENTITY in the launch command.`);
  expect(out).toContain(`Registered in ${join(home, ".config", "opencode", "opencode.json")} (disabled: the plugin serves the tools)`);
  expect(out).toContain(`Registered in ${join(home, ".pi", "agent", "mcp.json")} (disabled: the extension serves the tools)`);
  expectRegistered();
  expect(existsSync(CREDENTIALS())).toBe(false);
}, 60_000);

test("setup --server keeps the sign-in at mode 600; logout truncates it; setup --local removes it", async () => {
  label = "setup-server-logout";
  const server = await TestServer.open();
  srv = server;
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built } });
  await expectOk(install({ GRAYBOARD_VERSION: TAG }));
  await expectOk(grayboard("login", "--dev", "you@example.com", "--server", server.base));
  expect(statSync(CREDENTIALS()).mode & 0o777).toBe(0o600);

  const setup = await expectOk(grayboard("setup", "-y", "--server", server.base));
  expect(setup).toContain(`Signed in to ${server.base} as you@example.com.`);
  expect(setup).toContain(`grayboard setup-opencode --url ${server.base}/mcp`);
  // The closing tip (#544 item 5): no repo-name suggestion on a server, and OpenCode's start name is setup-opencode's.
  expect(setup).toContain("To bind a name at start, set BUS_IDENTITY in the launch command (OpenCode: grayboard setup-opencode --name).");
  expect(setup).not.toContain("is suggested first");
  expectRegistered(server.base);

  await expectOk(grayboard("logout"));
  // Still there, so the server-mode commands stay in server mode and say why they can't run.
  expect(statSync(CREDENTIALS()).size).toBe(0);
  expect(statSync(CREDENTIALS()).mode & 0o777).toBe(0o600);
  const claims = await grayboard("claims");
  expect(claims.code).not.toBe(0);
  expect(claims.err).toContain("grayboard login");

  await expectOk(grayboard("setup", "-y", "--local"));
  expect(existsSync(CREDENTIALS())).toBe(false);
}, 60_000);

// `update` from a build of this tree versioned 0.0.0, so this tree's own
// selfUpdate — the one that verifies the signed SHA256SUMS (#162) and the
// release digest (#173) — is what runs. Each refusal keeps the old binary.
test("update verifies the signed SHA256SUMS and the API digest before replacing anything", async () => {
  label = "update-verify";
  const v0 = await buildCli(join(dir, "grayboard-v0.0.0"), { version: "0.0.0", keys: testKeys() });
  mkdirSync(bin, { recursive: true });
  const installed = async (): Promise<string> => (await expectOk(grayboard("--version"))).trim();
  const reinstallV0 = () => {
    copyFileSync(v0, join(bin, "grayboard"));
    chmodSync(join(bin, "grayboard"), 0o755);
  };
  const serve = (asset: string, opts: ConstructorParameters<typeof ReleaseServer>[3] = {}) => {
    releases?.stop();
    releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: asset } }, opts);
  };
  const good = signSums(TAG, { [ASSET]: built });
  const badTag = "v9.9.9/../../x";
  const refusals: [string, () => void, string][] = [
    ["a bad signature", () => serve(built, { signed: { [TAG]: { sig: sign("other\n") } } }), "the signature doesn't verify against SHA256SUMS"],
    ["a missing .sig", () => serve(built, { signed: { [TAG]: { sig: null } } }), `couldn't fetch the ${TAG} SHA256SUMS.sig`],
    ["a missing SHA256SUMS", () => serve(built, { signed: { [TAG]: { sums: null } } }), `couldn't fetch the ${TAG} SHA256SUMS from `],
    ["an unknown key id", () => serve(built, { signed: { [TAG]: signSums(TAG, { [ASSET]: built }, testKey("c")) } }), `unknown key id ${testKey("c").id}`],
    ["another release's SHA256SUMS", () => serve(built, { signed: { [TAG]: signSums("v0.0.1", { [ASSET]: built }) } }), `SHA256SUMS is signed for v0.0.1, not ${TAG}`],
    ["a binary SHA256SUMS doesn't list", () => serve(built, { signed: { [TAG]: signSums(TAG, {}) } }), `SHA256SUMS lists no ${ASSET}`],
    // The forged asset: replaced, with the API digest GitHub recomputed for it.
    ["a binary that doesn't match SHA256SUMS", () => serve(v0, { signed: { [TAG]: good } }), "but SHA256SUMS lists"],
    ["an API digest that doesn't match", () => serve(built, { digests: { [TAG]: { [ASSET]: `sha256:${"0".repeat(64)}` } } }), `but the release API lists sha256:${"0".repeat(64)}`],
    ["a signed binary that doesn't report the tag", () => serve(v0), `reports '0.0.0', not ${TAG}`],
    // #316: a broken or hostile origin is refused by name before it fills memory.
    ["an oversized SHA256SUMS", () => serve(built, { signed: { [TAG]: { sums: "x".repeat(64 * 1024 + 1) } } }), "is larger than 65536 bytes"],
    ["a binary larger than the API lists", () => serve(built, { sizes: { [TAG]: { [ASSET]: 1024 } } }), "is larger than 1024 bytes"],
    ["an API size over the binary cap", () => serve(built, { sizes: { [TAG]: { [ASSET]: 512 * 1024 * 1024 + 1 } } }), `the release API lists ${ASSET} at ${512 * 1024 * 1024 + 1} bytes, over ${512 * 1024 * 1024}`],
    // Checked before the tag reaches a URL or the temp file's name.
    ["a latest tag that isn't a release tag", () => {
      releases?.stop();
      releases = new ReleaseServer(REPO, badTag, { [badTag]: { [ASSET]: built } });
    }, `the latest release's tag "${badTag}" isn't a release tag`],
  ];
  for (const [what, setup, why] of refusals) {
    setup();
    reinstallV0();
    const r = await grayboard("update");
    expect(r.code, `${what}: ${r.out}${r.err}`).not.toBe(0);
    expect(r.err, what).toContain(why);
    expect(r.err, what).toContain("not updating");
    expect(await installed(), what).toBe("0.0.0");
  }

  // Either listed key lets the update land, and it names the key.
  for (const key of ["a", "b"]) {
    serve(built, { signed: { [TAG]: signSums(TAG, { [ASSET]: built }, testKey(key)) } });
    reinstallV0();
    const out = await expectOk(grayboard("update"));
    expect(out).toContain(`Updated grayboard 0.0.0 → ${TAG} from ${releases!.url} (SHA256SUMS signed by key ${testKey(key).id}).`);
    expect(await installed()).toBe(pkg.version);
  }
  expect(releases!.requests).toEqual(expect.arrayContaining([`GET /repos/${REPO}/releases/latest`, `GET /${REPO}/releases/download/${TAG}/SHA256SUMS.sig`, `GET /${REPO}/releases/download/${TAG}/${ASSET}`]));
}, 120_000);

// The inverse: a build carrying the real list (as release.yml builds) doesn't
// trust the test keys, and no test key id is in it.
test("a CLI built with the real key list refuses a test-signed release", async () => {
  label = "update-real-keys";
  const real = await buildCli(join(dir, "grayboard-real"), { version: "0.0.0" });
  const bytes = readFileSync(real);
  for (const k of ["a", "b", "c"]) expect(bytes.includes(testKey(k).id)).toBe(false);
  for (const id of Object.keys(RELEASE_KEYS)) expect(bytes.includes(id)).toBe(true);
  mkdirSync(bin, { recursive: true });
  copyFileSync(real, join(bin, "grayboard"));
  chmodSync(join(bin, "grayboard"), 0o755);
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built } });
  const r = await grayboard("update");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain(`SHA256SUMS.sig: unknown key id ${testKey("a").id}`);
  expect((await expectOk(grayboard("--version"))).trim()).toBe("0.0.0");
}, 60_000);

test(`update from ${FROM} replaces it with the build under test and refreshes its adapters`, async () => {
  label = `update-from-${FROM}`;
  if (signedRelease(FROM)) {
    // A signed release trusts only the real keys, which no test can sign
    // with (#420): its own update reaches verification and refuses the
    // test-signed build, and a build of this tree takes the replacing leg.
    releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built }, [FROM]: { [ASSET]: (await releaseBinaries(FROM)).cli } });
    await expectOk(install({ GRAYBOARD_VERSION: FROM }));
    const r = await grayboard("update");
    expect(r.code, `${r.out}${r.err}`).not.toBe(0);
    expect(r.err).toContain(`SHA256SUMS.sig: unknown key id ${testKey("a").id}`);
    expect(releases.requests).toContain(`GET /${REPO}/releases/download/${TAG}/SHA256SUMS.sig`);
    expect((await expectOk(grayboard("--version"))).trim()).toBe(FROM.slice(1));
    releases.stop();
    rmSync(bin, { recursive: true, force: true });
  }
  const old = { tag: "v0.0.0", cli: await buildCli(join(dir, "grayboard-v0.0.0"), { version: "0.0.0", keys: testKeys() }) };
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built }, [old.tag]: { [ASSET]: old.cli } });
  await expectOk(install({ GRAYBOARD_VERSION: old.tag }));
  expect((await expectOk(grayboard("--version"))).trim()).toBe(old.tag.slice(1));

  // An adapter the old release installed, one a checkout links in on purpose, and one never installed.
  const omp = join(home, ...ADAPTERS.omp);
  mkdirSync(join(omp, ".."), { recursive: true });
  writeFileSync(omp, "// stale");
  const opencode = join(home, ...ADAPTERS.opencode);
  mkdirSync(join(opencode, ".."), { recursive: true });
  writeFileSync(join(dir, "checkout.ts"), "// mine");
  symlinkSync(join(dir, "checkout.ts"), opencode);
  // Their entries stay as they are: the checkout's adapter, or none, is what reads them.
  const exe = realpathSync(join(bin, "grayboard"));
  writeOldEntries(exe);
  const entries = [json(".config", "opencode", "opencode.json"), json(".pi", "agent", "mcp.json")];
  // omp's enabled entry from before #523, when omp's client served its tools: its adapter now reads it, disabled.
  const ompMcp = join(home, ".omp", "agent", "mcp.json");
  writeFileSync(ompMcp, JSON.stringify({ mcpServers: { grayboard: { command: exe, args: ["mcp"] } } }));
  // Claude Code set up before #551: the user-scope entry and the title hook alone, beside a hook of the user's.
  const own = { matcher: "Bash", hooks: [{ type: "command", command: "~/.claude/hooks/bash.sh" }] };
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { grayboard: { type: "stdio", command: exe, args: ["mcp"] } } }));
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup|resume|fork", hooks: [{ type: "command", command: `${exe} session-start`, timeout: 10 }] }], PreToolUse: [own] } }));

  const out = await expectOk(grayboard("update"));
  expect(out).toContain(`Updated grayboard ${old.tag.slice(1)} → ${TAG} from ${releases.url}`);
  expect(out).toContain(`Refreshed ${omp}`);
  expect(releases.requests).toEqual(expect.arrayContaining([`GET /repos/${REPO}/releases/latest`, `GET /${REPO}/releases/download/${TAG}/${ASSET}`]));
  expect((await expectOk(grayboard("--version"))).trim()).toBe(pkg.version);
  expect(readFileSync(omp, "utf8")).toBe(adapterBundle("omp", "local"));
  expect(lstatSync(opencode).isSymbolicLink()).toBe(true);
  expect(readlinkSync(opencode)).toBe(join(dir, "checkout.ts"));
  expect(existsSync(join(home, ...ADAPTERS.pi))).toBe(false);
  expect([json(".config", "opencode", "opencode.json"), json(".pi", "agent", "mcp.json")]).toEqual(entries);
  expect(json(".omp", "agent", "mcp.json").mcpServers.grayboard).toEqual({ command: exe, args: ["mcp"], enabled: false, env: { BUS_PUSH: "off" } });
  expect(out.match(/Disabled the grayboard entry in .*/g)).toEqual([`Disabled the grayboard entry in ${ompMcp} (the adapter serves the tools)`]);
  expect(out).toContain(`Installed grayboard's hooks in ${join(home, ".claude", "settings.json")}`);
  const hooks = claudeHooks([exe]);
  expect(json(".claude", "settings.json").hooks).toEqual({ ...hooks, PreToolUse: [own, ...hooks.PreToolUse!] });
}, 60_000);

// The plugin's pin merges after the release, so an update that finds the CLI
// current still updates the plugin, and compares the marketplace's pin, the
// installed plugin and the CLI (#511).
test("update with the CLI already current still updates an enabled Claude Code plugin, and says when its pin hasn't merged", async () => {
  label = "update-current-plugin";
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built } });
  await expectOk(install({ GRAYBOARD_VERSION: TAG }));
  mkdirSync(join(home, ".grayboard"), { recursive: true });
  writeFileSync(CREDENTIALS(), JSON.stringify({ server: "http://127.0.0.1:9", session_token: "t", user_email: "you@example.com" }), { mode: 0o600 });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "grayboard@grayboard": true } }));
  // The marketplace's checkout holds the catalog; the stub lists it and reports the installed version from a file.
  const market = join(dir, "marketplace");
  const pin = (ref: string, installed: string) => {
    mkdirSync(join(market, ".claude-plugin"), { recursive: true });
    writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "grayboard", plugins: [{ name: "grayboard", source: { source: "git-subdir", ref } }] }));
    writeFileSync(join(dir, "installed"), installed);
  };
  writeFileSync(join(dir, "stubs", "claude"), `#!/bin/sh\necho "claude $*" >> "${join(dir, "argv.log")}"\n` +
    `[ "$*" = "plugin marketplace list --json" ] && echo '[{"name":"grayboard","source":"github","installLocation":"${market}"}]'\n` +
    `[ "$*" = "plugin list --json" ] && echo "[{\\"id\\":\\"grayboard@grayboard\\",\\"version\\":\\"$(cat "${join(dir, "installed")}")\\",\\"scope\\":\\"user\\"}]"\nexit 0\n`);
  const argv = () => {
    const lines = readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n");
    rmSync(join(dir, "argv.log"));
    return lines;
  };
  const steps = ["claude plugin marketplace update grayboard", "claude plugin update grayboard@grayboard", "claude plugin marketplace list --json", "claude plugin list --json"];

  // The release published; its pin hasn't merged, so the plugin stays a release behind.
  pin("v0.0.1", "0.0.1");
  const before = await expectOk(grayboard("update"));
  expect(before).toContain(`grayboard ${pkg.version} is the latest release (${releases.url})`);
  expect(argv()).toEqual(steps);
  expect(before).toContain(`The marketplace pins the plugin at 0.0.1, older than this grayboard (${pkg.version}): the plugin pin for ${TAG} hasn't merged into the marketplace yet.`);
  // The pin merged: the next update, with the CLI still current, brings the plugin to it.
  pin(TAG, pkg.version);
  const after = await expectOk(grayboard("update"));
  expect(after).toContain(`grayboard ${pkg.version} is the latest release`);
  expect(argv()).toEqual(steps);
  expect(after).not.toContain("The marketplace pins");
}, 60_000);

test("refresh-adapters disables the grayboard entry of each adapter it rewrites, once", async () => {
  label = "refresh-adapters-entries";
  releases = new ReleaseServer(REPO, TAG, { [TAG]: { [ASSET]: built } });
  await expectOk(install({ GRAYBOARD_VERSION: TAG }));
  const exe = realpathSync(join(bin, "grayboard"));
  for (const h of ["opencode", "pi"] as const) {
    mkdirSync(join(home, ...ADAPTERS[h], ".."), { recursive: true });
    writeFileSync(join(home, ...ADAPTERS[h]), "// stale");
  }
  writeOldEntries(exe, { GRAYBOARD_X: "1" });
  const oc = join(home, ".config", "opencode", "opencode.json");
  const pi = join(home, ".pi", "agent", "mcp.json");

  const out = await expectOk(grayboard("refresh-adapters"));
  expect(out).toContain(`Disabled the grayboard entry in ${oc} (the adapter serves the tools)`);
  expect(out).toContain(`Disabled the grayboard entry in ${pi} (the adapter serves the tools)`);
  // The entry's own command and environment are kept; pi's exposure goes with the tools.
  expect(json(".config", "opencode", "opencode.json").mcp.grayboard).toEqual({ type: "local", command: [exe, "mcp"], enabled: false, environment: { BUS_PUSH: "off", GRAYBOARD_X: "1" } });
  expect(json(".pi", "agent", "mcp.json").mcpServers.grayboard).toEqual({ command: exe, args: ["mcp"], enabled: false, env: { BUS_PUSH: "off", GRAYBOARD_X: "1" } });

  expect(await expectOk(grayboard("refresh-adapters"))).not.toContain("Disabled the grayboard entry");
}, 60_000);

// #1735 acceptance 7: on a 4.0.1 install (the last release that sends no Grayboard-Release), once the floor release's
// plugin pin has merged, `grayboard update` moves the binary and the Claude Code plugin to that release, and both then
// pass the server's floor. The 4.0.1 side is 4.0.1's own CLI, compiled from its release source to trust the test keys
// (a signed release trusts only the real keys, #420), so its own update code downloads, verifies and replaces, then
// runs the new binary's refresh-adapters. The floor release is this tree, built as 4.1.0. Claude Code is the stub:
// it lists the marketplace checkout's pin, and its `plugin update` installs that pin, as the real one does.
test("4.0.1's own update moves the binary and the Claude Code plugin to the floor release, and both then pass the gate", async () => {
  label = "update-past-floor";
  const OLD = "v4.0.1", NEXT = "v4.1.0", email = "alice@example.com";
  const source = await releaseSource(OLD, ["src", "package.json", "adapters/hosted-core", "adapters/pi-family", "adapters/pi", "adapters/omp", "adapters/opencode", "plugins", "assets"]);
  const old = await buildCli(join(dir, "grayboard-v4.0.1"), { root: source, keys: testKeys() });
  const next = await buildCli(join(dir, "grayboard-v4.1.0"), { version: NEXT.slice(1), keys: testKeys() });
  releases = new ReleaseServer(REPO, NEXT, { [NEXT]: { [ASSET]: next }, [OLD]: { [ASSET]: old } });
  await expectOk(install({ GRAYBOARD_VERSION: OLD }));
  expect((await expectOk(grayboard("--version"))).trim()).toBe(OLD.slice(1));

  const hosted = await hostedServer({}, email);
  srv = hosted;
  mkdirSync(join(home, ".grayboard"), { recursive: true });
  writeFileSync(CREDENTIALS(), JSON.stringify({ server: hosted.issuer, session_token: await hosted.login(email), user_email: email }), { mode: 0o600 });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "grayboard@grayboard": true } }));
  // The pin merged: the marketplace's default branch names the floor release. The installed plugin is still 4.0.1's.
  const market = join(dir, "marketplace"), installed = join(dir, "installed");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "grayboard", plugins: [{ name: "grayboard", source: { source: "git-subdir", ref: NEXT } }] }));
  writeFileSync(installed, OLD.slice(1));
  writeFileSync(join(dir, "stubs", "claude"), `#!/bin/sh\necho "claude $*" >> "${join(dir, "argv.log")}"\n` +
    `[ "$*" = "plugin marketplace list --json" ] && echo '[{"name":"grayboard","source":"github","installLocation":"${market}"}]'\n` +
    `[ "$*" = "plugin update grayboard@grayboard" ] && printf '%s' "${NEXT.slice(1)}" > "${installed}"\n` +
    `[ "$*" = "plugin list --json" ] && echo "[{\\"id\\":\\"grayboard@grayboard\\",\\"version\\":\\"$(cat "${installed}")\\",\\"scope\\":\\"user\\"}]"\nexit 0\n`);
  // The plugin's wire at a release: this tree's hosted core, naming that release, as the pinned plugin's bundle does.
  const { token } = await issueOAuth(hosted.app.repo, hosted.resource, email, ["grayboard:tools", "grayboard:delivery"], Date.now(), "grayboard-claude-code");
  const pluginConnects = async (release: string) => {
    const wire = new Wire({ url: `${hosted.issuer}/mcp`, client: { name: "grayboard-claude-code", version: release } }, { token: async () => token }, AbortSignal.timeout(10_000));
    try { return await wire.connect().then(() => "connected", (error: unknown) => (error as Error).message); }
    finally { await wire.close().catch(() => {}); }
  };

  // Before: 4.0.1's CLI sends no release and is refused with the floor's message.
  const before = await grayboard("whoami");
  expect(before.code, before.out).not.toBe(0);
  expect(before.err).toContain(outdatedMessage(null, MIN_CLIENT_RELEASE));
  writeFileSync(join(dir, "before.log"), before.err);

  const out = await expectOk(grayboard("update"));
  writeFileSync(join(dir, "update.log"), out);
  expect(out).toContain(`Updated grayboard ${OLD.slice(1)} → ${NEXT} from ${releases.url}`);
  expect(releases.requests).toEqual(expect.arrayContaining([`GET /${REPO}/releases/download/${NEXT}/SHA256SUMS.sig`, `GET /${REPO}/releases/download/${NEXT}/${ASSET}`]));
  expect((await expectOk(grayboard("--version"))).trim()).toBe(NEXT.slice(1));
  // The new binary's refresh-adapters moved the plugin to the pin, and found pin, plugin and CLI in step.
  const argv = readFileSync(join(dir, "argv.log"), "utf8").trim().split("\n");
  expect(argv).toEqual(expect.arrayContaining(["claude plugin marketplace update grayboard", "claude plugin update grayboard@grayboard"]));
  expect(readFileSync(installed, "utf8")).toBe(NEXT.slice(1));
  expect(out).not.toContain("The marketplace pins");

  // After: the CLI and the plugin, both at the floor release, pass the gate.
  const after = await expectOk(grayboard("whoami"));
  expect(after).toContain(email);
  const plugin = await pluginConnects(readFileSync(installed, "utf8"));
  writeFileSync(join(dir, "after.log"), `${after}plugin ${readFileSync(installed, "utf8")}: ${plugin}\n`);
  expect(plugin).toBe("connected");
}, 120_000);
