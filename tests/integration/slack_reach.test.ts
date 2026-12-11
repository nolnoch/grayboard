// The pickers' reach is a subset of what the bus accepts (#1736 §4, audit item 3): every address
// Application.reachable suggests to a Slack user's human, prepareSend accepts from that human, and every board
// Application.postable suggests, board_post accepts. The probes' SQL (aliases.reachable, boards.postable) restates the
// send and post rules (humanRule, principalSees, service.invoke) for an index; this file holds the two copies to each
// other over one org, and again after the org changes under them (a member leaves a team, a grant is revoked), so a
// rule that moves on one side fails here. Hidden scopes never appear in a probe. Each backend's own rows are
// reach.contract.ts's.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ApplicationSession } from "../../src/server/application.ts";
import { seed } from "../support/seed.ts";
import { TestServer } from "../support/server.ts";

const A = "alice@example.com", B = "bob@example.com", C = "carol@example.com", ROOT = "root@example.com";
const LIMIT = { burst: 10_000, perSec: 10_000 };

let srv: TestServer;
let root: string;
beforeEach(async () => {
  srv = await TestServer.open({ admins: [ROOT], hostedRequestLimit: LIMIT });
  root = await srv.login(ROOT);
  for (const e of [A, B, C]) await srv.login(e);
});
afterEach(() => srv.stop());

const ok = async (method: string, path: string, body?: unknown) => {
  const r = await srv.api(root, method, path, body);
  expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBeLessThan(300);
};
const grant = (principal: string, scope: string) => ok("POST", "/api/admin/roles/grant", { role: "service_invoke", principal, scope });

// The org: alice (the viewer) shares the team eng with bob, and only the archived team old with carol; ops is bob's
// alone. Services: build, invoked by alice directly; deploy, through eng; arch, only through old; secret, by nobody.
// Each person, team and service scope holds fe and human aliases; each scope a board (a team also has its own, named
// for it).
async function org() {
  for (const [t, members] of [["eng", [A, B]], ["old", [A, C]], ["ops", [B]]] as const) {
    await ok("POST", "/api/teams", { name: t });
    for (const m of members) await ok("POST", `/api/teams/${t}/add`, { member: m });
  }
  for (const s of ["build", "deploy", "arch", "secret"]) await ok("POST", "/api/admin/services", { name: s, owners: [ROOT] });
  await grant(A, "build");
  await grant("eng", "deploy");
  await grant("old", "arch");
  await ok("POST", "/api/teams/old/archive");
  const { repo } = srv.app;
  const scopes = [
    ...[A, B, C].map(ref => ({ scope_kind: "person" as const, scope_ref: ref })),
    ...["eng", "old", "ops"].map(ref => ({ scope_kind: "team" as const, scope_ref: ref })),
    ...["build", "deploy", "arch", "secret"].map(ref => ({ scope_kind: "service" as const, scope_ref: ref })),
  ];
  await seed(repo, async tx => {
    for (const s of scopes) for (const name of ["fe", "human"]) await repo.aliases.create(tx, { ...s, name }, "fixture");
    const boards: [string, string | null][] = [
      ["general", null], ["team-eng", "team:eng"], ["team-old", "team:old"], ["team-ops", "team:ops"],
      ["svc-build", "service:build"], ["svc-deploy", "service:deploy"], ["svc-arch", "service:arch"], ["svc-secret", "service:secret"],
    ];
    for (const [name, scope] of boards) await repo.boards.create(tx, { name, purpose: "p", scope, kind: "broadcast", createdBy: "fixture", now: Date.now() });
  });
}

async function human(email: string): Promise<ApplicationSession> {
  const user = (await srv.app.repo.users.findByEmail(srv.app.repo.read, email))!;
  return (await srv.app.application.attachHuman({ user_id: user.id, user_email: email, kind: "user", session_id: 0 }, { deliver() {}, closed() {} })).session;
}

// Prefixes over names, addresses (each scope's), people and the empty and one-character probes.
const PREFIXES = ["", "f", "h", "fe", "hu", "human", "a", "alice", `${A}/`, "b", "bob", `${B}/`, "c", "carol", `${C}/`,
  "e", "eng", "eng/", "o", "old/", "ops/", "build/", "deploy/", "arch/", "secret/", "s"];
const BOARD_PREFIXES = ["", "g", "t", "team-", "team-e", "team-o", "s", "svc-", "svc-b", "svc-d", "svc-a", "svc-s"];

async function suggested(email: string) {
  const { application } = srv.app;
  const addresses = new Set<string>(), boards = new Set<string>();
  for (const p of PREFIXES) for (const r of await application.reachable(email, p, 100)) addresses.add(r.address);
  for (const p of BOARD_PREFIXES) for (const b of await application.postable(email, p, 100)) boards.add(b.name);
  return { addresses: [...addresses].sort(), boards: [...boards].sort() };
}

// Every suggestion is accepted: a DM to each address, a post on each board, each refusal reported by name.
async function accepted(h: ApplicationSession, s: { addresses: string[]; boards: string[] }) {
  const { application, repo } = srv.app;
  const refused: string[] = [];
  for (const a of s.addresses) {
    try { await seed(repo, tx => application.send(tx, h, a, `probe ${a}`)); } catch (e) { refused.push(`dm ${a}: ${(e as Error).message}`); }
  }
  for (const b of s.boards) {
    try { await seed(repo, tx => application.call(tx, h, "board_post", { board: b, body: `probe ${b}` })); } catch (e) { refused.push(`post ${b}: ${(e as Error).message}`); }
  }
  expect(refused).toEqual([]);
}

test("every address and board the pickers suggest is one the bus accepts, before and after the org changes", async () => {
  await org();
  const h = await human(A);

  const before = await suggested(A);
  expect(before.addresses).toEqual([`${A}/fe`, `${A}/human`, `${B}/fe`, `${B}/human`, `${C}/fe`, "build/fe", "deploy/fe", "eng/fe"].sort());
  expect(before.boards).toEqual(["eng", "general", "svc-build", "svc-deploy", "team-eng"]);
  await accepted(h, before);

  // alice leaves eng: its scope, its board, deploy (invoked through eng) and bob's human (reached through eng) go.
  await ok("POST", "/api/teams/eng/remove", { member: A });
  const left = await suggested(A);
  expect(left.addresses).toEqual([`${A}/fe`, `${A}/human`, `${B}/fe`, `${C}/fe`, "build/fe"].sort());
  expect(left.boards).toEqual(["general", "svc-build"]);
  await accepted(h, left);

  // build's grant to alice is revoked: build goes too.
  await ok("POST", "/api/admin/roles/revoke", { role: "service_invoke", principal: A, scope: "build" });
  const revoked = await suggested(A);
  expect(revoked.addresses).toEqual([`${A}/fe`, `${A}/human`, `${B}/fe`, `${C}/fe`].sort());
  expect(revoked.boards).toEqual(["general"]);
  await accepted(h, revoked);
});
