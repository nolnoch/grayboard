import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTOR_REFUSALS, actorRefusalCount, assertionCount, countActorRefusal, countAssertion, countGate, countInstanceLock, countRefusal, instanceLockCount, INSTANCE_LOCK_EVENTS, forgetToolSeries, gateCount, lagSamplerUsers, PRIOR_METHODS, lagWindow, LATENCY_BUCKETS, observeTool, queueStatementsBody, render, startLagSampler, statementTotals } from "./metrics.ts";
import { DEFAULT_MCP_LIMITS, parseMetricsAddr } from "./config.ts";
import { ASSERTION_REFUSALS } from "./oauth-types.ts";
import { TestServer } from "../../tests/support/server.ts";
import { until } from "../../tests/support/until.ts";
import { issueOAuth } from "../../tests/helpers/oauth.ts";

// One sample line's value, or undefined when the series is absent.
const sample = (text: string, series: string) => {
  const line = text.split("\n").find(l => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

test("render writes the exposition format: types, cumulative buckets, escaped labels", () => {
  observeTool("render_probe", 0.003);
  observeTool("render_probe", 0.2);
  countRefusal("resource_watch");
  const text = render({ probe_gauge: { help: "A probe.", values: [{ value: 3, labels: { kind: 'a"b\\c' } }] } });
  expect(text.endsWith("\n")).toBe(true);
  expect(text).toContain("# TYPE grayboard_tool_call_duration_seconds histogram");
  expect(text).toContain("# TYPE grayboard_capacity_refusals_total counter");
  expect(sample(text, 'grayboard_tool_call_duration_seconds_bucket{tool="render_probe",le="0.0025"}')).toBe(0);
  expect(sample(text, 'grayboard_tool_call_duration_seconds_bucket{tool="render_probe",le="0.005"}')).toBe(1);
  expect(sample(text, 'grayboard_tool_call_duration_seconds_bucket{tool="render_probe",le="0.25"}')).toBe(2);
  expect(sample(text, 'grayboard_tool_call_duration_seconds_bucket{tool="render_probe",le="+Inf"}')).toBe(2);
  expect(sample(text, 'grayboard_tool_call_duration_seconds_count{tool="render_probe"}')).toBe(2);
  expect(sample(text, 'grayboard_tool_call_duration_seconds_sum{tool="render_probe"}')).toBeCloseTo(0.203);
  expect(sample(text, 'grayboard_capacity_refusals_total{kind="resource_watch"}')).toBeGreaterThanOrEqual(1);
  // Every kind is present from the start, so a rate() over a fresh process starts at zero, not absent.
  expect(sample(text, 'grayboard_capacity_refusals_total{kind="mcp_exchange"}')).toBeGreaterThanOrEqual(0);
  expect(sample(text, 'grayboard_probe_gauge{kind="a\\"b\\\\c"}')).toBe(3);
  expect(text).toMatch(/^grayboard_build_info\{version="[^"]+"\} 1$/m);
  expect(sample(text, "grayboard_process_resident_memory_bytes")).toBeGreaterThan(0);
  expect(LATENCY_BUCKETS).toEqual([...LATENCY_BUCKETS].sort((a, b) => a - b));
});

// #1754: each instance lock event renders as its own counter, present at zero from the start.
test("instance lock events render one counter each, counted by kind", () => {
  const before = Object.fromEntries(INSTANCE_LOCK_EVENTS.map(k => [k, instanceLockCount(k)]));
  countInstanceLock("retake");
  countInstanceLock("fenced_write");
  countInstanceLock("fenced_write");
  const text = render();
  expect(text).toContain("# TYPE grayboard_instance_lock_retakes_total counter");
  expect(sample(text, "grayboard_instance_lock_retakes_total")).toBe(before.retake! + 1);
  expect(sample(text, "grayboard_instance_lock_check_failures_total")).toBe(before.check_failure!);
  expect(sample(text, "grayboard_instance_lock_fenced_writes_total")).toBe(before.fenced_write! + 2);
});

// #1537 PR 0. Mutations: queueStatementsBody binning round trips into the statements histogram (the round-trip
// series reads 0, the statement sum 13 more); countGate ignoring `method` for the gate site (selection reads 0);
// gateCount without a method not summing (reads one method's).
test("statements and round trips per body render as per-site histograms; the gate counter carries its method", () => {
  const at = statementTotals("renew");
  queueStatementsBody("renew", 8, 8);
  queueStatementsBody("renew", 14, 5);
  expect(statementTotals("renew")).toEqual({ bodies: at.bodies + 2, statements: at.statements + 22, roundTrips: at.roundTrips + 13 });
  const sel = gateCount("gate", "keyed", "selection"), ctl = gateCount("gate", "keyed", "renew"), all = gateCount("gate", "keyed"), prior = gateCount("prior", "miss");
  countGate("gate", "keyed", "selection");
  countGate("gate", "keyed", "renew");
  countGate("prior", "miss");
  expect([gateCount("gate", "keyed", "selection") - sel, gateCount("gate", "keyed", "renew") - ctl, gateCount("gate", "keyed") - all, gateCount("prior", "miss") - prior]).toEqual([1, 1, 2, 1]);
  const text = render();
  expect(text).toContain("# TYPE grayboard_write_queue_statements histogram");
  expect(text).toContain("# TYPE grayboard_write_queue_round_trips histogram");
  expect(sample(text, 'grayboard_write_queue_statements_count{site="renew"}')).toBe(at.bodies + 2);
  expect(sample(text, 'grayboard_write_queue_statements_sum{site="renew"}')).toBe(at.statements + 22);
  expect(sample(text, 'grayboard_write_queue_round_trips_sum{site="renew"}')).toBe(at.roundTrips + 13);
  // 8 is at or under the le="8" bucket; 14 isn't (the next edge is 15).
  expect(sample(text, 'grayboard_write_queue_statements_bucket{site="renew",le="8"}')! - sample(text, 'grayboard_write_queue_statements_bucket{site="renew",le="6"}')!).toBeGreaterThanOrEqual(1);
  expect(sample(text, 'grayboard_hosted_gate_bodies_total{site="gate",method="selection",outcome="keyed"}')).toBe(sel + 1);
  expect(sample(text, 'grayboard_hosted_gate_bodies_total{site="gate",method="renew",outcome="keyed"}')).toBe(ctl + 1);
  expect(sample(text, 'grayboard_hosted_gate_bodies_total{site="prior",method="tool",outcome="miss"}')).toBe(prior + 1);
  // Every method's series is present from the start.
  expect(sample(text, 'grayboard_hosted_gate_bodies_total{site="gate",method="pending",outcome="miss"}')).toBeGreaterThanOrEqual(0);
});

// #1537 C5/C7: the prior site carries the call that reused its exchange's verdict, each of its methods present from the
// start. Mutation: countGate ignoring `method` for the prior site (renew's prior counts as tool's).
test("the prior counter carries its method: a tool call's, and the subscriber's renew, receipt, pending, open and bind", () => {
  const at = Object.fromEntries(PRIOR_METHODS.map(m => [m, gateCount("prior", "keyed", m)]));
  for (const m of PRIOR_METHODS) countGate("prior", "keyed", m);
  expect(Object.fromEntries(PRIOR_METHODS.map(m => [m, gateCount("prior", "keyed", m) - at[m]!]))).toEqual({ tool: 1, renew: 1, receipt: 1, pending: 1, open: 1, bind: 1 });
  const text = render();
  for (const m of PRIOR_METHODS) expect(sample(text, `grayboard_hosted_gate_bodies_total{site="prior",method="${m}",outcome="keyed"}`)).toBe(at[m]! + 1);
  expect(sample(text, 'grayboard_hosted_gate_bodies_total{site="prior",method="bind",outcome="skipped"}')).toBeGreaterThanOrEqual(0);
});

// #1691 §5: the actor tier's refusals, one series per kind, with no user, client or actor label.
test("actor-tier refusals render one series per kind and carry no caller labels", () => {
  const at = Object.fromEntries(ACTOR_REFUSALS.map(k => [k, actorRefusalCount(k)]));
  countActorRefusal("native"); countActorRefusal("actor_limiter_full", 3);
  const text = render();
  expect(text).toContain("# TYPE grayboard_hosted_actor_refused_total counter");
  for (const k of ACTOR_REFUSALS) expect(sample(text, `grayboard_hosted_actor_refused_total{kind="${k}"}`)).toBe(at[k]! + (k === "native" ? 1 : k === "actor_limiter_full" ? 3 : 0));
  expect(text.split("\n").filter(l => l.startsWith("grayboard_hosted_actor_refused_total{"))).toHaveLength(ACTOR_REFUSALS.length);
});

// #1683 C: every JWT-bearer assertion, one series for mints and one per refusal reason (a closed, typed set), none per
// issuer or credential.
test("assertions render minted and one series per refusal reason", () => {
  const minted = assertionCount("minted"), throttled = assertionCount("throttled"), replay = assertionCount("replay");
  countAssertion({ minted: true }); countAssertion({ refused: "replay" }); countAssertion({ refused: "throttled" });
  const text = render();
  expect(text).toContain("# TYPE grayboard_oauth_assertions_total counter");
  expect(sample(text, 'grayboard_oauth_assertions_total{result="minted"}')).toBe(minted + 1);
  expect(sample(text, 'grayboard_oauth_assertions_total{result="refused",reason="replay"}')).toBe(replay + 1);
  expect(sample(text, 'grayboard_oauth_assertions_total{result="refused",reason="throttled"}')).toBe(throttled + 1);
  expect(text.split("\n").filter(l => l.startsWith("grayboard_oauth_assertions_total{"))).toHaveLength(ASSERTION_REFUSALS.length + 1);
});

// A capacity refusal that doesn't count itself reads zero on the dashboard while clients are refused.
// Every site that answers with a capacity message counts on that line or the one before, or says
// where it's counted.
test("every capacity refusal site counts its refusal", () => {
  const dir = import.meta.dir, sites: string[] = [], uncounted: string[] = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "metrics.ts")) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/capacity reached|childCapacity\(|too many attachment requests/.test(line) || /function childCapacity/.test(line)) return;
      sites.push(`${file}:${i + 1}`);
      if (!/countRefusal\(|counted in reserve\(\)/.test(`${lines[i - 1]}\n${line}`)) uncounted.push(`${file}:${i + 1}`);
    });
  }
  expect(sites.length).toBeGreaterThanOrEqual(14);
  expect(uncounted).toEqual([]);
});

