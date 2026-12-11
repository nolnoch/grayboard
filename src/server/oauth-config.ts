import { SESSION_FACT_MAX } from "../shared/protocol.ts";
import type { CredentialSource, ServiceCredential } from "./oauth-types.ts";

export const OAUTH_SCOPES = ["grayboard:delivery", "grayboard:tools"] as const;
// The scope that mints a CLI session (#928 D8, R3). Never a member of OAUTH_SCOPES: every built-in, every CIMD
// client, operator validation, scopes_supported and the 401 hint are drawn from that list, so adding it there
// would hand session minting to all of them. Only CLI_CLIENT's scope list holds it.
export const LOGIN_SCOPE = "grayboard:login";

export type OAuthClient = {
  clientId: string;
  name: string;
  redirectUris: string[];
  scopes: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_basic";
  clientSecretHash?: string;
  allowRefresh?: boolean;
  // Operator opt-in to write trust (`writeTrusted`, #1683 B): its grants may bind, write and take delivery. Never set
  // for a CIMD client.
  sessionSource?: boolean;
  // The lifetime of both the access token and the grant a code redeems to; absent, OAUTH_TTL's. Only adminClient sets it.
  tokenTtl?: number;
  // Its redirects match exactly: no RFC 8252 loopback port exception. Only adminClient sets it: on a loopback dev
  // server its /admin/callback is a loopback URL, and any other local port must not receive its code.
  exactRedirect?: boolean;
  // A service credential's client (#270 D2), read from the store: its live secrets, and once client authentication
  // has matched one, its ID (the secret a run token is minted with). Only such a client runs client_credentials.
  credential?: ServiceCredential & { secretId?: number };
};
// A service credential's client ID: this prefix and 32 hex digits, generated, never configured (#270 D2).
export const SERVICE_CLIENT_PREFIX = "svc_";
export const isServiceClientId = (id: string) => id.startsWith(SERVICE_CLIENT_PREFIX);
// The server's hosted MCP resource identifier: what every grant is bound to and findActiveAccess matches. One place,
// for the AS and for the admin route that writes a credential's grant.
export const mcpResource = (publicUrl: string, devAuth: boolean) => new URL(oauthPublicUrl(publicUrl, devAuth) + "/mcp").href;

