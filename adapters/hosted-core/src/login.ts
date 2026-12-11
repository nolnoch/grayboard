// Sign-in for an adapter-owned grant (pi, omp, Claude Code): loopback OAuth
// with PKCE S256 against the server's built-in client (#429), one token store
// per (resource, client id), and refresh single-flighted across processes
// under a kernel-released lock. The server revokes the whole grant on any
// reuse of a spent refresh token, with no grace window (src/server/db.ts
// rotateRefresh), so a refresh whose outcome is unknown is never retried:
// its token is revoked and a new sign-in is required.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { RecordStatus } from "./diagnostics.js";
import { acquire, LockTimeout, tryAcquire, type Lock } from "./lock.js";
import { AccessExpired, Refusal, RefreshInProgress, ServerOutdated, type AccessReason } from "./model.js";
import type { Configuration, CredentialPort, Enrollment } from "./port.js";
import { FileRefused, readJson, readSmallJson, sha256, writeJsonAtomic } from "./storage.js";
import { ServerUnreachable } from "./wire.js";
import { canonicalEndpoint } from "../../../src/shared/endpoint.ts";
import { SIGN_IN_FLOW_MS as FLOW_MS, signInUrl } from "../../../src/shared/signin.ts";

export const SCOPES = "grayboard:tools grayboard:delivery";
const REFRESH_MARGIN_MS = 60_000;  // refresh once the access token has less left
const REFRESH_LOCK_MS = 15_000;    // waiters never take over; they give up
const WATCH_MS = 2_000;
const LINK_BYTES = 8_192;          // a link file's cap: an authorization URL is at most 2048

export type LoginConfig = {
  resource: string;   // the hosted MCP URL
  clientId: string;   // the harness's built-in client, e.g. "grayboard-pi"
  stateDir: string;
  harness: string;    // "pi" | "omp" | "Claude Code", in messages
  loginAction: string; // how this harness signs in, e.g. "run /grayboard login", in AccessExpired
  // Open or show the authorization URL. The flow takes the browser's answer
  // whether or not this has settled; a rejection before that answer ends it.
  // A session waiting on another's flow gets each distinct URL that flow
  // shows; a rejection ends its wait the same way. `answered` (own flows
  // only) aborts once the browser's answer is in, before the code exchange:
  // a prompt sent after that names a used callback (#506).
  present(url: string, answered?: AbortSignal): void | Promise<void>;
  notify(message: string): void;              // a sign-in already running in another session of this harness
  // Operation "login_link": the shared sign-in link file (#581), the user's
  // concern only; the others may need the model to relay a sign-in.
  diagnostic(record: Omit<RecordStatus, "time">): void;
  // Test seam: called after each poll of another session's sign-in link.
  polled?(): void;
};

// The browser round trip ended without a grant: denied, timed out, a
// mismatched issuer, a refused code exchange, or another session's sign-in
// that this one waited on ended without signing in.
export class LoginFailed extends Error {}

const Reason = z.enum(["invalid_grant", "refresh_outcome_unknown", "logged_out"]);
const Store = z.strictObject({
  version: z.literal(1),
  resource: z.string(),
  clientId: z.string(),
  epoch: z.string().min(1),     // minted per login and logout; part of configHash
  issuer: z.string().optional(),
  scope: z.string().optional(),
  access: z.string().optional(),
  accessExpiresAt: z.number().int().optional(),
  refresh: z.string().optional(),
  pending: z.number().int().optional(), // a refresh request is (or was, if its process died) in flight since this time
  loginRequired: z.strictObject({ reason: Reason }).optional(),
  revoke: z.array(z.string()).optional(), // refresh tokens still to revoke; the next login, refresh or logout sends them
});
export type GrantStore = z.infer<typeof Store>;
type Live = GrantStore & { issuer: string; scope: string; access: string; accessExpiresAt: number; refresh: string };
const live = (s: GrantStore | undefined): s is Live =>
  !!s && !s.loginRequired && s.issuer !== undefined && s.scope !== undefined && s.access !== undefined && s.accessExpiresAt !== undefined && s.refresh !== undefined;

const ResourceMetadata = z.object({ resource: z.string(), authorization_servers: z.array(z.string()).min(1) });
const ServerMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  grayboard_builtin_clients: z.array(z.string()).optional(),
});
type ServerMetadata = z.infer<typeof ServerMetadata>;
const Credential = z.string().regex(/^[\x21-\x7e]{1,4096}$/);
const TokenResponse = z.object({
  access_token: Credential,
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().int().positive(),
  scope: z.string(),
  refresh_token: Credential,
});
// Grayboard's own OAuth refusal body (oauth.ts `refusal`), as opposed to a
// gateway's or proxy's.
const OAuthRefusal = z.strictObject({ error: z.string() });

