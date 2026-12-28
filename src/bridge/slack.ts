// `grayboard bridge slack`: one human's grayboard handle, relayed to one
// private Slack channel. See docs/slack-bridge.md.
//
// The bridge is an MCP client of its own `grayboard mcp` child, run as the
// human's handle with BUS_HUMAN=1, the way the pi adapter runs one for pi. It
// gets the same pushes an agent session gets and acts only through the same
// tools, so roster checks, wakeups, and identity uniqueness come for free.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { busMode } from "../cli/api.ts";
import { humanHandles } from "../core/boards.ts";
import { declareLocalHuman } from "../local/binding.ts";
import { deliverEnded } from "../local/wakeup.ts";
import { localDbPath, openLocalDb } from "../local/open.ts";
import { aliasByIdIn, aliasPrefixProbes, postableBoards, rankReach } from "../core/reach.ts";
import { openReader } from "../core/sqlite.ts";
import { sockDir } from "../shared/sockdir.ts";
import { ConfigError, configPath, loadConfig } from "./config.ts";
import { Relay, lateAnswer, type Bus, type ChannelParams } from "./relay.ts";
import { SocketMode } from "./socket.ts";
import { ephemeralAck } from "./views.ts";
import { Store } from "./store.ts";
import { SlackError, SlackWeb } from "./web.ts";
import pkg from "../../package.json" with { type: "json" };

const log = (msg: string) => console.error(`[grayboard slack] ${msg}`);
const debug = process.env.GRAYBOARD_SLACK_DEBUG ? (msg: string) => log(`debug: ${msg}`) : undefined;

export type BridgeHandle = { stop: () => Promise<void>; done: Promise<number> };

// The child's BUS_HUMAN=1 only asserts that its handle is the declared human,
// so declare it here, on the human's side of the tool boundary: on first run
// if nobody is declared, refused if someone else is.
async function declareBridgeHuman(handle: string, env: Record<string, string | undefined>): Promise<void> {
  const { db, ended } = openLocalDb(localDbPath(env));
  try {
    await deliverEnded(db, ended, sockDir(env));
    const humans = humanHandles(db);
    if (humans.length === 0) await declareLocalHuman(db, handle, sockDir(env));
    else if (!humans.includes(handle)) {
      throw new ConfigError(`"${humans[0]}" is the declared human handle, but ${configPath(env)} says "${handle}"; fix one (grayboard human <handle>)`);
    }
  } finally {
    db.close();
  }
}

/**
 * Start the bridge. `mcp` is how to run `grayboard mcp`. Resolves once it's
 * connected to both sides; `done` settles with the exit code when it stops.
 * `mode: "local"` pins the child to the local bus on a signed-in machine.
 */
