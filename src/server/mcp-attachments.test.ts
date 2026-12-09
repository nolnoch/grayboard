import { DEFAULT_HELLO_LIMIT, DEFAULT_AUTH_FAIL_LIMIT } from "./rate_limit.ts";
import { DEFAULT_TRUSTED_PROXIES } from "./client_addr.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db.ts";
import { createOAuthServer } from "./oauth.ts";
import { createMcpAttachments } from "./mcp-attachments.ts";
import { S3StoreError } from "./s3_blobs.ts";
import { queueFor } from "./store/queue.ts";
import { UploadGate } from "./uploads.ts";
import { createApplication } from "./application.ts";
import { createHostedSessions } from "./hosted.ts";
import { OPENCODE_CLIENT } from "./oauth-config.ts";
import { sessionEndPort } from "./session_end.ts";

// Run once, after the next hosted token check's await (the binding guard's `fence`, once armed past the route's own).
let onCheck: (() => void) | undefined;
let application: ReturnType<typeof createApplication>;
let hosted: ReturnType<typeof createHostedSessions>;
import { issueOAuth, type IssuedOAuth } from "../../tests/helpers/oauth.ts";
import { getAttachment, bindAttachments } from "../core/attachments.ts";
import { stubAuthRead } from "../../tests/support/auth_stub.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";
import { child, mint, type Minted } from "../../tests/support/hosted_mint.ts";

let store: ReturnType<typeof openDatabase>;
let oauth: ReturnType<typeof createOAuthServer>;
let router: ReturnType<typeof createMcpAttachments>;
let gate: UploadGate;
let issued: IssuedOAuth;
let dir: string;
let now: number;
// The fixture root bound to `be`; its handle is every request's X-Grayboard-Session (#1690 §2).
let root: Minted;
const origin = "https://grayboard.example.com";
const resource = `${origin}/hosted/mcp`;
const bytes = new TextEncoder().encode("attachment bytes\n");
// A body whose first read signals `entered` and waits for `resume`: highWaterMark 0 keeps the stream from
// pulling before the handler reads it, so `entered` marks the handler at its body read, not the request's construction.
function heldBody(entered: { resolve(): void }, resume: { promise: Promise<void> }) {
  return new ReadableStream({ async pull(controller) { entered.resolve(); await resume.promise; controller.enqueue(bytes); controller.close(); } }, { highWaterMark: 0 });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
beforeEach(async () => {
  now = Date.now();
  dir = mkdtempSync(join(tmpdir(), "gb-oauth-attachments-"));
  store = openDatabase(join(dir, "bus.db"), { blobDir: dir, sessionEnd: sessionEndPort("team") });
  oauth = createOAuthServer(store.repo, { store: { kind: "sqlite" as const, path: scratchDbPath() }, blobDir: dir, httpPort: 0, googleClientId: "dev", googleClientSecret: "", orgDomain: "example.com", publicUrl: `${origin}:443/hosted`, messageRetentionDays: 90, auditRetentionDays: 90, devAuth: true, admins: [], helloLimit: DEFAULT_HELLO_LIMIT, authFailLimit: DEFAULT_AUTH_FAIL_LIMIT, trustedProxies: DEFAULT_TRUSTED_PROXIES }, { now: () => now });
  issued = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, OPENCODE_CLIENT);
  await seed(store.repo, tx => store.repo.aliases.create(tx, { scope_kind: "person", scope_ref: issued.authed.user_email, name: "be" }, issued.authed.user_email));
  gate = new UploadGate(1024, 1024);
  application = createApplication(store.repo);
  hosted = createHostedSessions(application, { now: () => now, isAuthorized: async (p, r) => { const valid = await oauth.isAuthorized(p, r); const hook = onCheck; onCheck = undefined; hook?.(); return valid; } }); await hosted.ready;
  const principal = await oauth.authenticate(new Request(resource, { headers: { Authorization: `Bearer ${issued.token}` } }), ["grayboard:tools"]);
  if (principal instanceof Response) throw new Error("fixture auth failed");
  root = await mint(hosted, principal, "be", { create: false });
  router = createMcpAttachments(store.repo, oauth, gate, { trustedOrigin: origin, sessions: hosted });
});
afterEach(async () => {
  await router.close();
  await hosted.close(); await application.stopExpiry(); oauth.close();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});
