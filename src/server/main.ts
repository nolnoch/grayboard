import "./zod_config.ts";
import pkg from "../../package.json" with { type: "json" };
import { describeBlobs, describeReauth, describeStore, loadConfig } from "./config.ts";
import { pgTlsMode } from "./store/pg/sql.ts";
import { StartFailed, startServer } from "./app.ts";
import { lockPath } from "./sqlite_guards.ts";
import { DatabaseOpenError, openRepo } from "./open_repo.ts";
import { BUILTIN_CLIENT_IDS } from "./oauth-config.ts";
import { MIN_CLIENT_RELEASE } from "../shared/release.ts";

// Before loadConfig, which refuses to run without the server's env.
if (process.argv.includes("--version")) {
  console.log(pkg.version);
  process.exit(0);
}
// The client release floor this release enforces (#1735): install.sh refuses to install a server whose floor is past
// the Claude Code plugin pin, since `grayboard update` can't move the plugin beyond it. The compiled floor, not
// GRAYBOARD_MIN_CLIENT_RELEASE, which is the deployment's own choice.
if (process.argv.includes("--min-client-release")) {
  console.log(MIN_CLIENT_RELEASE);
  process.exit(0);
}

const config = loadConfig();
// The open migrates a Postgres store (#807 P3 C11b): a failure there is a failed startup, before anything listens.
let repo;
try {
  // A Postgres server that lost its instance lock (#1754) exits at once, without stop(): another server may be
  // serving, so this one writes nothing more, its shutdown writes included. In-flight transactions roll back.
  repo = await openRepo(config, {
    instanceLock: {
      onLost(error) {
        console.error(`grayboard server: lost the instance lock: ${error.message}; exiting so two servers never serve one database`);
        process.exit(1);
      },
    },
  });
} catch (e) {
  // Only the database half names the store (#1609): an attachment store's or STS's refusal names itself.
  const where = e instanceof DatabaseOpenError ? `opening ${describeStore(config.store)}: ` : "";
  const cause = e instanceof DatabaseOpenError ? e.cause : e;
  console.error(`grayboard server: startup failed: ${where}${(cause as Error)?.stack ?? cause}`);
  process.exit(1);
}
let started;
try {
  started = startServer(config, { repo });
} catch (e) {
  // A listener that failed to open (a port in use): the unwind closes the database before the process exits (#1612).
  // Logged first: the unwind has no deadline, and a hung one must not hide why the start failed.
  const cause = e instanceof StartFailed ? e.cause : e;
  console.error(`grayboard server: startup failed: ${(cause as Error)?.stack ?? cause}`);
  if (e instanceof StartFailed) await e.stopped;
  process.exit(1);
}
const { server, stop, metrics, ready } = started;

// Handlers go in before the listening line: a supervisor (or test) that
// signals on seeing it must reach shutdown, not the default kill (#422).
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    await stop();
  } catch {
    console.error("grayboard server shutdown failed");
    process.exit(1);
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// The listening line means ready: the startup writes have committed and requests are served (#807 P3 A4).
try {
  await ready;
} catch (e) {
  console.error(`grayboard server: startup failed: ${(e as Error).stack ?? e}`);
  await stop().catch(() => {});
  process.exit(1);
}
console.log(`grayboard server ${pkg.version} listening on port ${server.port}`);
console.log(`grayboard server: store ${describeStore(config.store, { writers: config.databaseWriters, ...(config.store.kind === "postgres" ? { tls: pgTlsMode(config.store.url) } : {}) })}`);
// One server per SQLite file (#1752): the lock openRepo took and holds until shutdown.
if (config.store.kind === "sqlite") console.log(`grayboard server: instance lock ${lockPath(config.store.path)}`);
console.log(`grayboard server: attachments ${describeBlobs(config)}`);
// An unauthenticated listener: say where it bound, every start.
console.log(`grayboard server: metrics ${metrics ? `on ${metrics.hostname}:${metrics.port}` : "off"}`);
// Write-capable hosted clients are a trust decision (#414, #429); say which at every start.
const sourced = (config.oauthClients ?? []).filter(c => c.sessionSource).map(c => c.clientId);
console.log(`grayboard server: operator clients with sessionSource: ${sourced.length ? sourced.join(", ") : "none"}`);
console.log(`grayboard server: built-in clients: ${BUILTIN_CLIENT_IDS.join(", ")}`);
// A provider with no directory check leaves an offboarded user's grants working until the re-auth window ends (#930).
console.log(`grayboard server: IdP re-auth: ${describeReauth(config)}`);
const cimdClients = config.oauthCimdClients ?? [];
console.log(`grayboard server: metadata-document clients: ${cimdClients.length ? cimdClients.join(", ") : "none"}`);
const cimdWrite = config.oauthCimdWriteClients ?? [];
console.log(`grayboard server: metadata-document clients trusted to write: ${cimdWrite.length ? cimdWrite.join(", ") : "none"}`);