export async function startSlackBridge(
  mcp: { command: string; args: string[] },
  env: Record<string, string | undefined> = process.env,
  mode?: "local",
): Promise<BridgeHandle> {
  // On a server, only the server can vouch that a handle is a human; this
  // bridge would relay fine but its messages would arrive unmarked.
  if (mode !== "local" && busMode(env) === "server") {
    throw new ConfigError("the Slack bridge runs in local mode only; on a grayboard server, use its Slack app instead (grayboard slack link). To relay this machine's local bus instead, pass --mode local");
  }
  const cfg = loadConfig(env);
  await declareBridgeHuman(cfg.handle, env);
  const web = new SlackWeb(cfg.botToken, cfg.apiUrl);
  const app = new SlackWeb(cfg.appToken, cfg.apiUrl);

  const me = await web.call<{ user_id: string; team?: string }>("auth.test");
  const store = new Store(cfg.dbPath);
  // declareBridgeHuman opened the bus, so its schema exists for a read-only connection.
  const reader = openReader(localDbPath(env));
  // Files cross the tool boundary as paths, the way an agent's do, through
  // one private directory the bridge owns and declares to its child as an
  // attach root; nothing else under the temp directory is readable to it.
  // Resolved, as the child compares resolved paths.
  const scratchRoot = realpathSync(await mkdtemp(join(tmpdir(), "grayboard-slack-")));

  let finish!: (code: number) => void;
  const done = new Promise<number>((r) => (finish = r));
  let stopping = false;
  let socket: SocketMode | null = null;
  let relay: Relay | null = null;
  const client = new Client({ name: "grayboard-slack", version: pkg.version });

  const stop = async (code = 0, reason?: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (reason) log(reason);
    socket?.stop();
    relay?.stop();
    await client.close().catch(() => {});
    await relay?.settled();
    store.close();
    reader.close();
    await rm(scratchRoot, { recursive: true, force: true });
    finish(code);
  };

  const call: Bus["call"] = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text?: string }[]).find((c) => c.type === "text")?.text ?? "";
    // The scratch path means nothing to the Slack owner the error goes to.
    if (r.isError) {
      const raw = text.replace(/^error:\s*/, "").replaceAll(`${scratchRoot}/`, "");
      // An undeliverable session's refusal reads `<code>: <detail>` (core/session_end.ts Undeliverable); the relay words
      // a few codes (#428). The code travels apart and the Slack reader sees the detail alone, as from the org bridge
      // (#779). Other refusals carry their code in structuredContent (local/mcp.ts refusal): not_found starts
      // did-you-mean (#1736).
      const prefixed = /^(id_ended|not_found|no_delivery|child_session): /.exec(raw)?.[1];
      if (prefixed) return { ok: false, error: raw.slice(prefixed.length + 2), code: prefixed };
      const code = (r.structuredContent as { code?: unknown } | undefined)?.code;
      return typeof code === "string" ? { ok: false, error: raw, code } : { ok: false, error: raw };
    }
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: true, value: text };
    }
  };
  // A subdirectory of the scratch root per call, removed once it returns.
  const scratch = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(scratchRoot, "call-"));
    try {
      return await use(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const bus: Bus = {
    call,
    attachment: (id) =>
      scratch(async (dir) => {
        const r = await call("attachment_get", { id, dir });
        if (!r.ok) throw new Error(r.error);
        const v = r.value as { path: string; filename: string; type: string; size: number; sha256: string };
        return { id, filename: v.filename, type: v.type, size: v.size, sha256: v.sha256, data: new Uint8Array(await readFile(v.path)) };
      }),
    withFiles: (files, send) =>
      scratch(async (dir) => {
        // One directory per file, so two files of the same name keep it.
        const paths: string[] = [];
        for (const [i, f] of files.entries()) {
          await mkdir(join(dir, String(i)));
          const path = join(dir, String(i), f.filename);
          await writeFile(path, f.data, { mode: 0o600 });
          paths.push(path);
        }
        return send({ attachments: paths });
      }),
    // Local mode is one user's: every handle is reachable, so the probes run with no predicate and no own scope, on a
    // read-only connection to the bus the child serves. Ranked without presence: local presence is a probe of each peer's
    // wakeup socket, which wakes it, too much for a keystroke.
    reachable: async (prefix, limit) =>
      rankReach(aliasPrefixProbes(reader, { prefix, limit }), { own: null, online: () => false, limit }),
    reachableById: async (id) => aliasByIdIn(reader, id),
    postable: async (prefix, limit) => postableBoards(reader, { prefix, limit }),
  };

  relay = new Relay(store, bus, web, {
    channel: cfg.channel,
    command: cfg.command,
    bot: me.user_id,
    owner: cfg.owner,
    log,
    debug,
    onFatal: (reason) => void stop(1, `stopping: ${reason}`),
    // Local mode has no audit log; the bridge's log is the trail.
    onFileSent: (f) => log(`attachment ${f.attachment} (sha256 ${f.sha256}) → Slack file ${f.slack_file} in thread ${f.thread_ts ?? "unknown"}`),
    home: "this bridge's channel",
    onCommandOutcome: (r) =>
      log(`${r.kind} ${r.callback_id ?? r.verb}${r.target ? ` → ${r.target}` : ""}: ${r.outcome}${r.code ? ` (${r.code})` : ""}`),
  });

  // Pushes can arrive as soon as the handshake completes.
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === "notifications/claude/channel") relay!.notify(n.params as ChannelParams);
  };
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  delete childEnv.BUS_PUSH;
  childEnv.BUS_IDENTITY = cfg.handle;
  childEnv.BUS_HUMAN = "1";
  childEnv.BUS_ATTACH_ROOTS = [childEnv.BUS_ATTACH_ROOTS, scratchRoot].filter(Boolean).join(delimiter);
  const args = mode === "local" ? [...mcp.args, "--mode", "local"] : mcp.args;
  const transport = new StdioClientTransport({ command: mcp.command, args, env: childEnv, stderr: "inherit" });
  try {
    await client.connect(transport);
  } catch (e) {
    store.close();
    reader.close();
    await rm(scratchRoot, { recursive: true, force: true });
    throw new Error(`couldn't start grayboard as "${cfg.handle}" (is another session using that handle?): ${(e as Error).message}`);
  }
  // Without the child, nothing reaches the bus: exit and let a supervisor restart us.
  client.onclose = () => void stop(1, "the grayboard session exited");

  void relay.drain(); // anything left from a previous run

  socket = new SocketMode({
    open: async () => (await app.call<{ url: string }>("apps.connections.open")).url,
    onEvent: (payload) => relay!.onEvent(payload),
    // Commands and pickers answer only the owner, as messages do; anyone else gets an empty ack (#1736 §7).
    onEnvelope: async (type, payload) => {
      const user = type === "slash_commands" ? payload.user_id : payload.user?.id;
      if (user !== cfg.owner) return undefined;
      if (type === "interactive") return relay!.onInteraction(payload);
      if (payload.command !== cfg.command) {
        log(`config: Slack sent ${String(payload.command)}, but slack.json's command is ${cfg.command}; fix the manifest or the config`);
        return ephemeralAck(`this bridge answers ${cfg.command}`);
      }
      return relay!.onCommand(payload);
    },
    onUnacked: (type, payload, answer) => void lateAnswer(web, type, payload, answer, { channel: cfg.channel, user: cfg.owner }, log),
    onFatal: (reason) => void stop(1, `stopping: ${reason}`),
    log,
    debug,
  });
  try {
    await socket.start();
  } catch (e) {
    await stop(1);
    throw e;
  }
  log(`relaying grayboard "${cfg.handle}" ⇄ Slack channel ${cfg.channel} as bot ${me.user_id}${me.team ? ` (${me.team})` : ""}`);
  return { stop: () => stop(0), done };
}

/** CLI entry: run until stopped; exit nonzero on failure so a supervisor restarts it. */
export async function runSlackBridge(mcp: { command: string; args: string[] }, mode?: "local"): Promise<never> {
  let bridge: BridgeHandle;
  try {
    bridge = await startSlackBridge(mcp, process.env, mode);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof SlackError) log(e.message);
    else log(String((e as Error).message ?? e));
    process.exit(1);
  }
  const quit = () => void bridge.stop();
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  process.exit(await bridge.done);
}