// Failed before the request was sent, so nothing was spent: refused,
// unresolvable or unroutable, or undici's connect timeout. Anything else, a
// TLS alert included, may come after the body went out.
const connectCodes = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT"]);
function codeOf(e: unknown): string | undefined {
  const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined;
}
function connectFailure(error: unknown): boolean {
  for (let e = error, depth = 0; e && depth < 8; e = e instanceof Error ? e.cause : undefined, depth++) {
    const code = codeOf(e);
    if (code && connectCodes.has(code)) return true;
  }
  return false;
}
// Why a request failed, for a diagnostic: a timeout, an errno or TLS code,
// else the error's class. Never a body, a URL or a token.
function failureCause(error: unknown, timeoutMs: number): string {
  for (let e = error, depth = 0; e && depth < 8; e = e instanceof Error ? e.cause : undefined, depth++) {
    if (e instanceof Error && e.name === "TimeoutError") return `timeout after ${timeoutMs / 1000}s`;
    const code = codeOf(e);
    if (code) return code;
  }
  if (error instanceof ServerUnreachable) return "server unreachable";
  return error instanceof Error ? printable(error.name) : "unknown failure";
}
// A response's status and media type, e.g. `HTTP 502 text/html`.
function httpCause(response: Response): string {
  return `HTTP ${response.status} ${printable(response.headers.get("content-type")?.split(";")[0]?.trim() || "no content type")}`;
}
function refusalOf(response: Response, text: string): string | undefined {
  if (!response.headers.get("content-type")?.includes("application/json")) return undefined;
  try { return OAuthRefusal.parse(JSON.parse(text)).error; } catch { return undefined; }
}
const printable = (text: string) => /^[\x20-\x7e]{1,128}$/.test(text) ? text : "unprintable";
const escapeHTML = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const form = (fields: Record<string, string>) => ({ method: "POST", redirect: "error" as const, headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(fields) });

