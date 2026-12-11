// scripts/loadtest.ts (#805): its sizing arithmetic, and a seconds-long run of the real coordinator,
// drivers and server that must pass its own gates, beside one the gates must fail. The small run carries the service
// traffic (#1258): workers on a run token, a queue board, invokers granted through teams.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { capsEnv, options, parseMetrics, perUserRate, combineQueue, quantile, queueCumulative, queueStats, slope, tooSlow, userSessions, teamOfWorker, judge, pilotBlock, toolCumulative, toolHist, GATE_EDGE, type JudgeInput, type Verdict, type Window } from "../../scripts/loadtest.ts";
import { BUCKETS, lapses, leaseOp, opMix, type Hist } from "../../scripts/loadtest_driver.ts";
import { LeaseUnavailable, SubscriberError } from "../../adapters/hosted-core/src/wire.ts";
import { LATENCY_BUCKETS } from "../../src/server/metrics.ts";
import { DEFAULT_ACTOR_LIMITS, DEFAULT_HOSTED_CAPS, DEFAULT_MCP_LIMITS, DEFAULT_SERVICE_LIMITS } from "../../src/server/config.ts";
import { DEFAULT_HOSTED_REQUEST_LIMIT, DEFAULT_HOSTED_SUBSCRIBER_LIMIT } from "../../src/server/rate_limit.ts";
import { runCli } from "../support/cli.ts";
import { SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { ServerUnreachable } from "../../adapters/hosted-core/src/wire.ts";
import { errorClass } from "../../scripts/loadtest_errors.ts";
import { DASH_VIEWS, dedupBound, judgeDashboard, optionalViews, type DashResult, type DashRow } from "../../scripts/loadtest_dashboard.ts";
import { ADMIN_ROW_WINDOW_MS } from "../../src/server/admin_api.ts";

const ROOT = resolve(import.meta.dir, "../..");

describe("loadtest sizing", () => {
  // #1539: the op mix is a weighted round robin, so a short run's rare op always gets its share; a random draw per op
  // left the small fleet's 0.1-share peer_list with no clean-window sample often enough to fail CI.
  test("the op mix gives every op its share, within 1.5, over any window of draws", () => {
    const next = opMix({ postShare: 0.2, svcShare: 0.2, peerShare: 0.1, readShare: 0.3, svcBoard: "load-svc" });
    const draws = Array.from({ length: 200 }, () => next());
    const shares = { board_post: 0.2, svc_invoke: 0.2, peer_list: 0.1, svc_read: 0.3, dm_send: 0.2 };
    for (const start of [0, 7, 33, 101]) for (const len of [10, 20, 36, 99]) {
      const span = draws.slice(start, start + len);
      for (const [op, share] of Object.entries(shares)) {
        const n = span.filter(d => d === op).length;
        expect({ op, start, len, ok: Math.abs(n - share * len) <= 1.5 }).toEqual({ op, start, len, ok: true });
      }
    }
    // Without a service board its ops leave the mix and dm_send takes their share.
    const plain = opMix({ postShare: 0.25, svcShare: 0.2, peerShare: 0.1, readShare: 0.3, svcBoard: null });
    const plainDraws = Array.from({ length: 40 }, () => plain());
    expect({ board_post: plainDraws.filter(d => d === "board_post").length, dm_send: plainDraws.filter(d => d === "dm_send").length })
      .toEqual({ board_post: 10, dm_send: 30 });
  });

  test("the full and quick profiles fit both default per-user request buckets", () => {
    for (const o of [options([]), options(["--quick"])]) {
      expect(perUserRate(o).tools * 2).toBeLessThanOrEqual(DEFAULT_HOSTED_REQUEST_LIMIT.perSec);
      expect(perUserRate(o).subscriber * 2).toBeLessThanOrEqual(DEFAULT_HOSTED_SUBSCRIBER_LIMIT.perSec);
      expect(capsEnv(o).GRAYBOARD_HOSTED_REQUEST_PER_SEC).toBeUndefined();
      expect(capsEnv(o).GRAYBOARD_HOSTED_SUBSCRIBER_PER_SEC).toBeUndefined();
    }
    expect(perUserRate(options([])).total).toBeLessThan(10);
    // The caps cover the fleet with headroom, never below the shipped floors.
    expect(Number(capsEnv(options([])).GRAYBOARD_DELIVERY_LEASES_GLOBAL)).toBe(1250);
    expect(Number(capsEnv(options(["--quick"])).GRAYBOARD_DELIVERY_LEASES_GLOBAL)).toBe(256);
  });

  // #1690 §14 test 16: one grant (one authContext) driving 200 sessions at the full profile's cadence. Its tool calls
  // fit the default request bucket and its sessions the default per-context cap; its delivery upkeep, at twice its
  // estimate, does not fit the default subscriber bucket (160/s, per authContext), so the profile raises that bucket.
  // With one actor per session the same grant fits every default (the test after this one).
  test("one grant driving 200 sessions: tool calls fit the default request bucket and the default session cap", () => {
    const grant = options(["--sessions", "1004", "--users", "5"]);
    expect(userSessions(grant) / grant.users).toBe(200);
    expect(perUserRate(grant).tools * 2).toBeLessThanOrEqual(DEFAULT_HOSTED_REQUEST_LIMIT.perSec);
    expect(capsEnv(grant).GRAYBOARD_HOSTED_REQUEST_PER_SEC).toBeUndefined();
    expect(200).toBeLessThanOrEqual(DEFAULT_HOSTED_CAPS.sessions.perContext);
    expect(perUserRate(grant).subscriber * 2).toBeGreaterThan(DEFAULT_HOSTED_SUBSCRIBER_LIMIT.perSec);
    expect(Number(capsEnv(grant).GRAYBOARD_HOSTED_SUBSCRIBER_PER_SEC)).toBeGreaterThanOrEqual(Math.ceil(perUserRate(grant).subscriber * 2));
  });

  // #1691 §12 test 20: the same grant with one actor per session, at default limits. The grant's sessions fit its
  // aggregate (a person's now takes the service defaults), and each session its actor's request, subscriber and lease
  // buckets, so the profile raises no bucket; the run that holds it is scripts/loadtest.ts --sessions 204 --users 1 --actors.
  test("one grant with one actor per session: every bucket at its default, the aggregate's and each actor's", () => {
    const o = options(["--sessions", "204", "--users", "1", "--actors"]);
    expect(o.actors).toBe(true);
    const caps = capsEnv(o);
    for (const k of Object.keys(caps)) expect(k).not.toMatch(/_PER_SEC$|_BURST$|_PER_ACTOR$/);
    const rate = perUserRate(o), perSession = userSessions(o) / o.users;
    expect(rate.tools * 2).toBeLessThanOrEqual(DEFAULT_SERVICE_LIMITS.hostedRequest.perSec);
    expect(rate.subscriber * 2).toBeLessThanOrEqual(DEFAULT_SERVICE_LIMITS.hostedSubscriber.perSec);
    expect(rate.tools / perSession * 2).toBeLessThanOrEqual(DEFAULT_ACTOR_LIMITS.hostedRequest.perSec);
    // A session's upkeep is its lease's (renew, read, receipt), under the actor's lease bucket.
    expect(rate.subscriber / perSession * 2).toBeLessThanOrEqual(DEFAULT_ACTOR_LIMITS.hostedLease.perSec);
    // The simultaneous start: every session's bind fits the aggregate's bind burst.
    expect(o.sessions).toBeLessThanOrEqual(DEFAULT_SERVICE_LIMITS.bind.burst);
    expect(options(["--sessions", "204", "--users", "1"]).actors).toBe(false);
  });

  test("capsEnv never lowers a shipped default, and no per-context cap exceeds its global", () => {
    const floors: Record<string, { global: number; perContext: number }> = {
      GRAYBOARD_HOSTED_SESSIONS: DEFAULT_HOSTED_CAPS.sessions, GRAYBOARD_DELIVERY_LEASES: DEFAULT_HOSTED_CAPS.leases,
      GRAYBOARD_MCP_LISTEN: DEFAULT_MCP_LIMITS.listen, GRAYBOARD_MCP_POST: DEFAULT_MCP_LIMITS.post,
    };
    for (const argv of [[], ["--quick"], ["--users", "1", "--sessions", "400"], ["--sessions", "2", "--users", "2", "--drivers", "1", "--service-workers", "0"]]) {
      const env = capsEnv(options(argv));
      for (const [prefix, d] of Object.entries(floors)) {
        const global = Number(env[`${prefix}_GLOBAL`]), perContext = Number(env[`${prefix}_PER_CONTEXT`]);
        expect({ argv, prefix, global: global >= d.global, perContext: perContext >= Math.min(d.perContext, global), within: perContext <= global })
          .toEqual({ argv, prefix, global: true, perContext: true, within: true });
      }
    }
  });

  test("the POST caps leave every listener its slot and a connect's two wires theirs (#1532)", () => {
    for (const argv of [[], ["--quick"], ["--sessions", "300", "--service-workers", "0"], ["--users", "1", "--sessions", "400"]]) {
      const o = options(argv), env = capsEnv(o);
      // A listen holds a POST slot for its stream's life; a connect POSTs discover from both wires at once.
      expect({ argv, fits: Number(env.GRAYBOARD_MCP_POST_GLOBAL) >= Number(env.GRAYBOARD_MCP_LISTEN_GLOBAL) + 2 * o.sessions }).toEqual({ argv, fits: true });
    }
  });

  test("a client error is classed by its cause chain: the SDK's code, an HTTP status and a capacity 429's body (#1532)", () => {
    const capacity = new SdkHttpError(SdkErrorCode.EraNegotiationFailed, "probe", { status: 429, statusText: "Too Many Requests", text: "MCP request capacity reached" });
    expect(errorClass(new SdkError(SdkErrorCode.EraNegotiationFailed, "Version negotiation probe failed", undefined, { cause: capacity }))).toBe("SdkError(ERA_NEGOTIATION_FAILED)<http_429(MCP request capacity reached)");
    expect(errorClass(new ServerUnreachable(new SdkError(SdkErrorCode.RequestTimeout, "Request timed out")))).toBe("ServerUnreachable<SdkError(REQUEST_TIMEOUT)");
    // A JSON body is the server's structured refusal, not a capacity line: the status alone.
    expect(errorClass(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 503, text: "{\"code\":\"internal\"}" }))).toBe("http_503");
    expect(errorClass(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe("Error(ECONNRESET)");
    expect(errorClass("boom")).toBe("string");
  });

  test("slope is least squares in units per second", () => {
    expect(slope([[0, 10], [10, 30], [20, 50]])).toBeCloseTo(2);
    expect(slope([[0, 50], [10, 30], [20, 10]])).toBeCloseTo(-2);
    expect(slope([[0, 7], [60, 7]])).toBe(0);
    expect(slope([[5, 1]])).toBe(0);
  });

  test("the pooled latency gate allows 1% slow calls rounded up, so a small pool tolerates one", () => {
    expect(tooSlow(80, 79)).toBe(false);
    expect(tooSlow(80, 78)).toBe(true);
    expect(tooSlow(1000, 990)).toBe(false);
    expect(tooSlow(1000, 989)).toBe(true);
    expect(tooSlow(1050, 1039)).toBe(false);
    expect(tooSlow(1050, 1038)).toBe(true);
    // A fraction under .5: ceil, not round (1040 allows 11, round would allow 10).
    expect(tooSlow(1040, 1029)).toBe(false);
    expect(tooSlow(1040, 1028)).toBe(true);
    expect(tooSlow(0, 0)).toBe(false);
  });

  test("a share of the workers are team members, worker j in its invokers' team j % T (#1698 §11.15)", () => {
    const o = options([]);
    expect(o.teamWorkers).toBe(0.5);
    expect(Array.from({ length: o.serviceWorkers }, (_, j) => teamOfWorker(o, j))).toEqual(["loadteam-0", "loadteam-1", undefined, undefined]);
    // The smoke's two workers keep one member, and a share of 0 none.
    const quick = options(["--quick"]);
    expect([teamOfWorker(quick, 0), teamOfWorker(quick, 1)]).toEqual(["loadteam-0", undefined]);
    expect(teamOfWorker(options(["--team-workers", "0"]), 0)).toBeUndefined();
    expect(() => options(["--team-workers", "1.5"])).toThrow(/--team-workers/);
  });

  test("service traffic is in every profile; the workers come out of the sessions, the teams never exceed the users", () => {
    for (const [argv, workers, teams] of [[[], 4, 10], [["--quick"], 2, 2], [["--users", "3", "--sessions", "40"], 4, 3]] as const) {
      const o = options([...argv]);
      expect({ argv, workers: o.serviceWorkers, teams: o.teams, users: userSessions(o) }).toEqual({ argv, workers, teams, users: o.sessions - workers });
      expect(o.svcShare).toBeGreaterThan(0);
      expect(o.peerShare).toBeGreaterThan(0);
      expect(o.readShare).toBeGreaterThan(0);
    }
    expect(() => options(["--sessions", "4", "--users", "3", "--drivers", "1", "--service-workers", "2"])).toThrow(/--service-workers/);
    expect(() => options(["--users", "2", "--teams", "3"])).toThrow(/--teams/);
    expect(() => options(["--post-share", "0.5", "--svc-share", "0.4", "--peer-share", "0.2"])).toThrow(/sum to at most 1/);
    expect(() => options(["--post-share", "0.5", "--svc-share", "0.2", "--peer-share", "0.2", "--read-share", "0.2"])).toThrow(/sum to at most 1/);
    expect(options(["--sessions", "4", "--users", "3", "--drivers", "1"]).serviceWorkers).toBe(1);
    // A fleet that leaves no room for a worker is refused unless the service is turned off explicitly.
    expect(() => options(["--sessions", "2", "--users", "2", "--drivers", "1"])).toThrow(/no room for a service worker.*--service-workers 0/);
    expect(options(["--sessions", "2", "--users", "2", "--drivers", "1", "--service-workers", "0"]).serviceWorkers).toBe(0);
    expect(options(["--service-workers", "0", "--post-share", "0.9", "--svc-share", "0.5"]).serviceWorkers).toBe(0);
  });

  test("--env overrides parse, and a malformed one is refused", () => {
    expect(options(["--env", "A=1", "--env", "B=x=y"]).env).toEqual({ A: "1", B: "x=y" });
    expect(() => options(["--env", "nope"])).toThrow(/KEY=VALUE/);
    expect({ full: options([]).mentionShare, quick: options(["--quick"]).mentionShare }).toEqual({ full: 0.25, quick: 0.5 });
    expect(() => options(["--mention-share", "1.5"])).toThrow(/--mention-share/);
  });

  test("parseMetrics reads labels, escapes and +Inf", () => {
    const s = parseMetrics('# HELP x y\nfoo_total{kind="a\\"b",le="+Inf"} 3\nbar 1.5\nbaz{le="0.1"} +Inf\n');
    expect(s).toEqual([
      { name: "foo_total", labels: { kind: 'a"b', le: "+Inf" }, value: 3 },
      { name: "bar", labels: {}, value: 1.5 },
      { name: "baz", labels: { le: "0.1" }, value: Infinity },
    ]);
  });
});

describe("loadtest write-queue report (#1510)", () => {
  // Two scrapes' worth of exposition, in the server's format: hold by site, wait by site, depth.
  const expo = (holdCum: number[], holdSum: number, depthCum: number[], keyed = 0, stop = 0, gate: [number, number, number] = [0, 0, 0]) => [
    ...["0.001", "0.002", "0.004", "+Inf"].map((le, i) => `grayboard_write_queue_hold_seconds_bucket{site="gate",le="${le}"} ${holdCum[i]}`),
    `grayboard_write_queue_hold_seconds_sum{site="gate"} ${holdSum}`, `grayboard_write_queue_hold_seconds_count{site="gate"} ${holdCum[3]}`,
    ...["0.001", "0.002", "0.004", "+Inf"].map((le, i) => `grayboard_write_queue_wait_seconds_bucket{site="gate",le="${le}"} ${holdCum[i]}`),
    `grayboard_write_queue_wait_seconds_sum{site="gate"} ${holdSum / 2}`, `grayboard_write_queue_wait_seconds_count{site="gate"} ${holdCum[3]}`,
    ...["0", "1", "2", "+Inf"].map((le, i) => `grayboard_write_queue_depth_bucket{le="${le}"} ${depthCum[i]}`),
    `grayboard_write_queue_depth_sum 0`, `grayboard_write_queue_depth_count ${depthCum[3]}`,
    `grayboard_write_queue_keyed_bodies_total{site="gate"} ${keyed}`, `grayboard_write_queue_world_stop_seconds_total ${stop}`,
    ...(["keyed", "miss", "skipped"] as const).map((o, i) => `grayboard_hosted_gate_bodies_total{site="gate",outcome="${o}"} ${gate[i]}`),
  ].join("\n");

  test("quantiles interpolate within a bucket, and one past the last edge reads as that edge", () => {
    const h = { le: [0.001, 0.002, Infinity], cum: [50, 100, 101], sum: 0, count: 101 };
    expect(quantile(h, 0.25)).toBeCloseTo(0.000505, 6);
    expect(quantile(h, 0.75)).toBeCloseTo(0.001515, 6);
    expect(quantile(h, 1)).toBe(0.002);
    expect(quantile({ le: [1, Infinity], cum: [0, 0], sum: 0, count: 0 }, 0.5)).toBeNull();
  });

  test("a window's numbers come from the deltas between two scrapes", () => {
    const a = queueCumulative(parseMetrics(expo([10, 10, 10, 10], 0.005, [3, 3, 3, 3], 4, 0.5, [2, 1, 5])));
    const b = queueCumulative(parseMetrics(expo([10, 60, 110, 110], 0.205, [3, 5, 7, 7], 29, 1.3, [20, 4, 9])));
    const q = queueStats(combineQueue(b, a, -1), 2);
    expect(q.bodies).toBe(100);
    expect(q.bodiesPerS).toBe(50);
    expect(q.busy).toBeCloseTo(0.1, 9);
    expect(q.hold.p50).toBeCloseTo(0.002, 9);
    expect(q.hold.mean).toBeCloseTo(0.002, 9);
    expect(q.maxDepth).toBe(2);
    expect(Object.keys(q.sites)).toEqual(["gate"]);
    // 25 of the window's 100 bodies ran keyed; 0.8 s of its 2 s were a world stop (#1510 chunk 2).
    expect(q.keyed).toBeCloseTo(0.25, 9);
    expect(q.sites.gate!.keyed).toBeCloseTo(0.25, 9);
    expect(q.worldStop).toBeCloseTo(0.4, 9);
    // The gate's fast path in the window: 18 keyed, 3 missed, 4 skipped; 3 of 21 attempts missed (#1510 chunk 3).
    expect(q.gate).toEqual({ gate: { keyed: 18, miss: 3, skipped: 4, missRate: 3 / 21 } });
  });

  // #1537 PR 0. Mutations: the gate line summing replaced by a set (gate.keyed reads one method's); statements per body
  // over the window's bodies dropped for the cumulative (reads 9, not 10); the tool site left out of gateMethod (#1573: no
  // tool.<method> entries).
  test("statements and round trips per body per site, and the gate's bodies by method, come from the window's deltas", () => {
    const expo2 = (holdCount: number, st: [number, number], rt: number, sel: number, renew: number) => [
      `grayboard_write_queue_hold_seconds_bucket{site="gate",le="+Inf"} ${holdCount}`, `grayboard_write_queue_hold_seconds_sum{site="gate"} 0.1`, `grayboard_write_queue_hold_seconds_count{site="gate"} ${holdCount}`,
      `grayboard_write_queue_statements_bucket{site="gate",le="+Inf"} ${st[1]}`, `grayboard_write_queue_statements_sum{site="gate"} ${st[0]}`, `grayboard_write_queue_statements_count{site="gate"} ${st[1]}`,
      `grayboard_write_queue_round_trips_sum{site="gate"} ${rt}`, `grayboard_write_queue_round_trips_count{site="gate"} ${st[1]}`,
      `grayboard_hosted_gate_bodies_total{site="gate",method="selection",outcome="keyed"} ${sel}`,
      `grayboard_hosted_gate_bodies_total{site="gate",method="renew",outcome="keyed"} ${renew}`,
      `grayboard_hosted_gate_bodies_total{site="gate",method="pending",outcome="miss"} 0`,
      `grayboard_hosted_gate_bodies_total{site="prior",method="receipt",outcome="keyed"} ${renew}`,
      `grayboard_hosted_gate_bodies_total{site="tool",method="dm_send",outcome="keyed"} ${renew}`,
      `grayboard_hosted_gate_bodies_total{site="tool",method="board_post",outcome="keyed"} ${sel}`,
      `grayboard_hosted_gate_bodies_total{site="tool",method="board_post",outcome="miss"} ${sel - 3}`,
    ].join("\n");
    const a = queueCumulative(parseMetrics(expo2(10, [90, 10], 80, 4, 2)));
    const b = queueCumulative(parseMetrics(expo2(30, [290, 30], 260, 14, 12)));
    const q = queueStats(combineQueue(b, a, -1), 2);
    // 200 statements and 180 round trips over the window's 20 bodies.
    expect(q.sites.gate!.statements).toBe(10);
    expect(q.sites.gate!.roundTrips).toBe(9);
    expect(q.gate.gate).toMatchObject({ keyed: 20, miss: 0 });
    // The prior site's by method as `prior.<method>` (#1537 C5/C7), the tool site's as `tool.<method>` (#1573); its
    // `tool` line sums them.
    expect(q.gateMethods).toEqual({
      selection: { keyed: 10, miss: 0, skipped: 0 }, renew: { keyed: 10, miss: 0, skipped: 0 }, "prior.receipt": { keyed: 10, miss: 0, skipped: 0 },
      "tool.dm_send": { keyed: 10, miss: 0, skipped: 0 }, "tool.board_post": { keyed: 10, miss: 10, skipped: 0 },
    });
    expect(q.gate.tool).toMatchObject({ keyed: 20, miss: 10 });
    // A site with no statement series (SQLite) reads null.
    expect(queueStats(queueCumulative(parseMetrics(expo([10, 10, 10, 10], 0.005, [3, 3, 3, 3]))), 1).sites.gate!.statements).toBeNull();
  });

  test("--pg-latency needs --pg", () => {
    expect(() => options(["--pg-latency", "1"])).toThrow("--pg-latency needs --pg");
    expect(options(["--pg", "postgres://x@127.0.0.1:5432/postgres", "--pg-latency", "0.25"]).pgLatencyMs).toBe(0.25);
    expect(options([]).pgLatencyMs).toBeUndefined();
  });
});

// #1537: the pilot gate, judged on synthetic windows. The base fleet passes the pilot bar and fails the latency one: every
// tool call and client op is 80% at ≤ 100 ms and 100% at ≤ 1 s, and the world stop is 50%.
describe("loadtest pilot gate (#1537)", () => {
  // The dashboard leg is judged on its own (below); these fleets run without it.
  const argv = ["--sessions", "300", "--users", "100", "--period", "6", "--duration", "60", "--warmup", "10", "--service-workers", "0", "--dashboard-period", "0"];
  // n calls: `fast` at 0.05 s, up to `sec` at 0.5 s, the rest at 2 s, as the driver's cumulative buckets count them.
  const hist = (n: number, fast: number, sec: number): Hist => ({ buckets: BUCKETS.map(le => le < 0.05 ? 0 : le < 0.5 ? fast : le < 2.5 ? sec : n), count: n, sum: 0, errors: 0 });
  const CLIENT_OPS = ["inbox", "renew", "receipt", "dm_send", "board_post"];
  const win = (t: number, steady = true): Window => ({
    at: t * 1000, t, steady, churning: false, rss: 1e8, heap: 5e7, leases: 300, listens: 300, holding: 300, live: 300, refusals: {},
    tools: { dm_send: { count: 500, fast: 400, le1: 500 } },
    // A service op's small pool (peer_list), held to the pooled small-pool rule.
    client: { ...Object.fromEntries(CLIENT_OPS.map(op => [op, hist(500, 400, 500)])), peer_list: hist(10, 8, 10) },
    clientErrors: {}, driverLagP99: 0, ops: 500, loadavg: [1, 1, 1],
  });
  const stop = (share: number) => queueStats({ wait: new Map(), hold: new Map(), keyed: new Map(), worldStop: share * 50, gate: new Map(), gateMethod: new Map(), statements: new Map(), roundTrips: new Map() }, 50);
  const base = (gate: string[] = ["--gate", "pilot"]): JudgeInput => ({
    o: options([...argv, ...gate]), windows: [win(10, false), ...[20, 30, 40, 50, 60].map(t => win(t))], connected: 300, connectErrors: {},
    finals: [{ type: "final", driver: 0, sentDm: ["0:1", "1:1"], recvDm: ["0:1", "1:1"], posts: 3, boardRecv: 5, misdelivered: 0, misdeliveredFirst: [], lapsed: 0, lapsedFirst: [], svcSent: [], svcGot: [], svcDone: [], svcPosts: [], laneEcho: 0, svcReads: {}, errors: {}, mentSent: [], mentGot: [] }],
    refusedAll: {}, drained: { leases: 0, listens: 0, posts: 0, holding: 0, watches: 0, exchanges: 0 }, queueSteady: stop(0.5),
  });
  // Every tool's calls over the steady period, as the run sums them from the server's exposition: 2,500 dm_send calls,
  // 2,000 at ≤ 0.1 s, the rest in (0.25 s, 0.5 s], so p99 interpolates to 487.5 ms.
  const toolSteadyHist = toolHist(parseMetrics(LATENCY_BUCKETS.map(le => `grayboard_tool_call_duration_seconds_bucket{tool="dm_send",le="${le}"} ${le < 0.1 ? 0 : le < 0.5 ? 2000 : 2500}`)
    .concat(`grayboard_tool_call_duration_seconds_bucket{tool="dm_send",le="+Inf"} 2500`, `grayboard_tool_call_duration_seconds_sum{tool="dm_send"} 500`, `grayboard_tool_call_duration_seconds_count{tool="dm_send"} 2500`).join("\n")));
  const items = (v: Verdict): string[] => [...new Set(v.tagged.map(f => f.item ?? "other"))];

  // The driver's count: a session whose lease op answers LeaseUnavailable lapsed, once per session (it never reopens a
  // lease); any other refusal isn't a lapse. Mutations: counting every LeaseUnavailable, or any error.
  test("the driver counts a lapsed lease once per session, from a lease op's LeaseUnavailable only", async () => {
    const a = { spec: { index: 7, name: "load-7" } }, b = { spec: { index: 8, name: "load-8" } };
    const before = lapses().lapsed;
    expect(await leaseOp(a, "renew", async () => 1)).toBe(1);
    await leaseOp(a, "inbox", () => Promise.reject(new SubscriberError("rate_limited")));
    expect(lapses().lapsed - before).toBe(0);
    await leaseOp(a, "renew", () => Promise.reject(new LeaseUnavailable()));
    await leaseOp(a, "receipt", () => Promise.reject(new LeaseUnavailable()));
    await leaseOp(b, "inbox", () => Promise.reject(new LeaseUnavailable("unbound")));
    expect(lapses().lapsed - before).toBe(2);
    expect(lapses().lapsedFirst.slice(-2)).toEqual(["session 7 (load-7) at renew: not_found", "session 8 (load-8) at inbox: unbound"]);
  });

  test("both edges are bucket edges of the client's and the server's histograms", () => {
    expect(BUCKETS).toEqual(LATENCY_BUCKETS);
    for (const e of [GATE_EDGE.latency.le, GATE_EDGE.pilot.le]) expect(BUCKETS).toContain(e);
  });

  test("--gate is latency (the default, unset) or pilot", () => {
    expect(options([]).gate).toBeUndefined();
    expect(options(["--gate", "latency"]).gate).toBeUndefined();
    expect(options(["--gate", "pilot"]).gate).toBe("pilot");
    expect(() => options(["--gate", "fast"])).toThrow(`--gate is latency or pilot, not "fast"`);
  });

  test("the server's tool calls at ≤ 1 s and the pooled histogram come from the exposition", () => {
    const s = parseMetrics([`grayboard_tool_call_duration_seconds_bucket{tool="a",le="0.1"} 3`, `grayboard_tool_call_duration_seconds_bucket{tool="a",le="1"} 7`,
      `grayboard_tool_call_duration_seconds_bucket{tool="a",le="+Inf"} 9`, `grayboard_tool_call_duration_seconds_count{tool="a"} 9`,
      `grayboard_tool_call_duration_seconds_bucket{tool="b",le="0.1"} 1`, `grayboard_tool_call_duration_seconds_bucket{tool="b",le="1"} 1`,
      `grayboard_tool_call_duration_seconds_bucket{tool="b",le="+Inf"} 1`, `grayboard_tool_call_duration_seconds_count{tool="b"} 1`].join("\n"));
    expect(toolCumulative(s).get("a")).toEqual({ count: 9, fast: 3, le1: 7 });
    expect(toolHist(s)).toEqual({ le: [0.1, 1, Infinity], cum: [4, 8, 10], sum: 0, count: 10 });
    expect(toolHist([])).toBeUndefined();
    expect(quantile(toolSteadyHist!, 0.99)).toBeCloseTo(0.4875, 9);
  });

  test("a fleet that holds up passes, and the verdict block names each item with what it measured", () => {
    const i = base(), v = judge(i);
    expect(v.failures).toEqual([]);
    expect(pilotBlock(i.o, v, i.connected, i.queueSteady, toolSteadyHist)).toEqual([
      "PILOT GATE: PASS",
      "  connect: PASS (300/300 sessions)",
      "  lost DMs: PASS (0 of 2)",
      "  lapsed leases: PASS (0 lapsed outside churn and close; 0 steady windows short of 300 leases or listens)",
      "  tool p99 ≤ 1 s: PASS (server tools p99 487.50 ms over 2500 steady calls; 0 checks over)",
      "  world stop ≤ 70%: PASS (50.0%)",
      "  other checks: PASS",
    ]);
    // 70.0% is within the bar.
    expect(judge({ ...i, queueSteady: stop(0.7) }).failures).toEqual([]);
  });

  // Each item failing alone fails the gate on that item only. Mutations: the lease check's tag dropped; the world stop
  // gated on `>=` (70% fails) or not at all; the client edge left at 0.1 s; the server's `le1` read as `fast`.
  test("each item fails alone, and fails the gate", () => {
    // The service on, its one invocation proven and answered: only the mention accounting can fail.
    const svcOn = (i: JudgeInput) => {
      i.o = { ...i.o, serviceWorkers: 2, svcShare: 0.05, peerShare: 0, readShare: 0, mentionShare: 0.25 };
      i.audit = { teamAllowed: new Set([1]), rules: {}, boardScope: "service:loadsvc", boardKind: "queue" } as JudgeInput["audit"];
      Object.assign(i.finals[0]!, { svcSent: ["0:1"], svcGot: ["0:1"], svcDone: ["0:1"], svcPosts: [1] });
      for (const w of i.windows) { w.client.svc_invoke = hist(10, 10, 10); w.client.svc_reply = hist(10, 10, 10); }
    };
    const cases: [string, (i: JudgeInput) => void, string, RegExp][] = [
      ["connect", i => { i.connected = 299; }, "connect", /^only 299 of 300 sessions connected$/],
      ["dms", i => { i.finals[0]!.recvDm = ["0:1"]; }, "dms", /^1 of 2 DMs never reached their recipient \(e\.g\. 1:1\)$/],
      ["leases", i => { i.windows[3]!.leases = 299; }, "leases", /^t=40s: 299 leases, 300 listens; want 300 of each$/],
      // A lease that lapsed and was replaced inside one window: the gauge reads 300 every window, the driver saw it.
      ["lapse", i => { Object.assign(i.finals[0]!, { lapsed: 1, lapsedFirst: ["session 7 (load-7) at renew: not_found"] }); }, "leases", /^1 delivery leases lapsed outside churn and close \(e\.g\. session 7 \(load-7\) at renew: not_found\)$/],
      ["server p99", i => { i.windows[3]!.tools.dm_send!.le1 = 480; }, "p99", /^t=40s: 96\.00% of 500 tool calls at ≤ 1 s; want ≥ 99%$/],
      ["client p99", i => { for (const w of i.windows) w.client.renew = hist(500, 400, 480); }, "p99", /^client renew: 96\.00% of 2500 at ≤ 1 s \(clean steady windows\)$/],
      ["service op p99", i => { for (const w of i.windows) w.client.peer_list = hist(10, 8, 9); }, "p99", /^client peer_list: 90\.00% of 50 at ≤ 1 s \(clean steady windows\); want at most 1% slower, rounded up$/],
      ["missing le1", i => { for (const w of i.windows) delete w.tools.dm_send!.le1; }, "p99", /^dm_send: 0\.00% of 2500 at ≤ 1 s over the steady period$/],
      ["world stop", i => { i.queueSteady = stop(0.71); }, "stop", /^steady world stop 71\.0%; want ≤ 70\.0%$/],
      ["world stop unmeasured", i => { i.queueSteady = null; }, "stop", /^no steady write-queue sample: world stop unmeasured$/],
      ["other", i => { i.windows[2]!.clientErrors = { "dm_send/x": 1 }; }, "other", /^client errors: \{"dm_send\/x":1\}$/],
      // Mention accounting (#1518), with the service on: a mention lost, and invocations none of which mentioned anyone.
      ["mention lost", i => { svcOn(i); Object.assign(i.finals[0]!, { mentSent: ["0:1"], mentGot: [] }); }, "other", /^1 of 1 invocations' @mentions never reached the session they named \(e\.g\. 0:1\)$/],
      ["no mention", i => { svcOn(i); Object.assign(i.finals[0]!, { mentSent: [], mentGot: [] }); }, "other", /^none of 1 invocations @mentioned a session \(--mention-share 0\.25\)$/],
    ];
    for (const [name, mutate, item, text] of cases) {
      const i = base();
      mutate(i);
      const v = judge(i), block = pilotBlock(i.o, v, i.connected, i.queueSteady, toolSteadyHist);
      expect({ name, items: items(v) }).toEqual({ name, items: [item] });
      expect({ name, matched: v.failures.some(f => text.test(f)) }, v.failures.join("\n")).toEqual({ name, matched: true });
      expect({ name, verdict: block[0] }).toEqual({ name, verdict: "PILOT GATE: FAIL" });
      const failing = block.slice(1).filter(l => /: FAIL/.test(l)).map(l => l.trim().split(":")[0]);
      const label: string = { connect: "connect", dms: "lost DMs", leases: "lapsed leases", p99: "tool p99 ≤ 1 s", stop: "world stop ≤ 70%", other: "other checks" }[item]!;
      expect({ name, failing }).toEqual({ name, failing: [label] });
    }
  });

  // The latency bar is the one the run always had: the same fleet fails on every 100 ms check, worded as before, and the
  // world stop isn't gated. Mutation: the edge picked from the pilot bar regardless of --gate.
  test("a run with the dashboard leg on fails without its result, and its latency miss counts against the p99 item", () => {
    const on = ["--gate", "pilot", "--dashboard-period", "1"];
    expect(judge({ ...base(on) }).failures).toEqual(["dashboard: the leg never ran"]);
    const views = Object.fromEntries(DASH_VIEWS.map(v => [v.view, { buckets: BUCKETS.map(le => le < 1 ? 0 : 20), count: 20, sum: 0, errors: 0 }]));
    const slow: DashResult = { periodMs: 1000, polls: 60, requests: 0, errors: {}, firstErrors: [], firstAt: 0, lastAt: 59_000, skipped: {}, views };
    const reads: DashRow[] = [{ action: "admin.read", target: "x", route: null, view: "thread", allow: null }];
    // Every request at 1 s: within the pilot edge, past the latency bar's.
    expect(judge({ ...base(on), dashboard: { result: slow, rows: reads } }).failures).toEqual([]);
    const latency = judge({ ...base(["--dashboard-period", "1"]), dashboard: { result: slow, rows: reads } });
    expect(latency.tagged.filter(f => f.text.startsWith("dashboard"))).toEqual([{ text: expect.stringMatching(/^dashboard: 0\.00% of 360 requests at ≤ 100 ms/), item: "p99" }]);
  });

  test("the latency bar is unchanged", () => {
    const i = base([]);
    i.queueSteady = stop(0.99);
    const want = [
      ...[20, 30, 40, 50, 60].map(t => `t=${t}s: 80.00% of 500 tool calls at ≤ 100 ms; want ≥ 99%`),
      "dm_send: 80.00% of 2500 at ≤ 100 ms over the steady period",
      "all tools: 80.00% of 2500 at ≤ 100 ms over the steady period",
      ...CLIENT_OPS.map(op => `client ${op}: 80.00% of 2500 at ≤ 100 ms (clean steady windows)`),
      "client peer_list: 80.00% of 50 at ≤ 100 ms (clean steady windows); want at most 1% slower, rounded up",
    ];
    expect(judge(i).failures).toEqual(want);
    // Without the 1 s count (a latency run's windows carry none) the verdict is the same.
    for (const w of i.windows) delete w.tools.dm_send!.le1;
    expect(judge(i).failures).toEqual(want);
    // A driver-seen lapse adds nothing to the latency bar's list (the summary still reports it).
    const lapsedRun = judge({ ...i, finals: [{ ...i.finals[0]!, lapsed: 2, lapsedFirst: ["a", "b"] }] });
    expect({ failures: lapsedRun.failures, lapsed: lapsedRun.lapsed, first: lapsedRun.lapsedFirst }).toEqual({ failures: want, lapsed: 2, first: ["a", "b"] });
    // The connect miss comes first, as the run always reported it.
    expect(judge({ ...i, connected: 2, connectErrors: { http_429: 298 } }).failures[0]).toBe(`only 2 of 300 sessions connected: {"http_429":298}`);
  });
});

async function run(extra: string[]): Promise<{ code: number; out: string; summary: any }> {
  const dir = mkdtempSync(join(tmpdir(), "gb-loadtest-test-"));
  try {
    // runCli kills the whole process group on timeout: the coordinator, its drivers and the server.
    const { code, out, err } = await runCli([join(ROOT, "scripts/loadtest.ts"),
      "--sessions", "8", "--service-workers", "2", "--svc-share", "0.2", "--peer-share", "0.1", "--read-share", "0.3", "--mention-share", "0.5", "--users", "2", "--drivers", "2", "--duration", "14", "--warmup", "2", "--window", "2",
      "--period", "1", "--boards", "2", "--post-share", "0.2", "--churn", "0.5", "--churn-every", "5", "--grace", "1", "--dashboard-period", "1",
      "--out", dir, ...extra], { bin: process.execPath, cwd: ROOT, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 60_000 });
    let summary: any;
    try { summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")); } catch { summary = undefined; }
    return { code, out: out + err, summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("loadtest dashboard leg (#1651)", () => {
  // n requests: `fast` of them at 25 ms, the rest at 0.25 s.
  const hist = (n: number, fast: number): Hist => ({ buckets: BUCKETS.map(le => le < 0.025 ? 0 : le < 0.25 ? fast : n), count: n, sum: 0, errors: 0 });
  // 20 polls at 1 s, every view answered at 25 ms.
  const result = (over: Partial<DashResult> = {}): DashResult => ({
    periodMs: 1000, polls: 20, requests: 20 * DASH_VIEWS.length, errors: {}, firstErrors: [], firstAt: 0, lastAt: 19_000, skipped: {},
    views: Object.fromEntries(DASH_VIEWS.map(v => [v.view, hist(20, 20)])),
    ...over,
  });
  // One gate allow per route and target (role-bindings asked for three targets).
  const gateRows = (n = 1): DashRow[] => [...new Set(DASH_VIEWS.map(v => `/api/admin/${v.route}`))].flatMap(route =>
    (route.endsWith("role-bindings") ? ["a", "b", "c"] : ["t"]).flatMap(target => Array.from({ length: n }, () => ({ action: "authz.decision" as const, target, route, view: null, allow: true }))));
  const reads = (n = 1): DashRow[] => ["thread", "conversation"].flatMap(view => Array.from({ length: n }, () => ({ action: "admin.read" as const, target: `${view}-target`, route: null, view, allow: null })));
  const judged = (r: DashResult, rows: DashRow[] = [...gateRows(), ...reads()], optional?: Set<string>) => judgeDashboard(r, rows, 20_000, 0.1, "≤ 100 ms", tooSlow, optional).map(f => f.text);

  test("a dashboard that kept its cadence, answered fast and wrote one row per key passes", () => {
    expect(judged(result())).toEqual([]);
  });

  test("each miss fails alone: cadence, a view never answered, an error, the latency pool, a deny, a key over the bound", () => {
    expect(judged(result({ polls: 15 }))).toEqual(["dashboard: 15 polls; want ≥ 80% of 20 (one per 1 s)"]);
    const { thread: _, ...noThread } = result().views;
    expect(judged(result({ views: noThread, skipped: { thread: 20 } }))).toEqual(["dashboard thread: no request answered (no target in 20 polls)"]);
    expect(judged(result({ errors: { "users:500": 1 }, firstErrors: ["users: HTTP 500"] }))[0]).toMatch(/^dashboard errors: \{"users:500":1\} \(e\.g\. users: HTTP 500\)$/);
    // 360 requests may hold 4 slow ones (1% rounded up); 5 fail the pool.
    expect(judged(result({ views: { ...result().views, users: hist(20, 15) } }))[0]).toMatch(/^dashboard: 98\.61% of 360 requests at ≤ 100 ms/);
    expect(judged(result({ views: { ...result().views, users: hist(20, 16) } }))).toEqual([]);
    expect(judged(result(), [...gateRows(), ...reads(), { action: "authz.decision", target: null, route: "/api/admin/users", view: null, allow: false }])).toEqual(["dashboard: 1 gate denies for the dashboard admin (e.g. /api/admin/users)"]);
    // One gate row per route and target per window: a second for the same key is over, one for another target isn't.
    expect(judged(result(), [...gateRows(), ...reads(), { action: "authz.decision", target: "t", route: "/api/admin/users", view: null, allow: true }])[0]).toMatch(/gate \/api\/admin\/users t: 2 rows/);
    expect(judged(result(), [...gateRows(), ...reads(), { action: "authz.decision", target: "u", route: "/api/admin/users", view: null, allow: true }])).toEqual([]);
    expect(judged(result(), [...gateRows(), ...reads(2)])[0]).toMatch(/admin\.read thread thread-target: 2 rows/);
    expect(judged(result(), gateRows())).toEqual(["dashboard: no admin.read row for the thread or conversation it opened"]);
  });

  // A run without the service has no team, and one without posts no thread: those views go unanswered by design
  // (audit M1). Mutation: every view required whatever the mix.
  test("a view the run's mix can't give a target may go unanswered; any other may not", () => {
    const { team: _t, "team-bindings": _b, ...noTeam } = result().views;
    const teamless = result({ views: noTeam, skipped: { team: 20, "team-bindings": 20 } });
    expect(judged(teamless, undefined, optionalViews(false, true))).toEqual([]);
    expect(judged(teamless, undefined, optionalViews(true, true))).toEqual(["dashboard team: no request answered (no target in 20 polls)", "dashboard team-bindings: no request answered (no target in 20 polls)"]);
    const { thread: _r, ...noThread } = result().views;
    expect(judged(result({ views: noThread, skipped: { thread: 20 } }), undefined, optionalViews(true, false))).toEqual([]);
    expect([...optionalViews(false, false)].sort()).toEqual(["team", "team-bindings", "thread"]);
  });

  // Only the latency pool is the pilot's p99 item; a missed cadence is another check (audit L1).
  test("a missed cadence is an untagged failure, the latency pool a p99 one", () => {
    const tags = (r: DashResult) => judgeDashboard(r, [...gateRows(), ...reads()], 20_000, 0.1, "≤ 100 ms", tooSlow).map(f => f.item ?? "other");
    expect(tags(result({ polls: 15 }))).toEqual(["other"]);
    expect(tags(result({ views: { ...result().views, users: hist(20, 15) } }))).toEqual(["p99"]);
  });

  test("the dedup bound is one row per window the polling spans, plus its first", () => {
    expect([dedupBound(0), dedupBound(ADMIN_ROW_WINDOW_MS - 1), dedupBound(ADMIN_ROW_WINDOW_MS), dedupBound(3.5 * ADMIN_ROW_WINDOW_MS)]).toEqual([1, 1, 2, 4]);
    // An hour's run spans six windows: each route and target may write seven rows.
    expect(judged(result({ lastAt: 60 * 60_000 }), [...gateRows(7), ...reads(7)])).toEqual([]);
    expect(judged(result({ lastAt: 60 * 60_000 }), [...gateRows(8), ...reads()])[0]).toMatch(/over the dedup bound \(7 per route and target\)/);
    // The span runs to the last poll's end: a last poll that started just short of a window and ended past it allows
    // the row its late requests wrote (audit L3).
    const lastAt = 2 * ADMIN_ROW_WINDOW_MS - 500;
    expect(judged(result({ lastAt }), [...gateRows(3), ...reads()])[0]).toMatch(/over the dedup bound \(2 per route and target\)/);
    expect(judged(result({ lastAt, lastEndAt: lastAt + 1000 }), [...gateRows(3), ...reads()])).toEqual([]);
  });

  test("the leg runs in every profile at the page's 10 s, and --dashboard-period 0 turns it off", () => {
    expect([options([]).dashPeriodS, options(["--quick"]).dashPeriodS, options(["--dashboard-period", "0"]).dashPeriodS]).toEqual([10, 10, 0]);
  });
});

describe("loadtest run", () => {
  test("a small fleet with churn passes every gate and drains to zero", async () => {
    const r = await run([]);
    expect({ code: r.code, failures: r.summary?.failures }, r.out).toEqual({ code: 0, failures: [] });
    // Seven windows; the first spans the warm-up, so six are steady (#1038).
    expect({ windows: r.summary.windows, steady: r.summary.steadyWindows }).toEqual({ windows: 7, steady: 6 });
    expect(r.summary.dms.sent).toBeGreaterThan(0);
    expect(r.summary.dms.lost).toBe(0);
    expect(r.summary.misdelivered).toBe(0);
    expect(r.summary.boardDeliveries).toBeGreaterThan(0);
    expect(Object.values(r.summary.drained)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r.summary.hostedRowsAfter).toBe(0);
    // The server's write queue, over the steady period (#1510): every hosted call goes through the gate.
    expect(r.summary.queueSteady.bodies).toBeGreaterThan(0);
    expect(r.summary.queueSteady.busy).toBeGreaterThan(0);
    expect(r.summary.queueSteady.busy).toBeLessThan(1);
    expect(r.summary.queueSteady.sites.gate.bodies).toBeGreaterThan(0);
    // The service's paths ran and were measured: invocations (service.invoke, queueLanes) each reached a lane and came
    // back to their invoker; peer_list (alias.see_service) and the lanes' replies show up per op and per server tool.
    const svc = r.summary.service;
    expect(svc.invocations, r.out).toBeGreaterThan(0);
    expect({ reachedLane: svc.reachedLane, replied: svc.replied, lost: svc.lost }).toEqual({ reachedLane: svc.invocations, replied: svc.invocations, lost: 0 });
    // The server's record: each invocation allowed through a team's binding, on the service's queue board.
    expect({ teamAllowed: svc.teamAllowed, boardScope: svc.boardScope, laneEchoes: svc.laneEchoes }).toEqual({ teamAllowed: svc.invocations, boardScope: "service:loadsvc", laneEchoes: 0 });
    for (const op of ["svc_invoke", "svc_reply", "svc_rtt", "peer_list"]) expect({ op, count: r.summary.clientSteady[op]?.count > 0 }).toEqual({ op, count: true });
    expect(r.summary.toolSteady.peer_list?.count).toBeGreaterThan(0);
    // The service board's other canSee sites (#1511): board_list, board_read, the snapshot and the catalog each ran as
    // its own op, and each result showed the board (the reads of its posts, some posts).
    for (const op of ["board_list", "board_read", "snapshot", "catalog"]) {
      expect({ op, count: r.summary.clientSteady[op]?.count > 0 }).toEqual({ op, count: true });
      const p = svc.reads[op];
      expect({ op, ok: p.ok > 0, named: p.named, content: op === "snapshot" ? p.content > 0 : p.content }).toEqual({ op, ok: true, named: p.ok, content: op === "snapshot" ? true : p.ok });
    }
    expect(svc.reads.catalog_connect.named).toBe(svc.reads.catalog_connect.ok);
    // Mention resolution on the service board (#1518): some invocations named another user session, which was told.
    expect(svc.mentions.sent, r.out).toBeGreaterThan(0);
    expect({ received: svc.mentions.received >= svc.mentions.sent, lost: svc.mentions.lost }).toEqual({ received: true, lost: 0 });
    // The dashboard leg (#1651 D6) polled every view throughout, every answer a 200, and its polling wrote one gate row
    // per route and target and one admin.read per content view: the run's span is inside one dedup window.
    const dash = r.summary.dashboard;
    expect(dash.polls, r.out).toBeGreaterThanOrEqual(10);
    expect(dash.errors).toEqual({});
    expect(Object.keys(dash.views).sort()).toEqual(DASH_VIEWS.map(v => v.view).sort());
    expect(dash.rows).toEqual({ gate: DASH_VIEWS.length, adminRead: 2, bound: 1 });
  }, 90_000);

  test("with no invocations the reads still rotate: board_list, the snapshot and the catalog each run and see the board", async () => {
    const r = await run(["--svc-share", "0"]);
    expect({ code: r.code, failures: r.summary?.failures }, r.out).toEqual({ code: 0, failures: [] });
    const svc = r.summary.service;
    expect(svc.invocations).toBe(0);
    for (const op of ["board_list", "snapshot", "catalog"]) {
      expect({ op, count: r.summary.clientSteady[op]?.count > 0 }).toEqual({ op, count: true });
      const p = svc.reads[op];
      expect({ op, ok: p.ok > 0, named: p.named }).toEqual({ op, ok: true, named: p.ok });
    }
    // board_read has no answered thread to read, so it never runs.
    expect({ steady: r.summary.clientSteady.board_read, proved: svc.reads.board_read.ok }).toEqual({ steady: undefined, proved: 0 });
  }, 90_000);

  test("a lease cap below the fleet fails the run and names why", async () => {
    const r = await run(["--env", "GRAYBOARD_DELIVERY_LEASES_PER_CONTEXT=2"]);
    expect(r.code, r.out).toBe(1);
    expect(r.summary.failures.join("\n")).toMatch(/only \d+ of 8 sessions connected/);
    expect(r.summary.failures.join("\n")).toMatch(/capacity refusals/);
  }, 90_000);
});