test("a background server holds one lag sampler reference until it stops", async () => {
  const before = lagSamplerUsers();
  const srv = await TestServer.open({}, { background: true, retentionFirstDelayMs: 3_600_000 });
  try { expect(lagSamplerUsers()).toBe(before + 1); } finally { await srv.stop(); }
  expect(lagSamplerUsers()).toBe(before);
  const quiet = await TestServer.open();
  try { expect(lagSamplerUsers()).toBe(before); } finally { await quiet.stop(); }
});

test("a metrics port in use fails startup", async () => {
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  try {
    await expect(TestServer.open({ metricsAddr: { hostname: "127.0.0.1", port: taken.port! } })).rejects.toThrow();
  } finally { void taken.stop(true); }
});

test("GRAYBOARD_METRICS_ADDR: a bare port binds loopback; host:port and [v6]:port as given", () => {
  expect(parseMetricsAddr(undefined)).toBeUndefined();
  expect(parseMetricsAddr("")).toBeUndefined();
  expect(parseMetricsAddr("9464")).toEqual({ hostname: "127.0.0.1", port: 9464 });
  expect(parseMetricsAddr("0.0.0.0:9464")).toEqual({ hostname: "0.0.0.0", port: 9464 });
  expect(parseMetricsAddr("[::1]:9464")).toEqual({ hostname: "::1", port: 9464 });
  expect(parseMetricsAddr("metrics.internal:9464")).toEqual({ hostname: "metrics.internal", port: 9464 });
  for (const bad of ["abc", "70000", ":9464", "host:", "1e3", " 9464"]) expect(() => parseMetricsAddr(bad)).toThrow("GRAYBOARD_METRICS_ADDR");
});