function request(method = "POST", path = "/hosted/mcp/attachments?identity=be&filename=report.txt", body: BodyInit | null = bytes, token = issued.token, extra: RequestInit = {}) {
  return new Request(`${origin}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "X-Grayboard-Session": root.session, ...(method === "POST" ? { "Content-Length": String(bytes.length) } : {}) }, ...(method === "POST" ? { body } : {}), ...extra });
}
async function send(req = request()) { return (await router.fetch(req))!; }
async function uploaded() {
  const response = await send();
  expect(response.status).toBe(201);
  return (await response.json() as { id: number }).id;
}
const count = () => (store.db.query("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n;

// #807 P3 A7d2c: the OAuth server's synchronous checks are gone; every check awaits its token read.
test("the OAuth server has no synchronous authorization forms", () => {
  for (const key of ["authenticateNow", "isAuthorizedNow"]) expect(key in oauth).toBe(false);
});

test("precise routing, canonical challenge, strict query and existing identity only", async () => {
  for (const path of ["/api/attachments", "/hosted/mcp/attachments/1/extra", "/hosted/mcp/attachments-other"]) expect(router.fetch(request("GET", path))).toBeUndefined();
  expect(router.fetch(request("PUT"))).toBeUndefined();
  for (const path of ["/mcp/attachments?identity=be&filename=report.txt", "/hosted/mcp/attachments?identity=be&filename=report.txt"]) {
    const response = await send(request("POST", path, bytes, "wrong"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('resource_metadata="https://grayboard.example.com/.well-known/oauth-protected-resource/hosted/mcp"');
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  }
  for (const query of ["", "identity=be", "identity=be&filename=report.txt&identity=be", "identity=human&filename=report.txt", "identity=alice%40example.com%2Fbe&filename=report.txt", "identity=be&filename=../secret", "identity=be&filename=x&access_token=bad", "identity=be&filename=x&unknown=1", "identity=be&filename=%FF", "identity=be&filename=%xx", "identity=be&filename=x%00", "identity=be&filename=x&filename=x"]) {
    expect((await send(request("POST", `/mcp/attachments?${query}`))).status).toBe(query.includes("access_token") ? 401 : query.startsWith("identity=human&") || query.startsWith("identity=alice%40") ? 403 : 400);
  }
  expect((await send(request("POST", "/mcp/attachments?identity=missing&filename=x.txt"))).status).toBe(403);
  expect(await store.repo.aliases.find(store.repo.read, `${issued.authed.user_email}/missing`)).toBeUndefined();
  for (const id of ["0", "-1", "1e2", "01", "9007199254740992", "%31"]) expect((await send(request("GET", `/mcp/attachments/${id}?identity=be`))).status).toBe(400);
  expect(count()).toBe(0);
});

async function principal() {
  const p = await oauth.authenticate(new Request(resource, { headers: { Authorization: `Bearer ${issued.token}` } }));
  if (p instanceof Response) throw new Error("fixture unauthorized");
  return p;
}

async function external(operation: "bind" | "end", session: string) {
  const p = await principal();
  const result = Bun.spawnSync([process.execPath, "tests/support/hosted-operation.ts", join(dir, "bus.db"), dir, JSON.stringify({ now, operation, principal: p, session, name: "fe" })], { stdin: Buffer.from(""), env: { ...process.env, BUS_TEST_PAUSE: "", BUS_TEST_PAUSE_FILE: "" } });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!).ok).toBe(true);
}

test("all private attachment methods require a valid session handle, not a name override", async () => {
  const id = await uploaded();
  // The same user's read-only grant names no session; its writable other client is another authContext, whose calls
  // never resolve this root's handle.
  const readOnly = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now);
  const otherClient = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:tools"], now, "grayboard-pi");
  for (const method of ["POST", "GET", "DELETE"]) {
    const path = method === "POST" ? "/mcp/attachments?identity=be&filename=report.txt" : `/mcp/attachments/${id}?identity=be`;
    for (const [handle, code] of [[undefined, "unbound"], ["never-bound", "session_unknown"], [`gbs_${"A".repeat(43)}`, "session_unknown"], [root.session.replace("gbs_", "gbs%5F"), "session_unknown"]] as const) {
      const req = request(method, path);
      if (handle === undefined) req.headers.delete("X-Grayboard-Session"); else req.headers.set("X-Grayboard-Session", handle);
      const response = await send(req);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { code: string }).code).toBe(code);
    }
    for (const [token, code] of [[readOnly.token, "read_only"], [otherClient.token, "session_unknown"]] as const) {
      const other = await send(request(method, path, bytes, token));
      expect(other.status).toBe(403);
      expect(((await other.json()) as { code: string }).code).toBe(code);
    }
  }
  expect(count()).toBe(1);
});

// #1690 §14 test 15: an ended handle on a byte route gets §2's session_ended, naming the session and why, as a
// tool call does; nothing is stored or served.
test("an ended session's handle is refused session_ended on every attachment method", async () => {
  const id = await uploaded();
  await external("end", root.session);
  for (const method of ["POST", "GET", "DELETE"]) {
    const path = method === "POST" ? "/mcp/attachments?filename=report.txt" : `/mcp/attachments/${id}`;
    const response = await send(request(method, path));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "session_ended", session: { id: root.id, reason: "closed", ended_at: expect.any(Number) }, message: `session ${root.id} ended (closed); call bind with a name; it returns your session handle` });
  }
  expect(count()).toBe(1);
});

test("registered child attachments resolve the root; query name is only an assertion", async () => {
  const sub = await child(hosted, await principal(), root, "attachment-child");
  const upload = request("POST", "/mcp/attachments?filename=child.txt"); upload.headers.set("X-Grayboard-Session", sub.session);
  const response = await send(upload); expect(response.status).toBe(201);
  const id = (await response.json() as { id: number }).id;
  expect(getAttachment(store.db, id)?.uploader).toBe("alice@example.com/be");
  const download = request("GET", `/mcp/attachments/${id}`); download.headers.set("X-Grayboard-Session", sub.session);
  expect((await send(download)).status).toBe(200);
  const mismatch = request("POST", "/mcp/attachments?identity=fe&filename=child.txt"); mismatch.headers.set("X-Grayboard-Session", sub.session);
  expect((await send(mismatch)).status).toBe(403);
});

// #807 P1c-14b: a download's read check reads the carrying message on the pool, and its guarded recheck on the download's body Tx.
test("#807 P1c-14b: a download's message read runs on the pool, its recheck on the body's Tx", async () => {
  const id = await uploaded();
  await seed(store.repo, tx => store.repo.aliases.create(tx, { scope_kind: "person", scope_ref: issued.authed.user_email, name: "fe" }, issued.authed.user_email));
  await hosted.run(await principal(), root, "dm_send", (session, tx) => application.send(tx, session, "fe", "the file", { attachment_ids: [id] }));
  const checks: { inTxn: boolean; handle: "pool" | "tx" }[] = [];
  const original = store.repo.messages.getById.bind(store.repo.messages);
  const spy = spyOn(store.repo.messages, "getById").mockImplementation((r, messageId) => {
    if (new Error().stack?.includes("readRequest")) checks.push({ inTxn: store.db.inTransaction, handle: r === store.repo.read ? "pool" : "tx" });
    return original(r, messageId);
  });
  try {
    expect((await send(request("GET", `/mcp/attachments/${id}?identity=be`))).status).toBe(200);
  } finally { spy.mockRestore(); }
  expect(checks).toEqual([{ inTxn: false, handle: "pool" }, { inTxn: true, handle: "tx" }]);
});

// A registration's `via` names the ancestry for routing only: it never registers the intermediate. (The OpenCode
// host suites can't show this since #535: there every subagent of an enrolled root registers on its own.)
test("via ancestry is not registration authority", async () => {
  const grandchild = await child(hosted, await principal(), root, "attachment-grandchild", ["attachment-mid"]);
  expect(store.db.query("SELECT 1 FROM hosted_sessions WHERE source_session_id = ?").get("attachment-mid")).toBeNull();
  const own = request("POST", "/mcp/attachments?filename=grandchild.txt"); own.headers.set("X-Grayboard-Session", grandchild.session);
  expect((await send(own)).status).toBe(201);
});

for (const boundary of ["body", "store", "download"] as const) for (const operation of ["bind", "end"] as const) test(`external ${operation} during attachment ${boundary} fences root and child snapshots`, async () => {
  const sub = await child(hosted, await principal(), root, "attachment-child");
  const entered = deferred(), resume = deferred();
  let id: number | undefined, req: Request;
  if (boundary === "download") {
    id = await uploaded();
    const get = store.repo.blobs.get.bind(store.repo.blobs);
    store.repo.blobs.get = async hash => { const data = await get(hash); entered.resolve(); await resume.promise; return data; };
    req = request("GET", `/mcp/attachments/${id}`);
  } else if (boundary === "body") {
    req = request("POST", undefined, heldBody(entered, resume));
  } else {
    const put = store.repo.blobs.put.bind(store.repo.blobs);
    store.repo.blobs.put = async (hash, data) => { entered.resolve(); await resume.promise; return put(hash, data); };
    req = request();
  }
  req.headers.set("X-Grayboard-Session", sub.session);
  const pending = send(req);
  await entered.promise;
  await external(operation, operation === "bind" ? root.session : sub.session);
  resume.resolve();
  const response = await pending;
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("attachment bytes");
  expect(count()).toBe(boundary === "download" ? 1 : 0);
  const free = await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal); free();
});

test("Origin precedes authentication; scope and audience never fall back", async () => {
  for (const value of ["null", "", "https://foreign.example.com", `${origin}/`, `${origin},${origin}`, "bad"]) {
    const req = request("POST", undefined, bytes, "wrong");
    req.headers.set("Origin", value);
    expect((await send(req)).status).toBe(403);
  }
  const delivery = await issueOAuth(store.repo, resource, "alice@example.com", ["grayboard:delivery"], now);
  const wrongResource = await issueOAuth(store.repo, `${origin}/other/mcp`, "alice@example.com", ["grayboard:tools"], now);
  for (const method of ["POST", "GET", "DELETE"]) {
    const path = method === "POST" ? "/mcp/attachments?identity=be&filename=report.txt" : "/mcp/attachments/1?identity=be";
    expect((await send(request(method, path, bytes, delivery.token))).status).toBe(403);
    expect((await send(request(method, path, bytes, wrongResource.token))).status).toBe(401);
  }
  const req = request(); req.headers.set("Origin", `${origin}:443`);
  expect((await send(req)).status).toBe(201);
});

test("stored-byte quota is shared with retained uploads and release frees it", async () => {
  store.repo.attachmentUserQuota = bytes.length;
  const id = await uploaded();
  const duplicate = await uploaded();
  const distinct = bytes.slice(); distinct[0] = "A".charCodeAt(0);
  const another = () => send(request("POST", undefined, distinct));
  expect((await another()).status).toBe(413);
  expect(count()).toBe(2);
  expect((await send(request("DELETE", `/mcp/attachments/${id}?identity=be`))).status).toBe(200);
  expect((await another()).status).toBe(413);
  expect((await send(request("DELETE", `/mcp/attachments/${duplicate}?identity=be`))).status).toBe(200);
  expect((await another()).status).toBe(201);
});

test("body length, MIME sniff and failure responses never leave rows", async () => {
  const noLength = request(); noLength.headers.delete("Content-Length");
  expect((await send(noLength)).status).toBe(411);
  const short = request(); short.headers.set("Content-Length", String(bytes.length + 1));
  expect((await send(short)).status).toBe(400);
  const long = request(); long.headers.set("Content-Length", "1");
  expect((await send(long)).status).toBe(400);
  const large = request(); large.headers.set("Content-Length", "999999999999");
  expect((await send(large)).status).toBe(413);
  const binary = new Uint8Array(bytes.length); binary[0] = 0x7f;
  expect((await send(request("POST", undefined, binary))).status).toBe(400);
  expect(count()).toBe(0);
});

for (const boundary of ["quota", "body", "store"] as const) for (const invalidation of ["revoke", "expire", "disable", "identity"] as const) test(`${boundary}: ${invalidation} fails closed and frees the upload`, async () => {
  const entered = deferred(), resume = deferred();
  const originalPut = store.repo.blobs.put.bind(store.repo.blobs);
  let release = () => {};
  let req = request();
  if (boundary === "quota") {
    release = await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal);
    // The request's own reserve marks it waiting on the quota the test holds.
    const reserve = gate.reserve.bind(gate);
    gate.reserve = (...args) => { entered.resolve(); return reserve(...args); };
  } else if (boundary === "body") {
    req = request("POST", undefined, heldBody(entered, resume));
  } else {
    store.repo.blobs.put = async (hash, data) => { entered.resolve(); await resume.promise; return originalPut(hash, data); };
  }
  const operation = send(req);
  await entered.promise;
  if (invalidation === "revoke") await seed(store.repo, tx => store.repo.oauth.revokeToken(tx, issued.tokens.accessHash, issued.binding.clientId, now));
  if (invalidation === "expire") now += 60 * 60 * 1000;
  if (invalidation === "disable") await seed(store.repo, tx => store.repo.users.setDisabled(tx, issued.authed.user_id, true));
  if (invalidation === "identity") await seed(store.repo, tx => store.repo.aliases.remove(tx, `${issued.authed.user_email}/be`));
  resume.resolve(); release();
  const response = await operation;
  expect(response.status).toBe(invalidation === "identity" ? 404 : 401);
  expect(count()).toBe(0);
  const free = await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal); free();
});

test("a concurrently bound upload survives fail-closed cleanup", async () => {
  const entered = deferred(), resume = deferred();
  const original = store.repo.blobs.put.bind(store.repo.blobs);
  store.repo.blobs.put = async (hash, data) => { entered.resolve(); await resume.promise; await original(hash, data); };
  const operation = send();
  await entered.promise;
  const row = store.db.query("SELECT id FROM attachments").get() as { id: number };
  const message = await seed(store.repo, async tx => {
    const inserted = await store.repo.messages.insert(tx, "alice@example.com/be", "user", "alice@example.com/be", "sent", null);
    bindAttachments(store.db, [row.id], { addresses: ["alice@example.com/be"], principal: "alice@example.com" }, { message_id: inserted.id }, store.repo.attachmentLimits);
    return inserted;
  });
  await seed(store.repo, tx => store.repo.oauth.revokeToken(tx, issued.tokens.accessHash, issued.binding.clientId, now));
  resume.resolve();
  expect((await operation).status).toBe(401);
  expect(getAttachment(store.db, row.id)?.message_id).toBe(message.id);
});

for (const change of ["revoke", "expire", "disable", "identity", "retention", "fault"] as const) test(`download rechecks after blob read: ${change}`, async () => {
  const id = await uploaded();
  const entered = deferred(), resume = deferred();
  const original = store.repo.blobs.get.bind(store.repo.blobs);
  store.repo.blobs.get = async hash => { const data = await original(hash); entered.resolve(); await resume.promise; if (change === "fault") throw new Error("secret SQL /blob/path"); return data; };
  const operation = send(request("GET", `/mcp/attachments/${id}?identity=be`));
  await entered.promise;
  if (change === "revoke") await seed(store.repo, tx => store.repo.oauth.revokeToken(tx, issued.tokens.accessHash, issued.binding.clientId, now));
  if (change === "expire") now += 60 * 60 * 1000;
  if (change === "disable") await seed(store.repo, tx => store.repo.users.setDisabled(tx, issued.authed.user_id, true));
  if (change === "identity") await seed(store.repo, tx => store.repo.aliases.remove(tx, `${issued.authed.user_email}/be`));
  if (change === "retention") await seed(store.repo, () => store.db.query("DELETE FROM attachments WHERE id = ?").run(id));
  resume.resolve();
  const response = await operation;
  expect(response.status).toBe(change === "fault" ? 500 : ["revoke", "expire", "disable"].includes(change) ? 401 : 404);
  const text = await response.text();
  expect(text).not.toContain("attachment bytes");
  expect(text).not.toContain("secret SQL");
  expect(text).not.toContain("/blob/path");
});

test("release rechecks authorization after the async sweep without resurrecting a deleted upload", async () => {
  const id = await uploaded();
  const entered = deferred(), resume = deferred();
  const original = store.repo.blobs.delete.bind(store.repo.blobs);
  store.repo.blobs.delete = async hash => { entered.resolve(); await resume.promise; await original(hash); };
  const releasing = send(request("DELETE", `/mcp/attachments/${id}?identity=be`));
  await entered.promise;
  await seed(store.repo, tx => store.repo.oauth.revokeToken(tx, issued.tokens.accessHash, issued.binding.clientId, now));
  resume.resolve();
  expect((await releasing).status).toBe(401);
  expect(getAttachment(store.db, id)).toBeUndefined();
});

test("revocation does not disguise a simultaneous failed blob put as authentication", async () => {
  const entered = deferred(), resume = deferred();
  store.repo.blobs.put = async () => { entered.resolve(); await resume.promise; throw new Error("secret disk failure"); };
  const storing = send(); await entered.promise;
  await seed(store.repo, tx => store.repo.oauth.revokeToken(tx, issued.tokens.accessHash, issued.binding.clientId, now));
  resume.resolve();
  const response = await storing;
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("secret disk failure");
  expect(count()).toBe(0);
});

test("pending attachment requests have a hard capacity and stop cancels their quota waits", async () => {
  const release = await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal);
  const pending = Array.from({ length: 128 }, () => send());
  expect((await send()).status).toBe(503);
  await router.close(); release();
  expect((await Promise.all(pending)).every(response => response.status === 503)).toBe(true);
});

test("unexpected storage and authorization faults remain redacted 500", async () => {
  store.repo.blobs.put = async () => { throw new Error("secret disk path"); };
  const response = await send();
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("secret disk path");
  expect(count()).toBe(0);
  stubAuthRead(store.repo, "findActiveAccess", () => () => { throw new Error("private SQL"); });
  expect((await send()).status).toBe(500);
});

// #1608: the client's 500 stays bare; stderr gets one hosted diagnostic line (#386: class and code only, never the
// message). Refusals log nothing. Other lines (a timer's) pass through to stderr and aren't counted.
test("a storage fault's 500 logs exactly one diagnostic line without its message; a refusal logs none", async () => {
  const lines: string[] = [];
  const original = console.error.bind(console);
  const log = spyOn(console, "error").mockImplementation((message: unknown, ...rest: unknown[]) => {
    if (String(message).includes('"operation":"attachments.')) lines.push(String(message)); else original(message, ...rest);
  });
  const put = store.repo.blobs.put;
  try {
    store.repo.blobs.put = async () => { throw new S3StoreError("S3 put on s3://bucket/p/: InternalError: secret", "InternalError"); };
    const response = await send();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("InternalError");
    expect(lines).toEqual(['[grayboard] {"operation":"attachments.upload","category":"failure","level":"error","class":"S3StoreError","code":"InternalError"}']);
    lines.length = 0;
    store.repo.blobs.put = put;
    const id = await uploaded();
    store.repo.blobs.get = async () => { throw new Error("secret /blob/path"); };
    expect((await send(request("GET", `/hosted/mcp/attachments/${id}?identity=be`))).status).toBe(500);
    expect(lines).toEqual(['[grayboard] {"operation":"attachments.download","category":"failure","level":"error","class":"Error"}']);
    lines.length = 0;
    expect((await send(request("POST", undefined, bytes, "not-a-token"))).status).toBe(401);
    expect((await send(request("GET", "/hosted/mcp/attachments/999?identity=be"))).status).toBe(404);
    expect(lines).toEqual([]);
  } finally { log.mockRestore(); }
});

test("shutdown cancels quota and body waiters and settles before caller closes DB", async () => {
  const release = await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal);
  const pending = send();
  await router.close();
  expect((await pending).status).toBe(503);
  release();
  expect(count()).toBe(0);
  expect((await send()).status).toBe(503);
});

for (const phase of ["quota", "body"] as const) for (const action of ["abort", "close"] as const) test(`${phase}: ${action} awaits the one original source cancellation`, async () => {
  const pulled = deferred(), cancelStarted = deferred(), finishCancel = deferred();
  let pulls = 0, cancels = 0, cancelled = false, responded = false, closed = false;
  const source = new ReadableStream<Uint8Array>({
    pull() { pulls++; pulled.resolve(); },
    async cancel() { cancels++; cancelStarted.resolve(); await finishCancel.promise; cancelled = true; },
  }, { highWaterMark: 0 });
  const controller = new AbortController();
  const req = request("POST", undefined, source, issued.token, { signal: controller.signal });
  const hold = phase === "quota" ? await gate.reserve(issued.authed.user_email, 1024, new AbortController().signal) : () => {};
  const pending = send(req).then(response => { responded = true; return response; });
  let stopping = Promise.resolve();
  let capacity: Promise<() => void> | undefined;
  try {
    if (phase === "body") await pulled.promise;
    else await Bun.sleep(0);
    if (action === "close") stopping = router.close().then(() => { closed = true; });
    else controller.abort();
    await Promise.race([cancelStarted.promise, Bun.sleep(1000).then(() => { throw new Error("source cancellation never started"); })]);
    capacity = gate.reserve(issued.authed.user_email, 1024, new AbortController().signal);
    let reused = false;
    void capacity.then(() => { reused = true; });
    await Bun.sleep(0);
    expect(cancels).toBe(1);
    expect(cancelled).toBe(false);
    expect(responded).toBe(false);
    expect(closed).toBe(false);
    expect(reused).toBe(false);
    if (phase === "quota") expect(pulls).toBe(0);
    finishCancel.resolve(); hold();
    expect((await pending).status).toBe(action === "close" ? 503 : 499);
    await stopping;
    expect(cancelled).toBe(true);
    expect(source.locked).toBe(false);
    const finalPulls = pulls;
    await Bun.sleep(0);
    expect(pulls).toBe(finalPulls);
    expect(cancels).toBe(1);
    expect(count()).toBe(0);
  } finally {
    finishCancel.resolve(); hold();
    await pending; await stopping;
    if (capacity) (await capacity)();
  }
});

test("source cancellation failure is an internal error, not a cancellation refusal", async () => {
  const pulled = deferred(), cancelStarted = deferred(), finishCancel = deferred();
  const source = new ReadableStream<Uint8Array>({
    pull() { pulled.resolve(); },
    async cancel() { cancelStarted.resolve(); await finishCancel.promise; throw new Error("private source cleanup failure"); },
  }, { highWaterMark: 0 });
  const controller = new AbortController();
  const pending = send(request("POST", undefined, source, issued.token, { signal: controller.signal }));
  try {
    await pulled.promise; controller.abort(); await cancelStarted.promise;
    finishCancel.resolve();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private source cleanup");
    expect(source.locked).toBe(false);
    expect(count()).toBe(0);
  } finally { finishCancel.resolve(); await pending; }
});

test("abort while reading and stop during blob put release resources", async () => {
  const controller = new AbortController();
  const req = request("POST", undefined, new ReadableStream({ start() {} }), issued.token, { signal: controller.signal });
  const pending = send(req);
  await Promise.resolve(); controller.abort();
  expect((await pending).status).toBe(499);
  const entered = deferred(), resume = deferred();
  const original = store.repo.blobs.put.bind(store.repo.blobs);
  store.repo.blobs.put = async (hash, data) => { entered.resolve(); await resume.promise; await original(hash, data); };
  const upload = send(); await entered.promise;
  let stopped = false;
  const stopping = router.close().then(() => { stopped = true; });
  await Promise.resolve(); expect(stopped).toBe(false);
  resume.resolve(); await stopping;
  expect((await upload).status).toBe(503);
  expect(count()).toBe(0);
});

// #1053: the byte routes' guard runs inside the store, audit, download and release transactions too. Every read it
// makes there goes through that body's own handle, never the pool: on Postgres a pool read would take a second
// connection while the body holds one (D2) and miss the body's own rows.
test("#1053: the guard's reads inside a transaction body use that body's handle, not the pool", async () => {
  const queue = queueFor(store.db);
  const inBody: { what: string; pool: boolean }[] = [];
  const record = (what: string, fn: (...args: never[]) => unknown) => function (this: unknown, ...args: unknown[]) {
    if (queue.mine) inBody.push({ what, pool: args[0] === store.repo.read });
    return (fn as (...a: unknown[]) => unknown).apply(this, args);
  };
  const find = store.repo.aliases.find, get = store.repo.hosted.get, lock = store.repo.hosted.lock;
  store.repo.aliases.find = record("aliases.find", find) as typeof find;
  store.repo.hosted.get = record("hosted.get", get) as typeof get;
  store.repo.hosted.lock = record("hosted.lock", lock) as typeof lock;
  const restoreAccess = stubAuthRead(store.repo, "findActiveAccess", active => record("findActiveAccess", active) as typeof active);
  try {
    const id = await uploaded();
    expect((await send(request("GET", `/hosted/mcp/attachments/${id}?identity=be`))).status).toBe(200);
    expect((await send(request("DELETE", `/hosted/mcp/attachments/${id}?identity=be`))).status).toBe(200);
  } finally {
    store.repo.aliases.find = find; store.repo.hosted.get = get; store.repo.hosted.lock = lock; restoreAccess();
  }
  // Each of the three reads ran in a body (store, audit, download recheck, release), and none of them on the pool.
  // In a body the guard reads its row with `lock` (#807 P3 C8a).
  for (const what of ["aliases.find", "hosted.lock", "findActiveAccess"]) expect(inBody.some(c => c.what === what)).toBe(true);
  expect(inBody.filter(c => c.pool)).toEqual([]);
});

// #807 P3 A7d2a: `start`'s request holds at the guard's `attachments:guard:checked` point (its token read done) on its
// `hit`th guard call, then `during` runs, then the pause releases. Resolves with the response. `point` picks another
// pause in the guard (A7f3: `attachments:guard:alias-read`, after its alias read).
async function heldGuard(hit: number, start: () => Promise<Response>, during: () => Promise<void> | void, point = "attachments:guard:checked") {
  const pause = mkdtempSync(join(tmpdir(), "gb-guard-pause-")), file = join(pause, "release");
  let seen = 0;
  const reached = Promise.withResolvers<void>();
  // The spy runs inside the pause's own log line, before it first looks for the file: every hit but the `hit`th
  // finds the file and passes at once, and the `hit`th finds none and holds until `during` is done.
  const original = console.error.bind(console);
  // Every other line still reaches stderr, so a failure's own error stays visible.
  const log = spyOn(console, "error").mockImplementation((message: unknown, ...rest: unknown[]) => {
    if (message !== `[grayboard] test pause hit: ${point}`) return original(message, ...rest);
    if (++seen === hit) { rmSync(file, { force: true }); reached.resolve(); } else writeFileSync(file, "");
  });
  process.env.BUS_TEST_PAUSE = point; process.env.BUS_TEST_PAUSE_FILE = file;
  const deadline = setTimeout(() => reached.reject(new Error(`guard pause hit ${seen} of ${hit} times in 5 s`)), 5_000);
  try {
    const response = start();
    response.catch(() => {});
    await reached.promise;
    await during();
    writeFileSync(file, "release");
    const value = await response;
    expect(seen).toBeGreaterThanOrEqual(hit);
    return value;
  } finally {
    clearTimeout(deadline);
    writeFileSync(file, "release");
    delete process.env.BUS_TEST_PAUSE; delete process.env.BUS_TEST_PAUSE_FILE;
    log.mockRestore(); rmSync(pause, { recursive: true, force: true });
  }
}
// Whether an `attachments` row was ever inserted (AUTOINCREMENT keeps the sequence after the row is deleted).
const everStored = () => store.db.query("SELECT 1 FROM sqlite_sequence WHERE name = 'attachments'").get() !== null;

// A token the pool still reads as live but every transaction body reads as revoked: what a body sees when a revoke
// commits after the route's last pool check (the guard's own binding fence would refuse one seen at the pool).
const revokedInBodies = () => stubAuthRead(store.repo, "findActiveAccess", active => ((r, ...rest) => r === store.repo.read ? active(r, ...rest) : undefined) as typeof active);

test("#807 P3 A7d2a: the store body awaits the guard on its Tx and refuses before core inserts", async () => {
  const restore = revokedInBodies();
  try { expect((await send()).status).toBe(401); } finally { restore(); }
  // Refused before core's insert, not inserted and then released by the audit body's check.
  expect(everStored()).toBe(false);
  expect(store.db.query("SELECT COUNT(*) AS n FROM attachment_blobs").get()).toEqual({ n: 0 });
});

test("#807 P3 A7d2a: the download's recheck body awaits the guard on its Tx", async () => {
  const id = await uploaded();
  const restore = revokedInBodies();
  try { expect((await send(request("GET", `/hosted/mcp/attachments/${id}?identity=be`))).status).toBe(401); } finally { restore(); }
  expect(store.db.query("SELECT COUNT(*) AS n FROM access_log WHERE action = 'attachment.downloaded'").get()).toEqual({ n: 0 });
});

test("#807 P3 A7d2a: the release body awaits the guard on its Tx", async () => {
  const id = await uploaded();
  const restore = revokedInBodies();
  try { expect((await send(request("DELETE", `/hosted/mcp/attachments/${id}?identity=be`))).status).toBe(401); } finally { restore(); }
  expect(count()).toBe(1);
});

// The guard calls of one upload, in order: the router's (1), the route's before its quota wait (2), before its body
// read (3) and after it (4), the store body's (5), the audit body's (6), the route's after the store (7) and the
// router's after the route (8).
for (const [stop, status] of [["abort", 499], ["close", 503]] as const) {
  test(`#807 P3 A7d2a: a request ${stop === "abort" ? "aborted" : "closed"} while the store body's guard reads is refused there`, async () => {
    const aborts = new AbortController();
    let closing: Promise<void> | undefined;
    const response = await heldGuard(5, () => send(request("POST", undefined, bytes, issued.token, { signal: aborts.signal })), () => {
      if (stop === "abort") aborts.abort();
      else closing = router.close();
    });
    await closing;
    expect(response.status).toBe(status);
    expect(everStored()).toBe(false);
  });
}

