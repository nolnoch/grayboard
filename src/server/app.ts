import { adminPage } from "./admin_page.ts";
import { MAX_BODY_BYTES } from "../core/boards.ts";
import { openDatabase, type Repo } from "./db.ts";
import { sessionEndPort } from "./session_end.ts";
import { createApplication, type ApplicationOptions } from "./application.ts";
import { handleHttp, healthz, isJsonRequest, signInRoute } from "./http.ts";
import type { AdminOverview } from "./admin_api.ts";
import pkg from "../../package.json" with { type: "json" };
import { AuthGate, type Caller } from "./auth_gate.ts";
import { userAgent } from "./audit.ts";
import { inRequest } from "./request_context.ts";
import { createHostedMcp } from "./mcp.ts";
import { IDLE_TIMEOUT_S } from "./hosted-types.ts";
import { createMcpAttachments } from "./mcp-attachments.ts";
import { createOAuthServer, type OAuthOptions } from "./oauth.ts";
import { UploadGate } from "./uploads.ts";
import { startRetentionJobs } from "./retention.ts";
import { createTouchQueue } from "./auth.ts";
import { writeAudit } from "./audit.ts";
import { checkIdpConfig, recheckConfig, type Config } from "./config.ts";
import { defaultProviders } from "./idp.ts";
import { createIdpRecheck } from "./idp_recheck.ts";
import { SlackBridge } from "./slack.ts";
import { lagWindow, queueWaitersNow, refusalCount, REFUSAL_KINDS, serveMetrics, startLagSampler, type Gauges } from "./metrics.ts";
import { testPauseAsync } from "../shared/testpause.ts";
import { settleAll } from "./settle.ts";
import { atSite } from "./store/queue.ts";
import { createTeamOps } from "./team_ops.ts";
import { createClientGate } from "./client_gate.ts";
import { createClientReleaseRecorder } from "./client_releases.ts";
import { createUserActivity } from "./user_activity.ts";
import { MIN_CLIENT_RELEASE, RELEASE } from "../shared/release.ts";
import { SERVER_RELEASE_HEADER } from "../shared/http.ts";
import type { HeartbeatBounds } from "./events.ts";

