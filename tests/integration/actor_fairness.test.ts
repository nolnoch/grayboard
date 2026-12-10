// #1691 §5 and test 10: the per-actor tier under one grant. A looping actor is refused at its own tier, its refusals
// spend nothing of the aggregate, and its 200 siblings keep admission; actor-less calls keep #1690's aggregate. The
// limiters are in-memory, so on either backend (CI's test-pg job runs this file on Postgres) they behave alike; the
// audit rows go through the repo.
import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TestServer } from "../support/server.ts";
import { issueOAuth } from "../helpers/oauth.ts";
import { accessAudits } from "../support/audit.ts";
import { drained } from "../support/repo_sql.ts";
import { OPENCODE_CLIENT } from "../../src/server/oauth-config.ts";
import { DEFAULT_ACTOR_LIMITS } from "../../src/server/config.ts";
import { DEFAULT_HOSTED_REQUEST_LIMIT, DEFAULT_HOSTED_SUBSCRIBER_LIMIT } from "../../src/server/rate_limit.ts";
import { actorRefusalCount } from "../../src/server/metrics.ts";

const actor = (n: number) => ({ id: `act_${n.toString(16).padStart(16, "0")}`, label: `agent-${n}` });

// Mutation: take the aggregate before the actor (the looper's refusals drain it and siblings are refused), or key the
// actor bucket by the context (the first sibling is refused).
test("200 actors and a looper under one grant: the looper is refused at its tier, spends no aggregate token, and every sibling is admitted", async () => {
  const now = 0;
  const srv = await TestServer.open({}, { now: () => now });
  try {
    const { authed } = await issueOAuth(srv.app.repo, srv.app.oauth.resource, "alice@example.com", ["grayboard:tools"], Date.now(), OPENCODE_CLIENT);
    const { admitHosted } = srv.app.application;
    const admit = (a: ReturnType<typeof actor> | null, role: "native" | "subscriber" = "native", leased = false) => {
      try { admitHosted({ authed, clientId: OPENCODE_CLIENT, actor: a }, null, role, leased); return "ok"; }
      catch (e) { return (e as { message: string }).message; }
    };
    const looper = actor(0), before = actorRefusalCount("native");
    const loop = Array.from({ length: 1000 }, () => admit(looper));
    // The clock never moves: the looper gets its burst, then every call is refused at its own tier.
    const burst = DEFAULT_ACTOR_LIMITS.hostedRequest.burst;
    expect(loop.slice(0, burst).every(r => r === "ok")).toBe(true);
    // Its hints stagger one token apart and stop at its own bucket's whole refill (#1691 §5).
    const fullS = Math.ceil(burst / DEFAULT_ACTOR_LIMITS.hostedRequest.perSec);
    expect(new Set(loop.slice(burst))).toEqual(new Set(Array.from({ length: fullS }, (_, i) => `too many requests for this agent; retry in ${i + 1}s`)));
    expect(actorRefusalCount("native") - before).toBe(1000 - burst);
    // 200 siblings, one call each: 200 plus the looper's 120 fit the aggregate's 480 only if its 880 refusals spent none.
    const siblings = Array.from({ length: 200 }, (_, i) => actor(i + 1));
    expect(siblings.map(a => admit(a)).filter(r => r !== "ok")).toEqual([]);
    // The rest of the aggregate goes to actor-less calls, then the aggregate refuses as #1690's did, naming the client.
    const left = DEFAULT_HOSTED_REQUEST_LIMIT.burst - burst - 200;
    expect(Array.from({ length: left }, () => admit(null)).every(r => r === "ok")).toBe(true);
    expect(admit(null)).toBe("too many connections for this client; retry in 1s");
    // An actor its own tier admits is refused at the aggregate now, as the aggregate's refusal.
    expect(admit(actor(999))).toBe("too many connections for this client; retry in 1s");
    expect(actorRefusalCount("native") - before).toBe(1000 - burst);
    // One streak row for the looper (scope actor) and one for the aggregate, not one per call.
    await drained(srv);
    const rows = (await accessAudits(srv, "hosted.rate_limited")).map(r => r.detail);
    expect(rows).toEqual([
      { bucket: "native", client_id: OPENCODE_CLIENT, scope: "actor", actor: looper.id, retry_after_ms: 125 },
      { bucket: "native", client_id: OPENCODE_CLIENT, retry_after_ms: 13 },
    ]);
    // The subscriber tier is its own: the looper's native refusals leave its delivery upkeep admitted, and its own
    // subscriber burst refuses at the actor tier too.
    const upkeep = Array.from({ length: DEFAULT_ACTOR_LIMITS.hostedSubscriber.burst + 1 }, () => admit(looper, "subscriber"));
    expect(upkeep.slice(0, -1).every(r => r === "ok")).toBe(true);
    expect(upkeep.at(-1)).toBe("too many requests for this agent; retry in 1s");
    expect(DEFAULT_HOSTED_SUBSCRIBER_LIMIT.burst).toBeGreaterThan(DEFAULT_ACTOR_LIMITS.hostedSubscriber.burst + DEFAULT_ACTOR_LIMITS.hostedLease.burst);
    // Its held lease's upkeep has a bucket of its own: children's starts and ends spending the subscriber bucket never
    // starve the renewals that keep its root's lease alive. Mutation: charge a leased request to the subscriber bucket.
    const lease = actorRefusalCount("lease");
    const renewals = Array.from({ length: DEFAULT_ACTOR_LIMITS.hostedLease.burst + 1 }, () => admit(looper, "subscriber", true));
    expect(renewals.slice(0, -1).every(r => r === "ok")).toBe(true);
    expect(renewals.at(-1)).toBe("too many requests for this agent; retry in 1s");
    expect(actorRefusalCount("lease") - lease).toBe(1);
  } finally { await srv.stop(); }
});