// #807 P3 A7f3: the guard's alias read awaits, so a stop during it refuses there, before the store body inserts.
for (const [stop, status] of [["abort", 499], ["close", 503]] as const) {
  test(`#807 P3 A7f3: a request ${stop === "abort" ? "aborted" : "closed"} while the store body's guard reads its alias is refused there`, async () => {
    const aborts = new AbortController();
    let closing: Promise<void> | undefined;
    const response = await heldGuard(5, () => send(request("POST", undefined, bytes, issued.token, { signal: aborts.signal })), () => {
      if (stop === "abort") aborts.abort();
      else closing = router.close();
    }, "attachments:guard:alias-read");
    await closing;
    expect(response.status).toBe(status);
    expect(everStored()).toBe(false);
  });
}

// #1150 audit F3: the binding guard's token check awaits too, so the router's guard checks the close or abort again
// after it. Armed at the router's last guard call (8, after the route has its response), the next token check is that
// guard's `fence`; a stop during it refuses rather than returning the upload's response.
for (const [stop, status] of [["abort", 499], ["close", 503]] as const) {
  test(`a request ${stop === "abort" ? "aborted" : "closed"} while the binding guard's token check awaits is refused there`, async () => {
    const aborts = new AbortController();
    let closing: Promise<void> | undefined;
    const response = await heldGuard(8, () => send(request("POST", undefined, bytes, issued.token, { signal: aborts.signal })), () => {
      onCheck = () => { if (stop === "abort") aborts.abort(); else closing = router.close(); };
    });
    await closing;
    expect(onCheck).toBeUndefined();
    expect(response.status).toBe(status);
  });
}