// A Response built here has mutable headers; one passed through from a fetch() or Response.redirect() doesn't, so it is
// rebuilt around the same body.
function withServerRelease(res: Response, release: string): Response {
  try { res.headers.set(SERVER_RELEASE_HEADER, release); return res; } catch {
    const headers = new Headers(res.headers); headers.set(SERVER_RELEASE_HEADER, release);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export type StartOptions = ApplicationOptions & {
  hostname?: string;
  // Tests skip the nightly retention timer and the revalidate timer.
  background?: boolean;
  retentionFirstDelayMs?: number;
  // Trusted test dependency injection; never populated from configuration.
  oauth?: OAuthOptions;
  // The opened store to serve (openRepo in open_repo.ts, or a test's own makePgRepo); stop() closes it. Without one, startServer opens
  // config.store's SQLite file itself, which only tests rely on: they read the raw handle it exposes as `db`.
  repo?: Repo;
  // How long stop() waits for the requests in flight to finish before it closes the store anyway (#218).
  stopDrainMs?: number;
  // Trusted test injection: an events stream's heartbeat bounds (docs/server-events.md §4), so a test needn't wait 5 s.
  eventsHeartbeat?: HeartbeatBounds;
  // Trusted test injection: the release this server names and judges clients against (#1735), so a test can run a
  // server ahead of its floor. Defaults to this build's.
  release?: string;
};

// stop()'s default drain deadline: inside a supervisor's usual stop grace (systemd's 90 s, Kubernetes' 30 s).
export const STOP_DRAIN_MS = 10_000;

// A start option overrides the config's limit; an explicit undefined one doesn't wipe it (#385 item 14).
export function startLimits(config: Pick<Config, "helloLimit" | "hostedRequestLimit" | "hostedSubscriberLimit" | "delegateLimit" | "delegateOpenCap" | "hostedCaps" | "aliasScopeCap" | "serviceLimits" | "actorLimits">, opts: StartOptions) {
  return {
    ...opts, helloLimit: opts.helloLimit ?? config.helloLimit, hostedRequestLimit: opts.hostedRequestLimit ?? config.hostedRequestLimit,
    hostedSubscriberLimit: opts.hostedSubscriberLimit ?? config.hostedSubscriberLimit, serviceLimits: opts.serviceLimits ?? config.serviceLimits,
    actorLimits: opts.actorLimits ?? config.actorLimits, actorKeys: opts.actorKeys ?? config.hostedCaps?.sessions.global,
    delegateLimit: opts.delegateLimit ?? config.delegateLimit, delegateOpenCap: opts.delegateOpenCap ?? config.delegateOpenCap,
    observerCap: opts.observerCap ?? config.hostedCaps?.watches.global,
    // The config's alone, no start option: HTTP's identity create reads the
    // config too, so the two would otherwise disagree (#347).
    aliasScopeCap: config.aliasScopeCap,
  };
}

function sqlitePath(config: Config): string {
  if (config.store.kind !== "sqlite") throw new Error("startServer: a Postgres store is opened with openRepo, then passed as `repo`");
  // The S3 store's module stays off app.ts's import graph (open_repo.ts says why), and its startup check is async.
  if (config.blobS3) throw new Error("startServer: an S3 attachment store is opened with openRepo, then passed as `repo`");
  return config.store.path;
}

// A start that failed once its database was open (#1612): `cause` is the failure, `stopped` the unwind serve() began,
// which closes the Repo (injected or not) and never rejects. A caller awaits it before it drops the database or exits,
// or the unwind's last queries run on a closed pool.
export class StartFailed extends Error {
  constructor(cause: unknown, readonly stopped: Promise<void>) {
    super((cause as Error)?.message ?? String(cause), { cause });
    this.name = "StartFailed";
  }
}

export function startServer(config: Config, opts: StartOptions = {}) {
  // Before the open: a refused IdP config has nothing to unwind. A later failure (a port in use) unwinds in serve().
  if (!opts.oauth?.providers) checkIdpConfig(config);
  // No SQLite handle behind an injected Repo: `db` (tests only) is undefined there, typed as SQLite's until C11c-d
  // move the tests that read it onto the Repo. The injected Repo's own attachment limits and session-end reach apply,
  // not config's: openRepo sets them from the same config.
  if (opts.repo) return serve(config, opts, { db: undefined as unknown as ReturnType<typeof openDatabase>["db"], repo: opts.repo });
  return serve(config, opts, openDatabase(sqlitePath(config), { blobDir: config.blobDir, sessionEnd: sessionEndPort(config.humanReach ?? "team"), attachmentLimits: config.attachmentLimits, attachmentUserQuota: config.attachmentUserQuota, ...(opts.now ? { now: opts.now } : {}), instanceLock: true }));
}

function serve(config: Config, opts: StartOptions, { db: testDb, repo }: ReturnType<typeof openDatabase>) {
  const humanReach = config.humanReach ?? "team";
  let slack: SlackBridge | undefined;
  // Dev sign-in mints tokens for any email; they must not outlive it (#805 F-04). A
  // server started without dev auth revokes them, so a re-enable doesn't revive them.
  // Queued first (#807 P3 A4), so it commits before any other startup write and any request.
  const devRevoked = config.devAuth ? Promise.resolve() : atSite("startup", () => repo.write(async tx => {
    const revoked = await repo.sessions.revokeDev(tx);
    if (revoked > 0) writeAudit(repo, tx, "auth.dev_sessions_revoked", null, null, { count: revoked });
  }));
  // The background passes running when stop() began (a revalidate tick, the retention pass, a claim expiry sweep), by
  // name: stop() waits for them too, or one resumes from an await onto a closed database (#1489). None starts once
  // `stopping` is set. Declared before the application, whose startup ends may start background work.
  const passes = new Map<Promise<void>, string>();
  let stopping = false;
  const pass = (what: string, running: Promise<unknown>) => {
    const settled = running.then(() => {}, () => {});
    passes.set(settled, what);
    void settled.then(() => passes.delete(settled));
  };
  // The work a commit or a pass starts and nobody awaits (a wake's drains, a board change's fan-out, a blob sweep),
  // tracked as a pass (#1493). Once stopping it doesn't start: a fan-out then has nobody to reach, and the next start's
  // sweep finishes a skipped blob sweep. `run` logs its own failure; one that escapes is logged here.
  const background = (what: string, run: (stopped: () => boolean) => Promise<unknown>) => {
    if (stopping) return;
    let running: Promise<unknown>;
    try { running = run(() => stopping); } catch (e) { running = Promise.reject(e); }
    pass(what, running.catch(e => console.error(`[grayboard] ${what} failed:`, e)));
  };
  const application = createApplication(repo, { humanReach, slackRunning: () => slack?.running ?? false, updateNotify: (person, behind) => background("slack update notice", async () => slack?.notifyUpdate(person, behind)), ...startLimits(config, opts), runBackground: background, retentionDays: config.messageRetentionDays });
  const { revalidate, disconnectUser, accessChanged, stopExpiry, wake } = application;
  // The team operations (#1698), one instance for the HTTP routes and the hosted `team` tool, so a service's
  // creation and invitation buckets are one per server.
  const teams = createTeamOps({ repo, config, accessChanged, now: () => repo.now() });

  const authGate = new AuthGate(repo, {
    trustedProxies: config.trustedProxies, limit: config.authFailLimit,
    ...(opts.now ? { now: opts.now } : {}),
  });
  // The client release floor (#1735): judged at the three authenticated sites, handleHttp, mcp.fetch and attachments.
  const release = opts.release ?? RELEASE;
  // The connected releases the dashboard shows (#1735 S4), recorded from the gate's passing requests.
  const clientReleases = createClientReleaseRecorder(repo);
  const activity = createUserActivity(repo);
  const clientGate = createClientGate(repo, {
    floor: config.minClientRelease ?? MIN_CLIENT_RELEASE, release, ...(opts.now ? { now: opts.now } : {}),
    onAccepted(caller, declared) {
      if (declared !== null) void clientReleases.record(caller, declared);
      const write = activity.record(caller.userId, declared);
      if (write) pass("user activity", write);
    },
  });
  const sweepLimits = () => {
    application.sweepHellos(); authGate.sweep(); clientGate.sweep(); clientReleases.sweep();
    if (!stopping) pass("user activity sweep", activity.sweep(false, () => stopping));
  };

  // The deferred session-touch queue this server owns; stop() cancels it
  // before closing the db (a fired-after-close touch is an unhandled crash).
  const touches = createTouchQueue();
  // The IdP re-check (#930 A2) over the providers the AS signs in with, shared by refresh and CLI-token auth: one
  // process-wide record of which providers answered positive, one breaker, one in-flight call per user.
  const providers = opts.oauth?.providers ?? defaultProviders(config);
  const recheck = createIdpRecheck(repo, providers, recheckConfig(config), {
    disconnectUser, userChanged: id => slack?.userChanged(id), background: (what, run) => background(what, () => run()),
  }, opts.oauth?.now ?? (() => repo.now()));
  const oauth = createOAuthServer(repo, config, { ...opts.oauth, providers, recheck });
  const mcp = createHostedMcp(application, oauth, { trustedOrigin: new URL(config.publicUrl).origin, stopping: () => stopping, now: opts.now, limits: config.mcpLimits, caps: config.hostedCaps, teams, gate: clientGate, release, ...(config.hostedIdleSeconds ? { idleSeconds: config.hostedIdleSeconds } : {}), ...(config.eventsPollMs ? { eventsPollMs: config.eventsPollMs } : {}), ...(opts.eventsHeartbeat ? { heartbeat: opts.eventsHeartbeat } : {}) });
  const mcpPath = new URL(oauth.resource).pathname;
  const adminPrefix = new URL(oauth.issuer).pathname.replace(/\/$/, "");

  // A Slack outage or bad token mustn't take the bus down: log and run without it.
  slack = config.slack ? new SlackBridge({
    repo, application, ...config.slack,
    ...(process.env.GRAYBOARD_SLACK_DEBUG ? { debug: (msg: string) => console.error(`[grayboard slack] debug: ${msg}`) } : {}),
  }) : undefined;
  const slackReady = slack?.start().catch((e) => {
    console.error(`[grayboard slack] not started: ${(e as Error).message}`);
    // A boot-time failure (bad bot token, Slack outage) is fatal, not
    // deliberate: every linked user's human is silently offline and must be
    // told. The stopped latch makes the subsequent onFatal stop a no-op.
    slack.stop({ fatal: true, detail: `not started: ${(e as Error).message}` });
  });

  // Room for four messages' worth of upload bodies at once, one per user.
  const uploads = new UploadGate(4 * repo.attachmentLimits.total, repo.attachmentLimits.total);
  const attachments = createMcpAttachments(repo, oauth, uploads, { trustedOrigin: new URL(config.publicUrl).origin, sessions: mcp.sessions, gate: clientGate });
  // The startup writes, each through the write queue in the order queued (#807 P3 A4): the dev-session revocation,
  // the leftover sessions' ends, OAuth's built-in client cutovers, and hosted's downtime credit and first sweep. The listener serves nothing until
  // all have settled; a failure then rejects it, and every request fails, so the caller (main.ts) exits on it.
  const ready: Promise<void> = settleAll([devRevoked, application.ready, oauth.ready, mcp.sessions.ready]).then(() => testPauseAsync("server:ready"));
  let started = false;
  ready.then(() => { started = true; }, () => {});

  // Every request the listener has taken and not yet answered, by its method and path (never the query: it can
  // carry a token). server.stop(true) closes their connections, but their handlers run on; stop() waits for them
  // before it closes the store, or one resumes from an await onto a closed database (#218).
  const inFlight = new Map<Promise<Response>, string>();
  const track = (what: string, response: Promise<Response>): Promise<Response> => {
    inFlight.set(response, what);
    void response.then(() => inFlight.delete(response), () => inFlight.delete(response));
    return response;
  };
  // The revalidate tick, and the one tests call by hand; its promise is revalidate's own.
  const runRevalidate = (): Promise<void> => {
    if (stopping) return Promise.resolve();
    let running: Promise<void>;
    try { running = revalidate(); } catch (e) { running = Promise.reject(e); }
    pass("revalidate pass", running);
    return running;
  };
  // One deadline for all of it: the requests and passes, then the writes they (and the touch queue, the OAuth sweep)
  // posted and nobody awaits, which a final write queued behind them outlasts (the queue is FIFO).
  async function drain(ms: number): Promise<void> {
    const count = (suffix: string) => [
      inFlight.size ? `${inFlight.size} request${inFlight.size === 1 ? "" : "s"}${suffix}` : "",
      passes.size ? `${passes.size} background pass${passes.size === 1 ? "" : "es"}` : "",
    ].filter(Boolean).join(" and ");
    // Bounded: unauthenticated requests are tracked too, so the list and each path are capped.
    const named = () => { const all = [...inFlight.values(), ...passes.values()].map(w => w.length > 120 ? `${w.slice(0, 120)}…` : w); return all.length > 10 ? `${all.slice(0, 10).join(", ")} +${all.length - 10} more` : all.join(", "); };
    const deadline = performance.now() + ms;
    const { promise: expired, resolve } = Promise.withResolvers<"expired">();
    const timer = setTimeout(() => resolve("expired"), ms);
    const fail = (what: string): never => {
      // Said here as well: main.ts redacts a failed stop's error, and a method and path or a pass's name carry no secret.
      const message = `stop: ${what}`;
      console.error(`[grayboard] ${message}`);
      throw new Error(message);
    };
    try {
      if (inFlight.size || passes.size) {
        console.error(`[grayboard] stopping: waiting for ${count(" in flight")}: ${named()}`);
        while (inFlight.size || passes.size) {
          if (await Promise.race([Promise.allSettled([...inFlight.keys(), ...passes.keys()]), expired]) === "expired") {
            fail(`${count("")} never finished within ${ms} ms: ${named()}`);
          }
        }
      }
      if (await Promise.race([atSite("startup", () => repo.write(() => {})).then(() => {}, () => {}), expired]) === "expired") fail(`the queued writes never finished within ${ms} ms`);
      // Flush only after the FIFO barrier. Each observation is awaited and posts no further work.
      const overdue = () => performance.now() >= deadline;
      if (await Promise.race([activity.sweep(true, overdue), expired]) === "expired" || overdue()) fail(`user activity never flushed within ${ms} ms`);
    } finally { clearTimeout(timer); }
  }

  async function route(req: Request, caller: Caller): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    // A token already refused here gets the same 401 again, uncharged and
    // without a lookup, even from a limited address (#923).
    const replayed = authGate.replayRefused(req, url);
    if (replayed) return replayed;
    const limited = authGate.refuse(caller, path);
    if (limited) return limited;

    const response = await atSite("oauth", () => oauth.fetch(req, { key: caller.key, site: caller.site }));
    if (response) return response;
    // The OAuth byte routes charge a refused bearer as /mcp does (#401).
    // The AS routes above authenticate clients by secret, not bearer, and
    // stay under the OAuth limiters alone.
    const attachmentResponse = atSite("attachments", () => attachments.fetch(req));
    if (attachmentResponse) return attachmentResponse.then(res => authGate.chargeRefusedToken(caller, req, path, res));
    if (path === "/mcp" || path === mcpPath) return mcp.fetch(req, caller.ip ?? "unknown").then(res => authGate.chargeRefusedToken(caller, req, path, res));
    // The dashboard's page reads nothing and takes no token; its data comes from the /api/admin/ read routes.
    const page = adminPage(req, path, adminPrefix);
    if (page) return page;

    // A sign-in costs a token up front, before its body is read. Only a
    // JSON body is accepted, uncharged otherwise: a cross-origin page can
    // post a form without a preflight, but not application/json.
    if (signInRoute(req.method, path, config)?.charged) {
      if (!isJsonRequest(req)) return Response.json({ code: "unsupported_media_type", message: "sign-in takes Content-Type: application/json" }, { status: 415 });
      authGate.charge(caller, req, path, "sign-in");
    }
    return atSite("admin", () => handleHttp(req, repo, application.access, config, touches, wake, slack, { disconnectUser, accessChanged, teams, recheck, adminBearer: oauth.authenticateAdmin, adminOverview, clientGate }, caller.ip, url)).then((res) => authGate.chargeRefusedToken(caller, req, path, res));
  }

  // Every value an O(1) getter (vision P13): no row count, no walk over sessions.
  const gauges = (): Gauges => {
    const used = mcp.capacityUsed;
    return {
      mcp_admissions: { help: "Hosted MCP admissions held, by capacity kind.", values: (["listen", "legacy", "post", "dormant"] as const).map(kind => ({ value: used[kind], labels: { kind } })) },
      mcp_exchanges_in_flight: { help: "Hosted MCP exchanges being handled.", values: [{ value: mcp.pendingExchanges }] },
      hosted_sessions_holding: { help: "Bound hosted sessions this process holds a name for.", values: [{ value: mcp.sessions.holderCount }] },
      delivery_leases: { help: "Open delivery leases.", values: [{ value: mcp.activeLeases }] },
      resource_watches: { help: "Open board resource watches.", values: [{ value: mcp.activeWatches }] },
      source_observers: { help: "Source observers server-wide (the resource watch global cap bounds them).", values: [{ value: application.observerCount }] },
      hosted_refusal_rows_lost: { help: "Refusal audit rows that failed to write.", values: [{ value: mcp.sessions.refusalRowsLost }] },
      // A Postgres server's instance lock (#1754): writes are fenced past 15 s, so an alert can fire before that.
      ...(repo.instanceLock ? { instance_lock_verified_age_seconds: { help: "Seconds since the Postgres instance lock was last verified; past 15 the server refuses writes and /healthz fails.", values: [{ value: repo.instanceLock.verifiedAgeMs() / 1000 }] } } : {}),
    };
  };

  // The dashboard Overview (#1651 D6): the same O(1) getters, plus /healthz's cached verdict.
  const startedAt = Date.now();
  async function adminOverview(): Promise<AdminOverview> {
    const health = await healthz(repo, performance.now(), config.healthzLag);
    const code = health.ok ? null : ((await health.json()) as { code?: string }).code ?? String(health.status);
    return {
      version: pkg.version, started_at: startedAt, uptime_s: Math.round((Date.now() - startedAt) / 1000),
      health: { ok: health.ok, code }, lag: lagWindow() ?? null, queue_waiters: queueWaitersNow(),
      refusals: Object.fromEntries(REFUSAL_KINDS.map(k => [k, refusalCount(k)])),
      gauges: Object.entries(gauges()).map(([name, g]) => ({ name, help: g.help, values: g.values })),
      slack: !config.slack ? "off" : slack?.running ? "up" : "down",
    };
  }

  // Declared before the listeners: a start that fails while opening one (a port in use) unwinds through stop(), which
  // also closes the Repo, releasing a SQLite server's instance lock (#1752), so nothing keeps running on a closed database.
  let server: ReturnType<typeof Bun.serve> | undefined;
  let metrics: ReturnType<typeof serveMetrics> | undefined;
  const timers: ReturnType<typeof setInterval>[] = [];
  let stopRetention: (() => Promise<void>) | undefined;
  let stopLag: (() => void) | undefined;
  let stopPromise: Promise<void> | undefined;
  try {
    server = Bun.serve({
      hostname: opts.hostname,
      port: config.httpPort,
      idleTimeout: IDLE_TIMEOUT_S,
      // The largest body is an attachment upload (src/server/http.ts); the
      // margin covers a JSON request carrying a full message body.
      maxRequestBodySize: repo.attachmentLimits.file + MAX_BODY_BYTES,

      async fetch(req, server) {
        return track(`${req.method} ${new URL(req.url).pathname}`, (async () => {
          if (!started) await ready;
          // First, before anything reads the database (#240).
          const caller = authGate.caller(req, server.requestIP(req)?.address);
          // Every audit row this request writes carries where it came from (security audit F-19).
          const res = await inRequest({ ip: caller.ip, ua: userAgent(req) }, () => route(req, caller));
          // Every answer names this server's release (#1735), so a client learns it's behind without another call.
          return withServerRelease(res, release);
        })());
      },

      // A route that throws something other than a refusal it maps itself. Bun's
      // default answer, without NODE_ENV=production, is a dev page carrying the
      // message (blob paths, errno text); the client gets a bare 500 instead.
      error(e) {
        console.error(`[grayboard] request failed: ${e.stack ?? e.message}`);
        return Response.json({ code: "internal", message: "internal error" }, { status: 500 });
      },
    });

    // Before the timers and the lag sampler, which stop() then has none of to end.
    metrics = config.metricsAddr ? serveMetrics(config.metricsAddr, gauges) : undefined;
  } catch (e) {
    // stop() never throws synchronously (its steps log their own failures), so `stopped` always ends with the Repo closed.
    throw new StartFailed(e, stop().catch(failure => console.error(`[grayboard] unwinding a failed start: ${(failure as Error).stack ?? failure}`)));
  }
  if (opts.background !== false) {
    timers.push(setInterval(sweepLimits, 30_000), setInterval(() => {
      // A throw here would surface as an unhandled error every 30 s with no context; log it and let the next tick retry.
      // Async since #807 P3 A7u2: a rejection is logged the same way, never left unhandled (Bun exits on one).
      const failed = (e: unknown) => console.error(`[grayboard] revalidate failed: ${(e as Error).stack ?? e}`);
      runRevalidate().catch(failed);
    }, 30_000));
    stopRetention = startRetentionJobs(repo, config, opts.retentionFirstDelayMs !== undefined ? { firstDelayMs: opts.retentionFirstDelayMs } : undefined, application.boardsChanged);
  }
  // The lag sampler runs with or without a listener: /healthz's lag gate reads it (#805).
  stopLag = opts.background !== false ? startLagSampler() : undefined;

  return {
    server,
    application,
    mcp,
    oauth,
    repo,
    // Exposed for tests only (their spies read `db.inTransaction`): no server code holds the raw connection (#807 P1c-15c-2).
    db: testDb,
    // Exposed for tests: the bridge instance, to drive fatal stops directly.
    slack,
    // The auth re-check and limiter sweep, for tests that run without it. Tracked as the timer's is: stop() waits for it.
    revalidate: runRevalidate,
    sweepLimits,
    authGate,
    // Settles once the startup writes have committed (the listener waits for it); rejects when one failed.
    ready,
    // Settles once the Slack bridge is up, or has given up.
    slackReady: slackReady ?? Promise.resolve(),
    touches,
    // The metrics listener, when GRAYBOARD_METRICS_ADDR configured one.
    metrics,
    stop,
  };
  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopping = true;
    // Each step on its own (#1612): one that throws is logged and the rest still run, so stop() never throws before
    // it reaches the closes below, and a failed start's unwind always releases the database.
    const step = (what: string, run: () => void) => { try { run(); } catch (e) { console.error(`[grayboard] stop: ${what} failed: ${(e as Error).stack ?? e}`); } };
    step("slack bridge stop", () => slack?.stop());
    for (const t of timers) clearInterval(t);
    step("retention stop", () => { if (stopRetention) pass("retention pass", stopRetention()); });
    step("lag sampler stop", () => stopLag?.());
    step("metrics listener stop", () => void metrics?.stop(true));
    // Events streams end with their last frame before the connections are cut (docs/server-events.md §6). First:
    // stopExpiry removes every source observer, whose close would otherwise end a stream as `terminated`.
    step("events streams end", () => void mcp.endEventStreams().catch(e => console.error(`[grayboard] events streams not ended: ${(e as Error).message}`)).finally(() => server?.stop(true)));
    step("claim expiry stop", () => pass("claim expiry pass", stopExpiry()));
    step("touch queue cancel", () => touches.cancelAll());
    // After the startup writes settle: closing the database under a queued one would fail it mid-flight. Then the
    // requests still in flight, once hosted MCP and the attachment routes have refused theirs (#218), and the
    // background passes already running (#1489).
    stopPromise = ready.catch(() => {}).then(() => Promise.allSettled([mcp.close(), attachments.close()])).then(async outcomes => {
      const drained = await drain(opts.stopDrainMs ?? STOP_DRAIN_MS).then(() => undefined, (error: unknown) => error);
      const failure = outcomes.find(outcome => outcome.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      if (drained) throw drained;
    }).finally(async () => {
      // Awaited (#807 P3 C11a): a Postgres Repo's pool and LISTEN connection close over the network, and a caller
      // that exits once stop() settles would otherwise cut them off and leave its database in use. The Repo closes
      // even if oauth's close throws.
      try { oauth.close(); } finally { await repo.close(); }
    });
    return stopPromise;
  }
}
