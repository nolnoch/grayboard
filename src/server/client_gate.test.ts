import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClientGate, declaredRelease, outdatedMessage, type GateCaller } from "./client_gate.ts";
import { openDatabase } from "./db.ts";
import { CLI_CLIENT_ID } from "./oauth-config.ts";
import { RELEASE_HEADER, SERVER_RELEASE_HEADER } from "../shared/http.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";

const FLOOR = "4.1.0";
function gate(floor = FLOOR, streakKeys?: number) {
  const { db, repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
  const clock = { t: 1_000_000 };
  const seen: [GateCaller, string | null][] = [];
  const g = createClientGate(repo, { floor, release: "4.2.0", now: () => clock.t, onAccepted: (caller, release) => seen.push([caller, release]), streakKeys });
  const audit = (action: string) => (db.query(`SELECT actor, target, detail FROM access_log WHERE action = ? ORDER BY id`).all(action) as { actor: string | null; target: string; detail: string }[])
    .map(r => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
  return { g, audit, clock, seen };
}

const req = (release?: string) => new Request("http://x/api/whoami", { headers: release === undefined ? {} : { [RELEASE_HEADER]: release } });
const cli: GateCaller = { userId: 1, kind: "session", id: 7, email: "a@example.com", service: false };
const service: GateCaller = { userId: 1, kind: "session", id: 8, email: "svc@example.com", service: true };
const firstParty: GateCaller = { userId: 1, kind: "grant", id: "g1", clientId: "grayboard-pi", email: "a@example.com" };
const thirdParty: GateCaller = { userId: 1, kind: "grant", id: "g2", clientId: "some-registered-client", email: "a@example.com" };

test("a declared release below the floor is refused; at and above it passes and is recorded", async () => {
  const { g, seen } = gate();
  const below = g.check(req("4.0.9"), cli, "api")!;
  expect(below.status).toBe(426);
  expect(below.headers.get("Cache-Control")).toBe("no-store");
  expect(below.headers.get(SERVER_RELEASE_HEADER)).toBe("4.2.0");
  expect(below.headers.get("Upgrade")).toBeNull();
  expect(await below.json()).toEqual({ code: "client_outdated", message: outdatedMessage("4.0.9", FLOOR), min_release: FLOOR, server_release: "4.2.0" });
  expect(g.check(req("4.1.0"), cli, "api")).toBeNull();
  expect(g.check(req("v4.3.0"), firstParty, "mcp")).toBeNull();
  // A pre-release of the floor is below it.
  expect(g.check(req("4.1.0-rc1"), cli, "api")?.status).toBe(426);
  expect(seen).toEqual([[cli, "4.1.0"], [firstParty, "4.3.0"]]);
});

test("an unparsable or over-long header is refused as below the floor, and its text is never stored", async () => {
  const { g, audit } = gate();
  expect(declaredRelease(req("latest"))).toBe("unparsable");
  expect(declaredRelease(req("4.1.0" + "0".repeat(60)))).toBe("unparsable");
  // The release shape, but past Bun's 64-bit part range: refused as unreadable, not a throw (a 500) in the order.
  expect(declaredRelease(req("99999999999999999999.0.0"))).toBe("unparsable");
  expect(g.check(req("99999999999999999999.0.0"), cli, "api")?.status).toBe(426);
  const r = g.check(req("not a version"), thirdParty, "api")!;
  expect(r.status).toBe(426);
  expect((await r.json() as { message: string }).message).toContain("(an unreadable release)");
  expect(g.check(req("9".repeat(70)), thirdParty, "api")?.status).toBe(426);
  expect(JSON.stringify(audit("client.refused"))).not.toContain("not a version");
  expect(audit("client.refused")[0]!.detail.release).toBe("unparsable");
});

test("no header: a CLI session and a first-party OAuth client are refused; the service session and a third-party client are not judged", async () => {
  const { g, seen } = gate();
  const r = g.check(req(), cli, "api")!;
  expect(r.status).toBe(426);
  expect((await r.json() as { message: string }).message).toBe(outdatedMessage(null, FLOOR));
  expect(outdatedMessage(null, FLOOR)).toStartWith("grayboard before 4.1.0 is older than this server supports (≥ 4.1.0)");
  expect(g.check(req(), { ...firstParty, clientId: CLI_CLIENT_ID }, "api")?.status).toBe(426);
  expect(g.check(req(), firstParty, "mcp")?.status).toBe(426);
  expect(g.check(req(), service, "api")).toBeNull();
  expect(g.check(req(), thirdParty, "mcp")).toBeNull();
  expect(seen).toEqual([[service, null], [thirdParty, null]]);
});

test("the MCP form is a JSON-RPC error with a null id, its message before its data, under 512 characters", async () => {
  const { g } = gate();
  const r = g.check(req(), firstParty, "mcp")!;
  expect(r.status).toBe(426);
  const text = await r.text();
  expect(text.length).toBeLessThan(512);
  expect(text.indexOf("\"message\"")).toBeLessThan(text.indexOf("\"data\""));
  expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: outdatedMessage(null, FLOOR), data: { code: "client_outdated", min_release: FLOOR, server_release: "4.2.0" } } });
});

test("refusals are audited in streaks per credential and release: one client.refused, then client.refusal_ended after ten idle minutes", () => {
  const { g, audit, clock } = gate();
  for (let i = 0; i < 3; i++) g.check(req("4.0.1"), cli, "api");
  g.check(req(), cli, "api");
  expect(audit("client.refused")).toEqual([
    { actor: "a@example.com", target: "client:session:7:4.0.1", detail: { release: "4.0.1", min_release: FLOOR, client_id: null, route: "/api/whoami" } },
    { actor: "a@example.com", target: "client:session:7:none", detail: { release: null, min_release: FLOOR, client_id: null, route: "/api/whoami" } },
  ]);
  clock.t += 599_000; g.sweep();
  expect(audit("client.refusal_ended")).toEqual([]);
  clock.t += 2_000; g.sweep();
  expect(audit("client.refusal_ended")).toEqual([
    { actor: null, target: "client:session:7:4.0.1", detail: { release: "4.0.1", refused: 3 } },
    { actor: null, target: "client:session:7:none", detail: { release: null, refused: 1 } },
  ]);
  // A later refusal starts a new streak.
  g.check(req("4.0.1"), cli, "api");
  expect(audit("client.refused")).toHaveLength(3);
});

test("past the streak cap a refusal is still answered but writes no streak row, and client.refusal_full records the drop", () => {
  const { g, audit } = gate(FLOOR, 2);
  for (const r of ["4.0.1", "4.0.2", "4.0.3"]) expect(g.check(req(r), cli, "api")?.status).toBe(426);
  expect(audit("client.refused").map(r => r.detail.release)).toEqual(["4.0.1", "4.0.2"]);
  expect(audit("client.refusal_full").map(r => r.detail)).toEqual([{ tracked: 2, uncharged: 1 }]);
});