let stops: Array<() => void> = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });

test("the lag sampler records a blocked loop in its window, and stops by reference count", async () => {
  const stopA = startLagSampler(100), stopB = startLagSampler(100);
  stops.push(stopA, stopB);
  // monitorEventLoopDelay only measures once the loop has ticked after enable().
  await Bun.sleep(30);
  const end = performance.now() + 150;
  while (performance.now() < end) { /* block the loop */ }
  await until(() => (lagWindow()?.max ?? 0) >= 0.1, 2_000, "a 150 ms block never showed in a lag window");
  expect(render()).toMatch(/^grayboard_event_loop_lag_seconds\{quantile="1"\} /m);
  // #941: the window age grows while the loop runs no timer, read at scrape time.
  const blockEnd = performance.now() + 250;
  while (performance.now() < blockEnd) { /* block the loop */ }
  expect(sample(render(), "grayboard_event_loop_lag_window_age_seconds")!).toBeGreaterThanOrEqual(0.25);
  stopA();
  expect(lagWindow()).toBeDefined();
  stopB();
  expect(lagWindow()).toBeUndefined();
  expect(render()).not.toContain("grayboard_event_loop_lag_seconds");
  expect(render()).not.toContain("grayboard_event_loop_lag_window_age_seconds");
});

test("the listener serves /metrics on its own address, refuses anything else, and stops with the app", async () => {
  const srv = await TestServer.open({ metricsAddr: { hostname: "127.0.0.1", port: 0 }, mcpLimits: { ...DEFAULT_MCP_LIMITS, post: { global: 0, perContext: 0 } } });
  try {
    const base = `http://127.0.0.1:${srv.app.metrics!.port}`;
    const before = sample(await (await fetch(`${base}/metrics`)).text(), 'grayboard_capacity_refusals_total{kind="mcp_post"}')!;
    // A real refusal site: every POST /mcp is over a zero post cap.
    const { token } = await issueOAuth(srv.app.repo, srv.app.oauth.resource, "you@example.com", ["grayboard:tools"], Date.now());
    const refused = await fetch(`${srv.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
    expect(refused.status).toBe(429);
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    expect(sample(text, 'grayboard_capacity_refusals_total{kind="mcp_post"}')).toBe(before + 1);
    expect(sample(text, 'grayboard_mcp_admissions{kind="post"}')).toBe(0);
    expect(sample(text, "grayboard_delivery_leases")).toBe(0);
    expect(sample(text, "grayboard_hosted_sessions_holding")).toBe(0);
    expect(text).not.toContain("you@example.com");
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/metrics`, { method: "POST" })).status).toBe(405);
    // The public port never serves it.
    const main = await fetch(`${srv.base}/metrics`);
    expect(main.status).not.toBe(200);
    expect(await main.text()).not.toContain("grayboard_build_info");
  } finally { await srv.stop(); }
  await expect(fetch(`http://127.0.0.1:${srv.app.metrics!.port}/metrics`)).rejects.toThrow();
});