// The bind bucket's actor tier (§5: a quarter of the aggregate's), over real HTTP with the header: a re-bind loop under
// one actor is refused "for this agent", and a sibling actor of the same grant still binds. Mutation: drop the actor
// tier from bindNow's take (the loop runs on to the aggregate's burst).
test("a bind loop under one actor is refused at its tier; a sibling actor binds", async () => {
  const now = 0;
  const srv = await TestServer.open({}, { now: () => now, actorLimits: { ...DEFAULT_ACTOR_LIMITS, bind: { burst: 3, perSec: 0.25 } } });
  const clients: Client[] = [];
  try {
    const { token } = await issueOAuth(srv.app.repo, srv.app.oauth.resource, "alice@example.com", ["grayboard:tools"], Date.now(), OPENCODE_CLIENT);
    const as = async (label: string) => {
      const client = new Client({ name: "fair", version: "1" }, { supportedProtocolVersions: ["2026-07-28"], versionNegotiation: { mode: { pin: "2026-07-28" } } });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}`, "X-Grayboard-Actor": label } },
      }));
      return client;
    };
    const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text: string }[]).map(c => c.text).join("");
    const a = await as("a"), b = await as("b");
    const before = actorRefusalCount("bind");
    for (const name of ["a1", "a2", "a3"]) expect((await a.callTool({ name: "bind", arguments: { name, create: true } })).isError).not.toBe(true);
    const refused = await a.callTool({ name: "bind", arguments: { name: "a4", create: true } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("too many binds for this agent; retry in 4s");
    expect(actorRefusalCount("bind") - before).toBe(1);
    expect((await b.callTool({ name: "bind", arguments: { name: "b1", create: true } })).isError).not.toBe(true);
    await drained(srv);
    const rows = (await accessAudits(srv, "bind.rate_limited")).map(r => r.detail);
    expect(rows).toEqual([expect.objectContaining({ client_id: OPENCODE_CLIENT, scope: "actor", actor: expect.stringMatching(/^act_[0-9a-f]{16}$/), bind: "a4" })]);
  } finally {
    for (const c of clients) await c.close();
    await srv.stop();
  }
});
