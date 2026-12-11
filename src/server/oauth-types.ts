import { randomBytes } from "node:crypto";
import type { Read, Tx } from "./store/tx.ts";

// Why a JWT-bearer assertion wasn't minted (#1691 §6b, #1683 C): oauth.assertion_refused's reason and
// grayboard_oauth_assertions_total's label. A closed set, typed, so a new reason is added here or doesn't compile.
// The verifier's (src/server/federation.ts), the mint's (replay, expired, revoked, throttled) and the issuer's outage.
export const ASSERTION_REFUSALS = ["malformed", "issuer_not_configured", "no_rule", "algorithm", "expired", "signature", "key", "invalid",
  "lifetime", "claim_shape", "no_match", "issuer_unavailable", "replay", "revoked", "throttled",
  "claim_iss", "claim_aud", "claim_sub", "claim_iat", "claim_nbf", "claim_exp", "claim_jti", "claim_typ"] as const;
export type AssertionRefusal = typeof ASSERTION_REFUSALS[number];

// All times are epoch milliseconds; capability inputs are SHA-256 hex digests, never secrets.
export const OAUTH_TTL = {
  access: 60 * 60_000, code: 5 * 60_000, request: 10 * 60_000,
  browser: 12 * 60 * 60_000, refresh: 30 * 24 * 60 * 60_000, grant: 90 * 24 * 60 * 60_000,
} as const;
export type OAuthBinding = { clientId: string; resource: string; scopes: string[] };
export type OAuthAuthorization = OAuthBinding & { redirectUri: string; codeChallenge: string };
export type OAuthRequest = OAuthAuthorization & {
  requestHash: string; browserHash: string; csrfHash: string; stateHash: string;
  consentSessionHash: string | null;
  createdAt: number; expiresAt: number;
};
export type OAuthBrowserSession = { sessionHash: string; userId: number; createdAt: number; expiresAt: number };
// `writeCapable` (#1683 B): whether the grant the code redeems to may act (bind, post, send, claim, take delivery),
// fixed at consent from the config of that moment and shown on the consent page. A login or admin code carries false.
export type OAuthCode = OAuthAuthorization & { codeHash: string; userId: number; createdAt: number; expiresAt: number; writeCapable: boolean };
// A new grant's id: 32 random bytes as base64url (43 characters), redrawn while it starts with '-', which a command
// line reads as an option (#1583). Ids already issued keep that shape and may start with '-'; the CLI accepts them.
export function newGrantId(draw: () => Buffer = () => randomBytes(32)): string {
  for (;;) {
    const id = draw().toString("base64url");
    if (id[0] !== "-") return id;
  }
}
// `writeCapable` (#1683 B): copied from its code at redemption (a service credential's is true), never rewritten. A
// request's write capability is this AND the client's trust in the current config (writeTrusted): config can lower an
// issued grant, never raise one.
export type OAuthGrant = OAuthBinding & {
  id: string; userId: number; createdAt: number; expiresAt: number; revokedAt: number | null; writeCapable: boolean;
};
// A service credential's session source (#270 D3): which `_meta` key carries its sessions' source.
export const CREDENTIAL_SOURCES = ["opencode", "generic"] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];
export type OAuthAccess = OAuthBinding & {
  tokenHash: string; grantId: string; userId: number; createdAt: number; expiresAt: number;
  // The grant's expiry: the access is live only while both are in the future (#853 caches on it).
  grantExpiresAt: number;
  // A service credential's source (#270 D3), read in the same join; null for any other client. Immutable after
  // insert, so the cache may hold it.
  source: CredentialSource | null;
  // The grant's bit (#1683 B), immutable after insert like `source`.
  writeCapable: boolean;
};
// A service credential's client (#270 D2): what client authentication and the mint need, read live.
export type ServiceCredential = {
  clientId: string; userId: number; grantId: string; source: CredentialSource; tokenSeconds: number;
  // Live secrets only: one, or two during a rotation.
  secrets: { id: number; hash: string }[];
  // Live federation rules only (#1691 §6b), at most LIVE_FEDERATIONS.
  federations: FederationRule[];
};
// A live credential as its service's owners and admins list it (#1699 S3): no hash. expiresAt is the grant's
// (CREDENTIAL_NO_EXPIRY when it was added without one).
export type ServiceCredentialSummary = {
  clientId: string; source: CredentialSource; tokenSeconds: number; createdAt: number; expiresAt: number;
  secrets: { id: number; createdAt: number }[];
  federations: (FederationRule & { createdAt: number })[];
};
// A federation rule (#1691 §6b): a workload assertion from `issuer` whose sub is `subject` and whose claims include
// every entry of `claims` (exact string matches) authenticates the credential as a secret does. The issuer must be one
// the operator trusts (GRAYBOARD_FEDERATION_ISSUERS): a rule only narrows it.
export type FederationRule = { id: number; issuer: string; subject: string; claims: Record<string, string> };
// How a run token's mint authenticated (#1691 §6b): a live secret, or a live rule and the verified assertion it
// matched, whose jti the mint spends (unique per issuer until `exp`, epoch ms) and whose iss, sub and claims it audits.
export type ServiceMintMethod =
  | { secretId: number }
  | { federation: { id: number; iss: string; sub: string; jti: string; exp: number; claims: Record<string, string> } };