// Hosted writes (#414, #1683 B): a writable grant's sessions write and show a harness in peer_list. Whether a grant is
// writable is its consent-time bit AND writeTrusted below, on every request; a non-writable grant reads only.
export const OPENCODE_CLIENT = "https://opencode.ai/oauth/opencode/client.json";
// Built-in native clients (#429): the hosted adapters ship these IDs as constants, so every
// server accepts them with no operator registration and no outbound fetch, and none can be
// disabled per server. Loopback-only redirects keep a consent-phished code on the victim's
// own machine, the same bound OpenCode's metadata document gives; fixed in code, they are
// stronger than a fetched document. Operator config can't reuse their IDs.
const BUILTINS = [
  { clientId: "grayboard-pi", harness: "pi", name: "Grayboard for pi" },
  { clientId: "grayboard-omp", harness: "omp", name: "Grayboard for omp" },
  { clientId: "grayboard-claude-code", harness: "claude-code", name: "Grayboard for Claude Code" },
] as const;
const builtinHarness = new Map<string, string>(BUILTINS.map(b => [b.clientId, b.harness]));
export const BUILTIN_CLIENT_IDS: readonly string[] = BUILTINS.map(b => b.clientId);
export const BUILTIN_CLIENTS: readonly OAuthClient[] = BUILTINS.map(({ clientId, name }) => ({
  clientId, name, redirectUris: ["http://127.0.0.1/callback", "http://[::1]/callback"], scopes: [...OAUTH_SCOPES], tokenEndpointAuthMethod: "none", allowRefresh: true,
}));
// `grayboard login` (#928 D8): its own constant, not a BUILTINS row, which would get both scopes, refresh and the
// generic source key. Public, the built-ins' loopback redirects, PKCE, no refresh, exactly the login scope, no
// source key and no harness. Operator config can't reuse its ID.
export const CLI_CLIENT_ID = "grayboard-cli";
export const CLI_CLIENT: OAuthClient = {
  clientId: CLI_CLIENT_ID, name: "Grayboard for the CLI", redirectUris: ["http://127.0.0.1/callback", "http://[::1]/callback"],
  scopes: [LOGIN_SCOPE], tokenEndpointAuthMethod: "none", allowRefresh: false,
};
// The OAuth clients only a grayboard release uses (#1735): one of them sending no Grayboard-Release is a release from
// before the header, below every client floor (src/server/client_gate.ts).
export const FIRST_PARTY_CLIENT_IDS: ReadonlySet<string> = new Set([CLI_CLIENT_ID, ...BUILTIN_CLIENT_IDS]);
// The admin dashboard's sign-in (#1651 D4): a public PKCE client whose one scope reads the GET /api/admin/ dashboard
// routes and nothing else. Like LOGIN_SCOPE, ADMIN_SCOPE is never a member of OAUTH_SCOPES, so no other client can ask
// for it and no MCP route accepts it. Its one redirect is this server's own /admin/callback, which needs the issuer, so
// the server builds the client (adminClient); operator config can't reuse its ID. No refresh: its access token and
// its grant both last ADMIN_TOKEN_TTL, and the page signs in again after.
export const ADMIN_SCOPE = "grayboard:admin";
export const ADMIN_CLIENT_ID = "grayboard-admin";
export const ADMIN_TOKEN_TTL = 60 * 60_000;
export const adminClient = (issuer: string): OAuthClient => ({
  clientId: ADMIN_CLIENT_ID, name: "Grayboard admin dashboard", redirectUris: [issuer + "/admin/callback"],
  scopes: [ADMIN_SCOPE], tokenEndpointAuthMethod: "none", allowRefresh: false, tokenTtl: ADMIN_TOKEN_TTL, exactRedirect: true,
});
// Whether the current config trusts a client to write (#1683 B): a service credential by its source (#270 D3), which
// the access read carries; OpenCode's client by its ID, as before grants carried the bit; then in resolveClient's
// precedence (src/server/oauth.ts) an ID in the startup map (built-ins, the CLI, the dashboard, operator clients) by
// that entry alone, a built-in or an operator entry with `sessionSource`, else a CIMD ID in
// GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS. A grant is writable only if its own bit is set too, so this lowers an issued grant
// and never raises one.
export function writeTrusted(clientId: string, clients: ReadonlyMap<string, OAuthClient>, cimdWrite: ReadonlySet<string>, source: CredentialSource | null = null): boolean {
  if (source !== null || clientId === OPENCODE_CLIENT) return true;
  const manual = clients.get(clientId);
  if (manual) return builtinHarness.has(clientId) || manual.sessionSource === true;
  return cimdWrite.has(clientId);
}
// The client IDs whose grants were write-capable before grants carried the bit (#1683 B's one-time cutover, frozen): a
// built-in, OpenCode's client, or an operator `sessionSource` client whose ID isn't https: (the parser refused those
// then). Service credentials' grants the store finds by join. Never writeTrusted: a first start that also lists a CIMD
// ID for writes, or adds an https: operator `sessionSource` entry, must raise no grant consented before it.
export const preCapabilityWriteIds = (operator: readonly OAuthClient[]): string[] =>
  [...BUILTIN_CLIENT_IDS, OPENCODE_CLIENT, ...operator.filter(c => c.sessionSource === true && !httpsId(c.clientId)).map(c => c.clientId)];
// Only a writable grant registers sessions; a built-in shows its harness. Any other client shows clientLabel: an
// https: ID (a CIMD write-list ID, whose host the metadata fetch authenticates, or an operator one) its host, and the
// operator parser keeps any other opted-in ID within SESSION_FACT_MAX, so that label is the exact ID (#1700). A service credential's
// opencode source shows opencode. Its generic one names no harness, so its session shows the built-in client its
// MCP client info declares (`declared`, hosted core's wire sends the built-in ID, #1298): a display label that grants
// nothing, bounded to the built-in IDs; any other name, or none, shows the client ID (svc_ and 32 hex digits). No
// other client's declaration is read, so a person's client can't relabel itself.
export const harnessFor = (clientId: string, source: CredentialSource | null = null, declared?: string) =>
  clientId === OPENCODE_CLIENT || source === "opencode" ? "opencode"
    : builtinHarness.get(clientId) ?? (source === "generic" && declared !== undefined ? builtinHarness.get(declared) : undefined) ?? clientLabel(clientId);