test("no GRAYBOARD_METRICS_ADDR, no listener", async () => {
  const srv = await TestServer.open();
  try { expect(srv.app.metrics).toBeUndefined(); } finally { await srv.stop(); }
});

test("a hosted tool call lands in the latency histogram under its own name", async () => {
  const srv = await TestServer.open({ metricsAddr: { hostname: "127.0.0.1", port: 0 }, hostedRequestLimit: { burst: 10_000, perSec: 10_000 } });
  try {
    const count = async () => sample(await (await fetch(`http://127.0.0.1:${srv.app.metrics!.port}/metrics`)).text(), 'grayboard_tool_call_duration_seconds_count{tool="board_list"}') ?? 0;
    const before = await count();
    const s = await srv.hosted("you@example.com", "be");
    await s.call("board_list");
    expect(await count()).toBe(before + 1);
    expect(sample(await (await fetch(`http://127.0.0.1:${srv.app.metrics!.port}/metrics`)).text(), "grayboard_hosted_sessions_holding")).toBeGreaterThanOrEqual(1);
  } finally { await srv.stop(); }
});

// It fills the process-wide registry's series guard, then frees it: a later test, in this file or another file
// bun runs in the same process, that names a new tool must read its own series, not `other` (#1515).
test("tool series past the guard fold into other", () => {
  const series = () => new Set([...render().matchAll(/^grayboard_tool_call_duration_seconds_count\{tool="([^"]+)"\}/gm)].map(m => m[1]));
  try {
    for (let i = 0; i < 80; i++) observeTool(`guard_probe_${i}`, 0.001);
    const tools = series();
    expect(tools.size).toBeLessThanOrEqual(65);
    expect(tools.has("other")).toBe(true);
  } finally { forgetToolSeries("guard_probe_"); }
  try {
    observeTool("guard_after_probe", 0.001);
    expect(series().has("guard_after_probe")).toBe(true);
  } finally { forgetToolSeries("guard_after_probe"); }
});