// A credential's expiry when the admin gives none: past any token's lifetime, so the grant never lapses by time.
export const CREDENTIAL_NO_EXPIRY = 253_402_300_799_000; // 9999-12-31T23:59:59Z
// How a run token's mint is bounded (#270 D2, principle 13): its lifetime's ceiling, and per credential a bucket of
// mints in the last minute and a cap on unexpired tokens, both checked in the insert.
export type ServiceTokenLimits = { maxSeconds: number; mintsPerMinute: number; unexpired: number };
export const DEFAULT_SERVICE_TOKEN_LIMITS: ServiceTokenLimits = { maxSeconds: 24 * 60 * 60, mintsPerMinute: 60, unexpired: 1000 };
// The shortest run-token lifetime: the mint bucket's window, so cleanup never deletes a token the window still counts.
export const SERVICE_TOKEN_MIN_SECONDS = 60;
// scopes describes the access token only; refresh permission always remains the original grant scope.
export type OAuthTokenPair = OAuthBinding & {
  accessHash: string; refreshHash: string; accessExpiresAt: number; refreshExpiresAt: number;
};
// One live grant as the per-grant list shows it (#930): last used is its newest token's mint (a refresh or a run
// token), the grant's creation when it has none left. `credential`: a service credential's grant, listed read-only.
export type GrantSummary = { id: string; clientId: string; createdAt: number; expiresAt: number; lastUsedAt: number; credential: boolean };
// The most grants one list returns, newest use first: a user consents once per harness and machine, so far fewer.
export const GRANT_LIST_MAX = 500;
// An actor (#1691 §2): one agent under one (user, client), named by its harness's X-Grayboard-Actor label and created on
// first use. A row, not a token: it and its public ID (act_ + 16 hex) outlive token renewal, harness restarts and
// re-consent. A revoked one stays, and refuses its label, until an explicit restore.
export type OAuthActor = {
  id: string; userId: number; clientId: string; label: string; createdAt: number; lastUsedAt: number;
  revokedAt: number | null; revokedBy: string | null;
};
// A new actor's public ID: act_ + 16 random hex (64 bits; the unique key, not the ID's entropy, keeps two apart).
export function newActorId(draw: () => Buffer = () => randomBytes(8)): string {
  return `act_${draw().toString("hex")}`;
}
// last_used_at moves at most once per this interval (§2), by the first request after it: never on every call.
export const ACTOR_TOUCH_MS = 60 * 60_000;
// createActor's admission (§2): at most `cap` active actors per (user, client), an actor being active while it has a
// live handle or was last used at or after `activeSince` (now less the handle retention). Revoked ones don't count.
export type ActorLimits = { cap: number; activeSince: number };
// The server's actor bounds (#1691 §2-3): the active cap per (user, client), a person's client's and a service's, and
// the creation bucket per (user, client) that only new labels spend. GRAYBOARD_ACTORS_PER_CLIENT,
// GRAYBOARD_ACTORS_PER_SERVICE, GRAYBOARD_ACTOR_CREATES_PER_MINUTE.
export type ActorCaps = { perClient: number; perService: number; createsPerMinute: number };
export const DEFAULT_ACTOR_CAPS: ActorCaps = { perClient: 1024, perService: 4096, createsPerMinute: 600 };
// One actor as `grayboard grants` lists it (§2): its row, and its live root session's ID, if it has one.
export type ActorSummary = OAuthActor & { session: string | null };
// The most actors one list returns, newest use first: past a person's clients' caps, services' runs aside.
export const ACTOR_LIST_MAX = 5000;
export type GrantCapabilityMigration = { writeCapable: number; readOnly: number; codesDropped: number };
export type OAuthFailure = { status: "invalid" | "not_found" | "replay" | "capacity" };
export type OAuthResult<T> = { status: "ok"; value: T } | OAuthFailure;
// Writes take the body's `Tx`, reads a `Read` (#807 D2): the caller's `Tx` inside a write body, `repo.read` outside one.
// Every method is async (#807 P3 A7c).
export interface OAuthStore {
  createRequest(tx: Tx, input: OAuthRequest, now: number): Promise<OAuthResult<OAuthRequest>>;
  findRequest(r: Read, requestHash: string, browserHash: string, now: number): Promise<OAuthRequest | undefined>;
  // Bind once after upstream login, before rendering consent; an account switch needs a new request.
  bindRequestSession(tx: Tx, requestHash: string, browserHash: string, sessionHash: string, now: number): Promise<OAuthResult<OAuthRequest>>;
  createBrowserSession(tx: Tx, input: OAuthBrowserSession, now: number, replaceHash?: string): Promise<OAuthResult<OAuthBrowserSession>>;
  findBrowserSession(r: Read, sessionHash: string, now: number): Promise<OAuthBrowserSession | undefined>;
  revokeBrowserSession(tx: Tx, sessionHash: string): Promise<void>;
  decideRequest(tx: Tx, input: { requestHash: string; browserHash: string; csrfHash: string; sessionHash: string; approve: boolean; code: OAuthCode }, now: number): Promise<OAuthResult<OAuthCode | null>>;
  // Resolves consented scopes without exposing the challenge; redemption still validates fresh PKCE atomically.
  findCodeScopes(r: Read, codeHash: string, clientId: string, resource: string, redirectUri: string, now: number): Promise<string[] | undefined>;
  // codeChallenge must be freshly computed from the submitted verifier (S256); bound reuse revokes the family.
  redeemCode(tx: Tx, input: OAuthAuthorization & { codeHash: string; grantId: string; grantExpiresAt: number; tokens: OAuthTokenPair }, now: number): Promise<OAuthResult<{ grant: OAuthGrant; tokens: OAuthTokenPair }>>;
  // A login code (scopes exactly LOGIN_SCOPE, #928 D8): consumes it and creates the CLI session in one transaction,
  // with redeemCode's client, redirect, verifier and active-user checks. A spent one presented again revokes its
  // session (replay). redeemCode refuses a login code, spent or not, and this refuses any other.
  redeemLoginCode(tx: Tx, input: OAuthAuthorization & { codeHash: string; tokenHash: string; label: string | null }, now: number): Promise<OAuthResult<{ sessionId: number; userId: number }>>;
  // Resolves original scopes for an omitted refresh scope; rotation rechecks everything atomically.
  findRefreshGrant(r: Read, refreshHash: string, clientId: string, resource: string, now: number): Promise<OAuthGrant | undefined>;
  // The user behind an unspent, unrevoked, unexpired refresh token of a live grant bound to the client and resource,
  // else undefined (#930): the IdP re-check runs only for a token rotation could spend, so a replay still reaches
  // rotateRefresh's family revocation.
  findRefreshUser(r: Read, refreshHash: string, clientId: string, resource: string, now: number): Promise<number | undefined>;
  // input.scopes requests nonempty canonical access scopes within the original grant; tokens.scopes must match.
  // Requested TTLs are validated then clamped to the persisted absolute grant deadline; use returned deadlines.
  rotateRefresh(tx: Tx, input: OAuthBinding & { refreshHash: string; tokens: OAuthTokenPair }, now: number): Promise<OAuthResult<{ grant: OAuthGrant; tokens: OAuthTokenPair }>>;
  revokeToken(tx: Tx, tokenHash: string, clientId: string, now: number): Promise<void>;
  findActiveAccess(r: Read, tokenHash: string, resource: string, requiredScopes: string[], now: number): Promise<OAuthAccess | undefined>;
  isGrantActive(r: Read, grantId: string, now: number): Promise<boolean>;
  // The user's live grants (unrevoked, unexpired), newest use first, at most GRANT_LIST_MAX (#930).
  listGrants(r: Read, userId: number, now: number): Promise<GrantSummary[]>;
  // Revokes one of the user's live grants, ending its hosted sessions in this transaction (#930): not_found unless
  // the grant is userId's and live; invalid for a service credential's grant, whose own revoke keeps
  // service.credential_revoked. The caller audits (it knows the actor).
  revokeUserGrant(tx: Tx, userId: number, grantId: string, now: number): Promise<OAuthResult<{ clientId: string }>>;
  // Once per database and `key` (#429: builtin_clients; #928: builtin_clients_cli; #1651: builtin_clients_admin): revokes every unrevoked
  // grant, and drops every unredeemed code, under `clientIds`, audits each grant, then records the cutover under
  // `key` so grants those clients issue later survive restarts. Returns the grants revoked; 0 after the first run.
  revokePreBuiltinGrants(tx: Tx, clientIds: readonly string[], now: number, key?: "builtin_clients" | "builtin_clients_cli" | "builtin_clients_admin"): Promise<number>;
  // Once per database (#1683 B, server_state key grant_write_capable): sets every grant's writeCapable by the rule
  // before the bit existed, a service credential's grant (joined, not by prefix) or a grant under `writeIds` true and
  // every other false, drops every unspent code, and writes one oauth.grant_capability_migrated row. Returns the
  // counts; null after the first run.
  migrateGrantCapability(tx: Tx, writeIds: readonly string[], now: number): Promise<GrantCapabilityMigration | null>;
  cleanup(tx: Tx, now: number): Promise<void>;
  // Service credentials (#270 D2). Each write is one transaction with its audit row where the store writes one.
  // add: the credential, its grant (expiry = the credential's) and its first secret; invalid unless userId is an
  // enabled service. Every other write names the service it acts for (#1699 S4): a client ID, secret or rule of
  // another service is not_found inside the statement, before any lock, count or capacity check, so a caller scoped
  // to one service learns nothing of another's. rotate: a second live secret; not_found unless the credential is live,
  // capacity at two; returns the credential's source and lifetime. revoke: the grant, ending every session attached to
  // it in the transaction. revokeSecret: the secret and its tokens, not the grant; invalid when it is the credential's
  // last live method (a secret or a federation rule). find: a live credential. list: a service's live credentials in
  // client-ID order after `after`, at most `limit`, with their live secrets and rules and never a hash.
  addServiceCredential(tx: Tx, input: { userId: number; clientId: string; grantId: string; resource: string; source: CredentialSource; tokenSeconds: number; expiresAt: number; secretHash: string }, now: number): Promise<OAuthResult<{ secretId: number }>>;
  rotateServiceCredential(tx: Tx, input: { serviceId: number; clientId: string; secretHash: string }, now: number): Promise<OAuthResult<{ secretId: number; source: CredentialSource; tokenSeconds: number }>>;
  revokeServiceCredential(tx: Tx, serviceId: number, clientId: string, now: number): Promise<OAuthResult<{ clientId: string }>>;
  revokeServiceSecret(tx: Tx, serviceId: number, secretId: number, now: number): Promise<OAuthResult<{ clientId: string }>>;
  findServiceCredential(r: Read, clientId: string, now: number): Promise<ServiceCredential | undefined>;
  listServiceCredentials(r: Read, serviceId: number, after: string | null, limit: number, now: number): Promise<ServiceCredentialSummary[]>;
  // One run token under a live credential's grant, minted with a live secret or a live federation rule, in one
  // INSERT that also checks the bucket and the cap (capacity when either is spent); its expiry is the credential's
  // lifetime clamped to limits.maxSeconds and to the grant's expiry. A rule's mint first spends the assertion's
  // (iss, jti) in the same transaction, whatever the mint's outcome: replay when it was already spent. Audited
  // oauth.token_issued (client, secret_id or federation_id with iss, sub, jti and claims, expiry).
  mintServiceToken(tx: Tx, input: { clientId: string; method: ServiceMintMethod; tokenHash: string; scopes: string[]; limits: ServiceTokenLimits }, now: number): Promise<OAuthResult<{ expiresAt: number }>>;
  // Federation rules (#1691 §6b). add: a rule on a live credential whose issuer the caller checked against config;
  // not_found unless the credential is live, capacity at LIVE_FEDERATIONS live rules. revoke: the rule and its tokens
  // in one transaction, as revokeServiceSecret (sessions belong to the grant and stay); not_found unless the rule is
  // live under a live grant, invalid when it is the credential's last live method (secrets and rules counted
  // together). The caller audits both.
  addServiceFederation(tx: Tx, input: { serviceId: number; clientId: string; issuer: string; subject: string; claims: Record<string, string> }, now: number): Promise<OAuthResult<{ federationId: number }>>;
  revokeServiceFederation(tx: Tx, serviceId: number, federationId: number, now: number): Promise<OAuthResult<{ clientId: string }>>;
  // Actors (#1691 §2). findActor: the (user, client, label) row by its unique key, revoked or not; Repo's is the auth
  // cache's wrapper (store/auth_cache.ts). createActor: get-or-create in one write. A row that exists (another request's
  // winner included: ON CONFLICT DO NOTHING, then a re-read) is returned with created false and spends nothing; a new
  // one is admitted under `limits`, counted in its INSERT (capacity past the cap), and audited oauth.actor_created
  // (actor, label, client). touchActor: sets last_used_at to now if it is at least ACTOR_TOUCH_MS old and returns the
  // row's last_used_at after it, or undefined when the row is gone. listActors: the user's actors, revoked ones
  // included, newest use first, at most ACTOR_LIST_MAX. pruneActors: deletes every unrevoked actor inactive under
  // `activeSince` (ActorLimits' rule) that no team pins (an owner binding or a membership, #1698) and says how many; audit rows keep their IDs and labels. revokeActor: sets
  // revoked_at and revoked_by (`by`, the revoker's email) on one of userId's unrevoked actors and ends its sessions with
  // reason actor_revoked, in this transaction; not_found unless the actor is userId's and unrevoked. restoreActor:
  // clears both on one of userId's revoked actors; not_found unless it is userId's and revoked. The caller audits both
  // (it knows who acted).
  findActor(r: Read, userId: number, clientId: string, label: string): Promise<OAuthActor | undefined>;
  createActor(tx: Tx, input: { id: string; userId: number; clientId: string; label: string; limits: ActorLimits }, now: number): Promise<OAuthResult<{ actor: OAuthActor; created: boolean }>>;
  touchActor(tx: Tx, actorId: string, now: number): Promise<number | undefined>;
  listActors(r: Read, userId: number): Promise<ActorSummary[]>;
  pruneActors(tx: Tx, activeSince: number): Promise<number>;
  revokeActor(tx: Tx, userId: number, actorId: string, by: string, now: number): Promise<OAuthResult<OAuthActor>>;
  restoreActor(tx: Tx, userId: number, actorId: string): Promise<OAuthResult<OAuthActor>>;
}