// A metadata GET, never carrying a token or following a redirect: an
// outage (unreachable, timeout, 5xx) is ServerUnreachable, any other non-200 a plain Error.
async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  let response: Response;
  try { response = await fetch(url, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { throw new ServerUnreachable(error); }
  // A 429 is the server shedding load (its auth gate answers one to every request from a drained address): an outage, not an answer.
  if (response.status >= 500 || response.status === 429) { await response.body?.cancel(); throw new ServerUnreachable(new Error(`${url} answered HTTP ${response.status}`)); }
  if (response.status !== 200) { await response.body?.cancel(); throw new Error(`${url} answered HTTP ${response.status}`); }
  return response.json();
}
// RFC 9728 protected-resource metadata for `resource` (canonical), which must
// name it exactly. Shared by Login's discovery and static mode's issuer pin.
export async function resourceMetadata(resource: string, timeoutMs: number): Promise<z.infer<typeof ResourceMetadata>> {
  const r = new URL(resource);
  const prm = ResourceMetadata.parse(await getJson(`${r.origin}/.well-known/oauth-protected-resource${r.pathname === "/" ? "" : r.pathname}`, timeoutMs));
  if (prm.resource !== resource) throw new Error(`Protected resource metadata names ${prm.resource}, expected ${resource}`);
  return prm;
}

// What HostedClient, RootDelivery and the hosts use of a sign-in: Login (the
// browser grant) or static.ts's StaticLogin (a launcher-set run token, #1243).
// `static` is set only on StaticLogin. `stateKey` keys the local delivery
// lock and session file in place of the built-in client ID.
export interface SignIn {
  readonly resource: string;
  readonly stateKey: string;
  readonly static?: { issuer?: string; principal?: string; refused?: string };
  token(): Promise<string>;
  unauthorized(token: string): Promise<void>;
  read(): Promise<{ epoch: string } | undefined>;
  watch(changed: () => void, intervalMs?: number): { dispose(): void };
  credential(): CredentialPort<Enrollment>;
  login(signal?: AbortSignal, ifSignedOut?: boolean): Promise<"signed in" | "current">;
  logout(): Promise<void>;
}

export class Login implements SignIn {
  readonly resource: string;
  readonly path: string; // <stateDir>/grants/<sha256(resource + "\n" + clientId)>.json
  get stateKey(): string { return this.config.clientId; }
  private refreshing?: Promise<string>;
  private signingIn?: Promise<"signed in" | "current">;
  constructor(readonly config: LoginConfig) {
    const resource = canonicalEndpoint(config.resource);
    if (!resource) throw new Error("Grayboard resource must be canonical HTTPS (or HTTP loopback), without credentials, query or fragment");
    this.resource = resource.href;
    this.path = join(config.stateDir, "grants", `${sha256(`${this.resource}\n${config.clientId}`)}.json`);
  }
  private get refreshLock() { return `${this.path}.refresh.lock`; }
  // The lock holder's authorization URL, `{ url, at }`, for the sessions
  // waiting on its flow to show (#581). It lives only while the login lock is
  // held: the holder removes it after taking the lock and before releasing it.
  private get linkPath() { return `${this.path}.login.url`; }
  private expired(reason: AccessReason = "login_required") { return new AccessExpired(this.config.harness, this.config.loginAction, reason); }

  // The store as it is now; undefined before the first login. An unreadable
  // or foreign store reads as signed out, and the next login replaces it.
  async read(): Promise<GrantStore | undefined> {
    let raw: unknown;
    try { raw = await readJson(this.path); } catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
    const parsed = Store.safeParse(raw);
    return parsed.success && parsed.data.resource === this.resource && parsed.data.clientId === this.config.clientId ? parsed.data : undefined;
  }
  private async live(): Promise<Live> {
    const s = await this.read();
    if (!live(s)) throw this.expired(s?.loginRequired?.reason === "refresh_outcome_unknown" ? "refresh_outcome_unknown" : "login_required");
    return s;
  }
  private write(s: GrantStore) { return writeJsonAtomic(this.path, s); }
  // Signed out: the credentials are gone, the epoch stays (only a login or
  // logout mints one), and `revoke` keeps what still needs revoking.
  private signedOut(s: GrantStore, reason: z.infer<typeof Reason>, revoke: string[]): GrantStore {
    return { version: 1, resource: s.resource, clientId: s.clientId, epoch: s.epoch, ...(s.issuer ? { issuer: s.issuer } : {}), ...(s.scope ? { scope: s.scope } : {}), loginRequired: { reason }, ...(revoke.length ? { revoke } : {}) };
  }

  // ---- token and refresh ----

  // Re-reads the store on every call (another process may have rotated it);
  // throws AccessExpired when only a new sign-in helps.
  async token(): Promise<string> {
    const s = await this.live();
    return this.serve(s.accessExpiresAt - Date.now() > REFRESH_MARGIN_MS ? s.access : await this.refresh());
  }
  // The access token token() last served, and who hears when it changes (#1379): a refresh in this process or
  // another, or a 401's forced one. The first token served is no change.
  private served?: string;
  private readonly rotations = new Set<() => void>();
  private serve(access: string): string {
    const was = this.served;
    this.served = access;
    if (was !== undefined && was !== access) for (const changed of [...this.rotations]) changed();
    return access;
  }
  // A 401 for `token`: one forced refresh unless another call already rotated
  // it. Returns when the next token() may succeed, else throws.
  async unauthorized(token: string): Promise<void> {
    const s = await this.live();
    if (s.access !== token) return;
    await this.refresh(token);
  }
  // Single-flight in this process; `stale` forces a refresh of that token.
  private refresh(stale?: string): Promise<string> {
    this.refreshing ??= this.refreshLocked(stale).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  private async refreshLocked(stale: string | undefined): Promise<string> {
    // A token still valid serves at once while another process refreshes:
    // the SDK's request timer is already running. Only an expired (or
    // rejected) token waits for that refresh.
    const usable = (s: Live) => s.access !== stale && s.accessExpiresAt > Date.now();
    let lock = tryAcquire(this.refreshLock);
    if (!lock) {
      const s = await this.live();
      if (usable(s)) return s.access;
      try { lock = await acquire(this.refreshLock, { deadlineMs: REFRESH_LOCK_MS }); }
      catch (error) {
        if (!(error instanceof LockTimeout)) throw error;
        const now = await this.live();
        if (usable(now)) return now.access;
        throw new RefreshInProgress(this.config.harness);
      }
    }
    try {
      const s = await this.live();
      // The previous holder died mid-request: its outcome is unknown.
      if (s.pending !== undefined) return await this.unknown(s, undefined, `pending since ${new Date(s.pending).toISOString()}, holder died`);
      if (stale === undefined ? s.accessExpiresAt - Date.now() > REFRESH_MARGIN_MS : s.access !== stale) return s.access;
      // Preflight: an unreachable server spends nothing.
      let meta: ServerMetadata;
      try { meta = await this.serverMetadata(s.issuer, 5_000); }
      catch (error) { throw error instanceof ServerUnreachable ? error : new ServerUnreachable(error); }
      await this.write({ ...s, pending: Date.now() });
      let response: Response, text: string;
      try {
        response = await fetch(meta.token_endpoint, { ...form({ grant_type: "refresh_token", client_id: this.config.clientId, refresh_token: s.refresh, resource: this.resource }), signal: AbortSignal.timeout(10_000) });
      } catch (error) {
        if (!connectFailure(error)) return await this.unknown(s, meta, failureCause(error, 10_000));
        await this.write(s);
        throw new ServerUnreachable(error);
      }
      try { text = await response.text(); } catch (error) { return await this.unknown(s, meta, `${httpCause(response)}, body ${failureCause(error, 10_000)}`); }
      if (response.status === 200) {
        let issued: z.infer<typeof TokenResponse>;
        try { issued = TokenResponse.parse(JSON.parse(text)); } catch { return await this.unknown(s, meta, "200 body invalid"); }
        const next: Live = { ...s, access: issued.access_token, accessExpiresAt: Date.now() + issued.expires_in * 1000, refresh: issued.refresh_token, scope: issued.scope };
        await this.write(next);
        this.revoked("refresh", await this.revokeQueued(next, meta));
        return issued.access_token;
      }
      const refusal = refusalOf(response, text);
      if (refusal === "invalid_grant") {
        await this.write(this.signedOut(s, "invalid_grant", s.revoke ?? []));
        throw this.expired("login_required");
      }
      if (refusal === "invalid_client") { await this.write(s); throw new ServerOutdated(this.config.harness); }
      // Refused before the token transaction: closed (503, oauth.ts:217,263)
      // or rate limited (429, oauth.ts:178,266).
      if (refusal === "temporarily_unavailable" && (response.status === 503 || response.status === 429)) {
        await this.write(s);
        throw new ServerUnreachable(new Error(`token endpoint answered HTTP ${response.status}`));
      }
      return await this.unknown(s, meta, `${httpCause(response)}${refusal ? ` ${printable(refusal)}` : ""}`);
    } finally { lock.release(); }
  }
  // The server may have committed the rotation (it marks the token spent
  // before replying), and any reuse revokes the grant as a replay. So the
  // token is never sent again: it is queued and revoked (audited
  // `oauth.revoked`), and a new sign-in is required. `cause` is printable
  // and carries no body or token.
  private async unknown(s: Live, meta: ServerMetadata | undefined, cause: string): Promise<never> {
    const next = this.signedOut(s, "refresh_outcome_unknown", [...(s.revoke ?? []), s.refresh]);
    await this.write(next);
    const queued = await this.revokeQueued(next, meta);
    this.config.diagnostic({ state: "paused", message: `Token refresh outcome unknown (${cause}); grant ${queued === undefined ? "revoked" : `queued (${queued})`}; ${this.config.loginAction}`, operation: "refresh", code: "refresh_outcome_unknown" });
    throw this.expired("refresh_outcome_unknown");
  }
  // Revokes every queued refresh token (revoking a refresh token, spent or
  // not, revokes its grant). Returns undefined once the queue is empty, else
  // why the rest stays queued for the next login, refresh or logout. Never
  // throws; holds the refresh lock.
  private async revokeQueued(s: GrantStore, meta?: ServerMetadata): Promise<string | undefined> {
    if (!s.revoke?.length) return undefined;
    if (!meta) {
      try { meta = s.issuer ? await this.serverMetadata(s.issuer, 5_000) : await this.discover(); }
      catch (error) { return `metadata ${failureCause(error, s.issuer ? 5_000 : 10_000)}`; }
    }
    const { remaining, cause } = await this.revokeTokens(s.revoke, meta);
    const { revoke: _, ...rest } = s;
    try { await this.write(remaining.length ? { ...rest, revoke: remaining } : rest); }
    catch (error) { return `store write ${failureCause(error, 0)}`; }
    return remaining.length ? cause : undefined;
  }
  // A revoke that failed leaves its grant live on the server until the next
  // login, refresh or logout sends it again; the record says so.
  private revoked(operation: "login" | "refresh" | "logout", queued: string | undefined) {
    if (queued === undefined) return;
    const message = operation === "logout" ? `Signed out; revoking the grant failed and stays queued for the next login (${queued})`
      : `Revoking a replaced grant failed and stays queued for the next login, refresh or logout (${queued})`;
    this.config.diagnostic({ state: "degraded", message, operation, code: "revoke_queued" });
  }
  // The tokens the server didn't confirm revoked, and why the first failed.
  private async revokeTokens(tokens: string[], meta: ServerMetadata): Promise<{ remaining: string[]; cause: string }> {
    const remaining: string[] = [];
    let cause: string | undefined;
    for (const token of tokens) {
      try {
        const response = await fetch(meta.revocation_endpoint, { ...form({ token, token_type_hint: "refresh_token", client_id: this.config.clientId }), signal: AbortSignal.timeout(10_000) });
        await response.body?.cancel();
        if (response.status !== 200) { remaining.push(token); cause ??= httpCause(response); }
      } catch (error) { remaining.push(token); cause ??= failureCause(error, 10_000); }
    }
    return { remaining, cause: cause ?? "none" };
  }

  // ---- discovery ----

  // RFC 8414 metadata for `issuer`, from the resource's origin like every
  // grayboard endpoint (a resource never sends its tokens elsewhere).
  private async serverMetadata(issuer: string, timeoutMs: number): Promise<ServerMetadata> {
    const at = canonicalEndpoint(issuer), origin = new URL(this.resource).origin;
    if (!at) throw new Error("OAuth issuer must be canonical HTTPS (or HTTP loopback), without credentials, query or fragment");
    if (at.origin !== origin) throw new Error(`OAuth issuer ${issuer} is not on ${origin}`);
    const meta = ServerMetadata.parse(await getJson(`${at.origin}/.well-known/oauth-authorization-server${at.pathname === "/" ? "" : at.pathname}`, timeoutMs));
    if (meta.issuer !== issuer) throw new Error(`OAuth metadata names issuer ${meta.issuer}, expected ${issuer}`);
    for (const endpoint of [meta.authorization_endpoint, meta.token_endpoint, meta.revocation_endpoint]) {
      if (new URL(endpoint).origin !== origin) throw new Error(`OAuth endpoint ${endpoint} is not on ${origin}`);
    }
    return meta;
  }
  // RFC 9728 protected-resource metadata, then the first authorization
  // server's metadata; refuses a server that lacks this harness's client.
  private async discover(): Promise<ServerMetadata> {
    const prm = await resourceMetadata(this.resource, 10_000);
    const meta = await this.serverMetadata(prm.authorization_servers[0]!, 10_000);
    if (!meta.code_challenge_methods_supported.includes("S256")) throw new Error("OAuth server does not support PKCE S256");
    if (!meta.grayboard_builtin_clients?.includes(this.config.clientId)) throw new ServerOutdated(this.config.harness);
    return meta;
  }

  // ---- login and logout ----

  // One flow at a time per store across processes: a call that finds
  // another session signing in waits for it and shares its grant. An explicit
  // login always runs a flow unless another process's landed while this one
  // started; an automatic one (ifSignedOut: it started because a token
  // request found no grant) also returns once the store holds a live grant,
  // however long ago it landed, so two processes signed out together prompt once.
  // "current" when it found that grant without running or waiting on a flow:
  // nothing happened here to report.
  login(signal?: AbortSignal, ifSignedOut = false): Promise<"signed in" | "current"> {
    this.signingIn ??= this.signIn(signal, ifSignedOut).finally(() => { this.signingIn = undefined; });
    return this.signingIn;
  }
  private async signIn(signal: AbortSignal | undefined, ifSignedOut: boolean): Promise<"signed in" | "current"> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const before = (await this.read())?.epoch;
    const lockPath = `${this.path}.login.lock`;
    let lock = tryAcquire(lockPath);
    const waited = !lock;
    if (!lock) {
      this.config.notify(`sign-in in progress in another ${this.config.harness} session`);
      lock = await this.waitFor(lockPath, signal);
    }
    try {
      // A link a crashed holder left names a closed callback.
      await this.unlink();
      const now = await this.read();
      // A waiter shares whatever grant the store holds once it gets the lock.
      if (waited) {
        if (live(now)) return "signed in";
        throw new LoginFailed(`sign-in in another ${this.config.harness} session ended without signing in`);
      }
      if (live(now) && ifSignedOut) return "current";
      if (live(now) && now.epoch !== before) return "signed in";
      await this.flow(signal);
      return "signed in";
    } finally { lock.release(); }
  }
  // Waits for the login lock, presenting each distinct URL the holder shows
  // that has an authorization URL's shape on this resource's origin. Read only
  // while the lock is held, so a crashed holder's leftover can show only in
  // the instant before the next holder removes it, and that holder's own URL
  // then supersedes it. A presentation is started, never awaited: a prompt
  // still open must not stall the retry; one that rejects ends the wait.
  private async waitFor(lockPath: string, signal: AbortSignal | undefined): Promise<Lock> {
    const origin = new URL(this.resource).origin;
    const seen = new Set<string>();
    let refused = false, failure: { error: unknown } | undefined;
    const stop = new AbortController();
    // Said once per flow, naming the failed check, never the file's text.
    const refuse = (why: string) => {
      if (!refused) this.config.diagnostic({ state: "degraded", message: `Another ${this.config.harness} session's sign-in link isn't shown here: ${why} (expected ${origin})`, operation: "login_link", code: "refused" });
      refused = true;
    };
    const onBusy = async () => {
      try { await this.poll(seen, origin, refuse, error => { failure ??= { error }; stop.abort(); }); }
      finally { this.config.polled?.(); }
    };
    try {
      return await acquire(lockPath, { deadlineMs: FLOW_MS + 60_000, signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, onBusy });
    } catch (error) {
      if (failure) throw failure.error;
      throw error;
    }
  }
  // One poll: reads the link file, bounded (it is in a dir only this user
  // writes, but a FIFO or a huge file there must not stall the wait), and
  // presents a URL not seen before.
  private async poll(seen: Set<string>, origin: string, refuse: (why: string) => void, failed: (error: unknown) => void): Promise<void> {
    let raw: unknown;
    // A parse error's message may quote the file, so only its kind is said.
    try { raw = await readSmallJson(this.linkPath, LINK_BYTES); }
    catch (error) {
      refuse(error instanceof SyntaxError ? "the link file isn't JSON" : error instanceof FileRefused ? `the link file ${error.message}` : `the link file is unreadable (${String((error as { code?: unknown }).code ?? "error")})`);
      return;
    }
    // No file: the holder hasn't reached its URL yet.
    if (raw === undefined) return;
    const text = raw && typeof raw === "object" && "url" in raw && typeof raw.url === "string" ? raw.url : undefined;
    if (text === undefined) { refuse("the link file holds no URL"); return; }
    if (seen.has(text)) return;
    seen.add(text);
    const checked = signInUrl(text);
    const why = "failed" in checked ? checked.failed : checked.url.origin !== origin ? "not on this server's origin" : undefined;
    if (why || !("url" in checked)) { refuse(why ?? "not a sign-in link"); return; }
    const presented = Promise.resolve().then(() => this.config.present(checked.url.href));
    presented.catch(failed);
  }
  // Writes this flow's URL for the waiters; a write that fails is said and
  // the flow goes on: waiters then say only that a sign-in is in progress.
  private async share(url: string): Promise<void> {
    try { await writeJsonAtomic(this.linkPath, { url, at: Date.now() }); }
    catch (error) { this.config.diagnostic({ state: "degraded", message: `Couldn't share the sign-in link with other ${this.config.harness} sessions (${failureCause(error, 0)}); they say only that a sign-in is in progress`, operation: "login_link", code: "operation_failed" }); }
  }
  private async unlink(): Promise<void> {
    try { await rm(this.linkPath, { force: true }); }
    catch (error) { this.config.diagnostic({ state: "degraded", message: `Couldn't remove the shared sign-in link (${failureCause(error, 0)}); other ${this.config.harness} sessions may show a link whose sign-in ended`, operation: "login_link", code: "operation_failed" }); }
  }
  private async flow(outer: AbortSignal | undefined): Promise<void> {
    const meta = await this.discover();
    await this.drain(meta);
    const signal = AbortSignal.any([AbortSignal.timeout(FLOW_MS), ...(outer ? [outer] : [])]);
    const verifier = randomBytes(32).toString("base64url"), state = randomBytes(16).toString("base64url");
    const callback = await this.callback(state, signal);
    const answered = new AbortController();
    let params: URLSearchParams;
    try {
      const url = new URL(meta.authorization_endpoint);
      url.search = new URLSearchParams({ response_type: "code", client_id: this.config.clientId, redirect_uri: callback.redirectUri, scope: SCOPES, resource: this.resource, state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
      await this.share(url.href);
      // A prompt the user never answers (or a host that shows it late) must
      // not hold a browser answer that already came back (#497).
      const presented = Promise.resolve().then(() => this.config.present(url.href, answered.signal));
      presented.catch(() => {});
      params = await Promise.race([presented.then(() => callback.result), callback.result]);
    } finally {
      answered.abort();
      // Before the callback closes: only a waiter's read already in flight
      // can still show a link whose callback is gone.
      await this.unlink();
      callback.close();
    }
    // RFC 9207: the response names its issuer, so a mix-up can't land here.
    const iss = params.get("iss");
    if ((meta.authorization_response_iss_parameter_supported || iss !== null) && iss !== meta.issuer) throw new LoginFailed("sign-in response came from an unexpected issuer");
    const error = params.get("error");
    if (error !== null) throw new LoginFailed(error === "access_denied" ? "sign-in was denied" : `sign-in failed (${printable(error)})`);
    const code = params.get("code");
    if (!code) throw new LoginFailed("sign-in response carried no code");
    let response: Response;
    try {
      response = await fetch(meta.token_endpoint, { ...form({ grant_type: "authorization_code", client_id: this.config.clientId, code, code_verifier: verifier, redirect_uri: callback.redirectUri, resource: this.resource }), signal: AbortSignal.timeout(10_000) });
    } catch (error) { throw new ServerUnreachable(error); }
    const text = await response.text();
    if (response.status !== 200) {
      const refusal = refusalOf(response, text);
      if (refusal === "invalid_client") throw new ServerOutdated(this.config.harness);
      throw new LoginFailed(`token request refused (HTTP ${response.status}${refusal ? `: ${printable(refusal)}` : ""})`);
    }
    const issued = TokenResponse.parse(JSON.parse(text));
    await this.commit(meta, issued);
  }
  // Writes the new grant under the refresh lock, so a refresh in flight
  // can't overwrite it, and revokes the grant it replaces.
  private async commit(meta: ServerMetadata, issued: z.infer<typeof TokenResponse>): Promise<void> {
    let lock: Lock;
    try { lock = await acquire(this.refreshLock, { deadlineMs: REFRESH_LOCK_MS }); }
    catch (error) {
      const { remaining, cause } = await this.revokeTokens([issued.refresh_token], meta);
      if (remaining.length) this.config.diagnostic({ state: "degraded", message: `Sign-in discarded its new grant; revoking it failed (${cause})`, operation: "login", code: "operation_failed" });
      throw error instanceof LockTimeout ? new RefreshInProgress(this.config.harness) : error;
    }
    try {
      const old = await this.read();
      const revoke = [...(old?.revoke ?? []), ...(old?.refresh ? [old.refresh] : [])];
      const next: GrantStore = { version: 1, resource: this.resource, clientId: this.config.clientId, epoch: randomBytes(16).toString("base64url"), issuer: meta.issuer, scope: issued.scope,
        access: issued.access_token, accessExpiresAt: Date.now() + issued.expires_in * 1000, refresh: issued.refresh_token, ...(revoke.length ? { revoke } : {}) };
      await this.write(next);
      this.revoked("login", await this.revokeQueued(next, meta));
    } finally { lock.release(); }
  }
  // The queue a failed revoke left goes out before a new flow starts.
  private async drain(meta: ServerMetadata): Promise<void> {
    const s = await this.read();
    if (!s?.revoke?.length) return;
    let lock: Lock;
    try { lock = await acquire(this.refreshLock, { deadlineMs: REFRESH_LOCK_MS }); }
    catch (error) { if (error instanceof LockTimeout) return; throw error; }
    try { const current = await this.read(); if (current) this.revoked("login", await this.revokeQueued(current, meta)); }
    finally { lock.release(); }
  }
  // The loopback redirect target (RFC 8252): 127.0.0.1 on a free port. Only
  // a response carrying this flow's state settles it.
  private callback(state: string, signal: AbortSignal): Promise<{ redirectUri: string; result: Promise<URLSearchParams>; close(): void }> {
    return new Promise((ready, failed) => {
      let settle!: (params: URLSearchParams) => void, reject!: (error: unknown) => void;
      const result = new Promise<URLSearchParams>((resolve, rejectResult) => { settle = resolve; reject = rejectResult; });
      result.catch(() => {});
      const harness = escapeHTML(this.config.harness);
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method !== "GET" || url.pathname !== "/callback") { res.writeHead(404).end(); return; }
        if (url.searchParams.get("state") !== state) { res.writeHead(400, { "Content-Type": "text/plain" }).end("Unknown sign-in"); return; }
        const ok = url.searchParams.has("code") && !url.searchParams.has("error");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
          .end(ok ? `<h1>Signed in to grayboard</h1><p>Return to ${harness}.</p>` : `<h1>Grayboard sign-in did not complete</h1><p>Return to ${harness}.</p>`);
        settle(url.searchParams);
      });
      const abort = () => reject(new LoginFailed(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? "sign-in timed out" : "sign-in cancelled"));
      if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
      const close = () => { signal.removeEventListener("abort", abort); server.close(); server.closeAllConnections(); };
      server.once("error", failed);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { close(); failed(new Error("loopback callback has no port")); return; }
        ready({ redirectUri: `http://127.0.0.1:${address.port}/callback`, result, close });
      });
    });
  }
  // Revokes the grant and signs every session of this store out: other
  // processes see the new epoch and pause with the login notice.
  async logout(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = await acquire(this.refreshLock, { deadlineMs: REFRESH_LOCK_MS });
    try {
      const s = await this.read();
      const revoke = [...(s?.revoke ?? []), ...(s?.refresh ? [s.refresh] : [])];
      const next: GrantStore = { version: 1, resource: this.resource, clientId: this.config.clientId, epoch: randomBytes(16).toString("base64url"), ...(s?.issuer ? { issuer: s.issuer } : {}),
        loginRequired: { reason: "logged_out" }, ...(revoke.length ? { revoke } : {}) };
      await this.write(next);
      this.revoked("logout", await this.revokeQueued(next));
    } finally { lock.release(); }
  }

  // ---- the adapter's credential port ----

  private configuration(s: GrantStore | undefined): Configuration | undefined {
    if (!s?.issuer || !s.scope) return undefined;
    return { type: "remote", url: this.resource, issuer: s.issuer, clientID: this.config.clientId, scope: s.scope, configHash: sha256(JSON.stringify([this.resource, this.config.clientId, s.issuer, s.epoch])) };
  }
  // Calls `changed` whenever the store's epoch changes (a login or logout in
  // any process); also how an adapter learns that a sign-in elsewhere ended
  // a root's login pause before it has an enrollment. Never after dispose(),
  // even for a read already in flight then.
  watch(changed: () => void, intervalMs = WATCH_MS): { dispose(): void } {
    let disposed = false;
    let last: Promise<string | undefined> = this.read().then(s => s?.epoch, () => undefined);
    const timer = setInterval(() => {
      last = last.then(async previous => {
        const epoch = await this.read().then(s => s?.epoch, () => previous);
        if (epoch !== previous && !disposed) changed();
        return epoch;
      });
    }, intervalMs);
    timer.unref?.();
    return { dispose: () => { disposed = true; clearInterval(timer); } };
  }
  credential(): CredentialPort<Enrollment> {
    const hash = async () => this.configuration(await this.read())?.configHash;
    const check = async (e: Enrollment) => {
      if (await hash() !== e.configuration.configHash) throw new Refusal("binding", `Grayboard sign-in changed in ${this.config.harness}`);
    };
    // `f` reads the store again: a login or logout another process lands between the reads is the binding refusal
    // (the drift every root pauses on), never a sign-out of `e` or the new sign-in's token (#1753). Epochs are minted
    // per login and logout, so an unchanged hash after `f` means it read `e`'s own sign-in (a refresh keeps the epoch).
    // The after-check's refusal replaces f's result or error outright: chained as a cause, the controller's
    // accessExpiry would unwrap an AccessExpired from it and pause with the sign-out again.
    const checked = async <T>(e: Enrollment, f: () => Promise<T>): Promise<T> => {
      await check(e);
      try { return await f(); } finally { await check(e); }
    };
    return {
      capture: async sessionID => {
        const s = await this.live();
        return { version: 2, sessionID, configuration: this.configuration(s)! };
      },
      check,
      watch: async (e, drift) => {
        let disposed = false;
        const watcher = this.watch(() => { void hash().then(h => { if (!disposed && h !== e.configuration.configHash) drift(); }, () => { if (!disposed) drift(); }); });
        return { dispose: async () => { disposed = true; watcher.dispose(); } };
      },
      token: e => checked(e, () => this.token()),
      unauthorized: (e, token) => checked(e, () => this.unauthorized(token)),
      rotated: (_e, changed) => {
        const listener = () => changed();
        this.rotations.add(listener);
        return { dispose: () => { this.rotations.delete(listener); } };
      },
    };
  }
}