// An https: client ID's display label: its host (with any port), which is what names the party behind a metadata
// document; grants, sessions and audit rows keep the full ID. A host past SESSION_FACT_MAX keeps its rightmost labels,
// the registrable domain that owns it, behind "…", so a long host can't push its real owner out of view (#1700).
export function clientLabel(clientId: string): string {
  if (!httpsId(clientId)) return clientId;
  const host = new URL(clientId).host;
  return host.length <= SESSION_FACT_MAX ? host : `…${host.slice(host.length - SESSION_FACT_MAX + 1)}`;
}
const httpsId = (id: string) => { try { return new URL(id).protocol === "https:"; } catch { return false; } };

const unsafe = /[\x00-\x20\x7f\\]/;
export const isLoopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);

function safeURL(raw: string, loopbackPort = false): URL {
  if (typeof raw !== "string" || raw.length > 2048 || unsafe.test(raw) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)) throw new Error("invalid OAuth URL");
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("invalid OAuth URL"); }
  const comparable = loopbackPort ? raw.replace(/^(http:\/\/(?:127\.0\.0\.1|\[::1\])):80(?=\/)/, "$1") : raw;
  if (u.username || u.password || raw.includes("#") || u.href !== comparable) throw new Error("OAuth URLs must be canonical and have no credentials or fragment");
  return u;
}

export function oauthPublicUrl(raw: string, devAuth: boolean): string {
  // Preserve an explicitly configured default port in the issuer identifier.
  const normalizedPort = raw.replace(/^(https:\/\/[^/]+):443(?=\/|$)/, "$1").replace(/^(http:\/\/[^/]+):80(?=\/|$)/, "$1");
  const base = normalizedPort.replace(/\/$/, "");
  // `new URL` keeps an empty query out of `u.search`, so a bare `?` would ride into an issuer no client can match (#1338).
  if (base.includes("?")) throw new Error("GRAYBOARD_PUBLIC_URL must have no query, not even a bare ?");
  const u = safeURL(base + (new URL(base).pathname === "/" ? "/" : ""));
  if (u.search || (u.protocol !== "https:" && !(devAuth && u.protocol === "http:" && isLoopback(u.hostname)))) throw new Error("OAuth issuer requires HTTPS (or explicit loopback dev auth)");
  if (/%|\/\//.test(u.pathname)) throw new Error("invalid OAuth issuer path");
  return raw.replace(/\/$/, "");
}

export function validateRedirect(raw: string): URL {
  const u = safeURL(raw, true);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) throw new Error("OAuth redirect requires HTTPS or loopback HTTP");
  if (/%(?:2f|5c|2e)/i.test(u.pathname)) throw new Error("ambiguous OAuth redirect path");
  const q = u.searchParams;
  for (const key of ["code", "state", "iss", "error", "error_description", "access_token", "client_secret"]) if (q.has(key)) throw new Error("reserved OAuth redirect parameter");
  return u;
}

export function matchesRedirect(client: OAuthClient, raw: string): boolean {
  let actual: URL;
  try { actual = validateRedirect(raw); } catch { return false; }
  return client.redirectUris.some(registered => {
    if (registered === raw) return true;
    if (client.exactRedirect) return false;
    const expected = new URL(registered);
    if (expected.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(expected.hostname)) return false;
    // RFC 8252's port exception does not permit hostname, path, or query aliases.
    return actual.protocol === expected.protocol && actual.hostname === expected.hostname &&
      actual.pathname === expected.pathname && actual.search === expected.search;
  });
}

// GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS (#1683 B): metadata-document client IDs whose new grants are write-capable. Unset
// or blank lists none. Each must be in the CIMD allowlist (`cimd`) and not an operator client's ID (the startup map
// wins over CIMD, so the entry would never apply). Any length: peer_list shows its host (clientLabel), not the ID (#1700).
export function parseCimdWriteClients(raw: string | undefined, cimd: readonly string[], operator: readonly OAuthClient[]): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const ids = raw.split(",").map(s => s.trim());
  for (const id of ids) {
    if (!cimd.includes(id)) throw new Error(`GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS entry ${JSON.stringify(id)} is not in GRAYBOARD_OAUTH_CIMD_CLIENTS (unset allows ${OPENCODE_CLIENT} only)`);
    if (operator.some(c => c.clientId === id)) throw new Error(`GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS entry ${id} is also a GRAYBOARD_OAUTH_CLIENTS entry, which decides for it; set sessionSource there instead`);
  }
  if (new Set(ids).size !== ids.length) throw new Error("duplicate GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS entry");
  return ids;
}

export function parseOAuthClients(raw: string | undefined): OAuthClient[] {
  let value: unknown;
  try { value = raw === undefined ? [] : JSON.parse(raw); } catch { throw new Error("invalid OAuth client configuration"); }
  if (!Array.isArray(value) || value.length > 100) throw new Error("invalid OAuth client configuration");
  const ids = new Set<string>();
  return value.map((c: unknown) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("invalid OAuth client configuration");
    const v = c as Record<string, unknown>;
    if (Object.keys(v).some(k => !["clientId", "name", "redirectUris", "scopes", "tokenEndpointAuthMethod", "clientSecretHash", "allowRefresh", "sessionSource"].includes(k)) ||
      typeof v.clientId !== "string" || !/^[\x21-\x7e]{1,512}$/.test(v.clientId) || ids.has(v.clientId) ||
      typeof v.name !== "string" || !v.name.trim() || v.name.length > 200 || /[\x00-\x1f\x7f]/.test(v.name) ||
      !Array.isArray(v.redirectUris) || !v.redirectUris.length || v.redirectUris.length > 16 ||
      !Array.isArray(v.scopes) || !v.scopes.length || v.scopes.some(s => !(OAUTH_SCOPES as readonly unknown[]).includes(s)) ||
      new Set(v.scopes).size !== v.scopes.length ||
      !["none", "client_secret_basic"].includes(String(v.tokenEndpointAuthMethod)) ||
      (v.allowRefresh !== undefined && typeof v.allowRefresh !== "boolean") ||
      (v.sessionSource !== undefined && typeof v.sessionSource !== "boolean")) throw new Error("invalid OAuth client configuration");
    if (builtinHarness.has(v.clientId)) throw new Error(`OAuth client ID ${v.clientId} is reserved for a built-in client; rename that GRAYBOARD_OAUTH_CLIENTS entry`);
    if (v.clientId === CLI_CLIENT_ID) throw new Error(`OAuth client ID ${v.clientId} is reserved for the CLI's client; rename that GRAYBOARD_OAUTH_CLIENTS entry`);
    if (v.clientId === ADMIN_CLIENT_ID) throw new Error(`OAuth client ID ${v.clientId} is reserved for the admin dashboard's client; rename that GRAYBOARD_OAUTH_CLIENTS entry`);
    // The startup map wins over the store, so a configured svc_ ID would shadow a service's credential (#270 D2).
    if (isServiceClientId(v.clientId)) throw new Error(`OAuth client ID ${v.clientId} is under the prefix ${SERVICE_CLIENT_PREFIX}, reserved for service credentials; rename that GRAYBOARD_OAUTH_CLIENTS entry`);
    // peer_list shows an opted-in client's ID as its sessions' harness, an https: one's host (clientLabel); a longer ID would be cut.
    if (v.sessionSource === true && !httpsId(v.clientId) && v.clientId.length > SESSION_FACT_MAX) throw new Error(`sessionSource needs a client ID of at most ${SESSION_FACT_MAX} characters`);
    if (v.tokenEndpointAuthMethod === "none" ? v.clientSecretHash !== undefined :
      typeof v.clientSecretHash !== "string" || !/^[a-f0-9]{64}$/.test(v.clientSecretHash)) throw new Error("invalid OAuth client authentication configuration");
    for (const uri of v.redirectUris) validateRedirect(uri);
    if (new Set(v.redirectUris).size !== v.redirectUris.length) throw new Error("duplicate OAuth redirect");
    ids.add(v.clientId);
    return { clientId: v.clientId, name: v.name, redirectUris: [...v.redirectUris], scopes: [...v.scopes].sort(),
      tokenEndpointAuthMethod: v.tokenEndpointAuthMethod, ...(v.clientSecretHash ? { clientSecretHash: v.clientSecretHash } : {}),
      allowRefresh: v.allowRefresh === true, sessionSource: v.sessionSource === true } as OAuthClient;
  });
}
