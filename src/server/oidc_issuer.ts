// An OpenID Connect issuer as a relying party sees it: its discovery document and its signing keys. The sign-in
// provider (idp_oidc.ts, #928) and workload federation (federation.ts, #1691 §6b) both verify tokens through one.
// Discovery is lazy and cached, never fetched at construction; every fetch refuses redirects, times out and bounds
// the body; JWKS is jose's, with each verification capped by an overall deadline. The issuer URL comes from server
// configuration only, never from a request.
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey, type JWTVerifyOptions } from "jose";
import { LOOPBACK } from "../shared/endpoint.ts";
import { cappedBody } from "../shared/capped_body.ts";

export type OidcIssuerOptions = {
  issuer: string;                     // exact: discovery's and every token's `iss` must equal it
  label: string;                      // names the issuer in errors
  // Tests only: loopback http: endpoints, jose's JWKS cooldown, the verification deadline, the discovery clock.
  allowLoopbackHttp?: boolean;
  cooldownDuration?: number;
  verifyDeadlineMs?: number;
  now?: () => number;
};

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY = 256 * 1024;
const DISCOVERY_TTL_MS = 60 * 60_000;
const DISCOVERY_RETRY_MS = 30_000;
const VERIFY_DEADLINE_MS = 10_000;
// Asymmetric only: never `none`, never HS* (an HS256 token keyed by a shared secret is the classic confusion).
export const ASYMMETRIC = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
// jose error codes that mean the token failed a check, as opposed to the key set failing to load.
const TOKEN_CODES = /^(ERR_JW[ST]_|ERR_JWKS_(NO|MULTIPLE)_MATCHING_KEY|ERR_JOSE_ALG_NOT_ALLOWED$|ERR_JOSE_NOT_SUPPORTED$)/;

// A refusal's class says which stage failed, since the AS's failure log keeps only the class (errorDiagnostic): the
// issuer's discovery, one of its endpoints, its signing keys (JWKS fetch or the verification deadline), or the
// identity itself (a token or claim that failed a check).
export class OidcError extends Error {}
export class OidcDiscoveryError extends OidcError { override name = "OidcDiscoveryError"; }
export class OidcEndpointError extends OidcError { override name = "OidcEndpointError"; }
export class OidcKeysError extends OidcError { override name = "OidcKeysError"; }
export class OidcIdentityError extends OidcError { override name = "OidcIdentityError"; }
export type OidcErrorClass = new (message: string, options?: ErrorOptions) => OidcError;

export type Discovered = { doc: Record<string, unknown>; jwksUri: string; algorithms: string[] };

export type OidcIssuer<D> = {
  // An https: (or permitted loopback http:) endpoint the discovery document names, or OidcDiscoveryError.
  endpoint(raw: unknown, what: string): URL;
  // A bounded JSON request to one of the issuer's endpoints, refused with `Refusal`'s class.
  json(url: URL, init: RequestInit, what: string, Refusal: OidcErrorClass): Promise<Record<string, unknown>>;
  // The discovery document, checked by `accept`, cached an hour; a failure is retried after 30 s.
  discovery(): Promise<D & Discovered>;
  // A signed token's claims, verified against the issuer's keys within the deadline; a keys failure, as discovery's,
  // is rethrown for 30 s. `options.issuer` is the issuer's.
  verify(token: string, d: Discovered, options: Omit<JWTVerifyOptions, "issuer">): Promise<JWTPayload>;
};

// `accept` checks the document beyond what every relying party needs (issuer, jwks_uri, an asymmetric algorithm, every
// endpoint https) and returns the caller's view of it, throwing OidcDiscoveryError to refuse it.
export function oidcIssuer<D>(o: OidcIssuerOptions, accept: (doc: Record<string, unknown>, endpoint: (raw: unknown, what: string) => URL) => D): OidcIssuer<D> {
  const now = o.now ?? Date.now;
  const deadline = o.verifyDeadlineMs ?? VERIFY_DEADLINE_MS;

  const endpoint = (raw: unknown, what: string): URL => {
    let u: URL;
    try { u = new URL(raw as string); } catch { throw new OidcDiscoveryError(`${o.label} discovery: ${what} is not a URL`); }
    if (typeof raw !== "string" || !(u.protocol === "https:" || (o.allowLoopbackHttp && u.protocol === "http:" && LOOPBACK.has(u.hostname))))
      throw new OidcDiscoveryError(`${o.label} discovery: ${what} must be https`);
    return u;
  };

  // The issuer's own requests: no redirects, a 10 s deadline (headers and body), a bounded body, JSON.
  async function json(url: URL, init: RequestInit, what: string, Refusal: OidcErrorClass): Promise<Record<string, unknown>> {
    let res: Response, body: Uint8Array | null;
    try {
      res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      body = await cappedBody(res, MAX_BODY);
    } catch (error) { throw new Refusal(`${o.label} ${what} request failed`, { cause: error }); }
    if (body === null) throw new Refusal(`${o.label} ${what}: response over ${MAX_BODY} bytes`);
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch { parsed = undefined; }
    if (!res.ok) {
      const error = parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string" ? `: ${(parsed as { error: string }).error.slice(0, 100)}` : "";
      throw new Refusal(`${o.label} ${what} failed (HTTP ${res.status}${error})`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Refusal(`${o.label} ${what}: not a JSON object`);
    return parsed as Record<string, unknown>;
  }

  let cached: { doc: D & Discovered; until: number } | undefined;
  let failed: { error: unknown; until: number } | undefined;
  let pending: Promise<D & Discovered> | undefined;
  let jwks: { uri: string; get: JWTVerifyGetKey } | undefined;

  async function load(): Promise<D & Discovered> {
    const url = endpoint(`${o.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, "the discovery URL");
    const d = await json(url, { headers: { Accept: "application/json" } }, "discovery", OidcDiscoveryError);
    // Exact, no URL normalizing, as for the AS's own issuer.
    if (d.issuer !== o.issuer) throw new OidcDiscoveryError(`${o.label} discovery names another issuer`);
    for (const [k, v] of Object.entries(d)) if ((k.endsWith("_endpoint") || k === "jwks_uri") && v !== undefined) endpoint(v, k);
    const offered = Array.isArray(d.id_token_signing_alg_values_supported) ? d.id_token_signing_alg_values_supported : [];
    const algorithms = ASYMMETRIC.filter(a => offered.includes(a));
    if (!algorithms.length) throw new OidcDiscoveryError(`${o.label} discovery offers no asymmetric signing algorithm`);
    return { ...accept(d, endpoint), doc: d, jwksUri: endpoint(d.jwks_uri, "jwks_uri").href, algorithms };
  }

  // Concurrent first uses share one fetch.
  function discovery(): Promise<D & Discovered> {
    const t = now();
    if (cached && cached.until > t) return Promise.resolve(cached.doc);
    if (failed && failed.until > t) return Promise.reject(failed.error);
    return pending ??= load().then(
      doc => { cached = { doc, until: now() + DISCOVERY_TTL_MS }; failed = undefined; return doc; },
      error => { failed = { error, until: now() + DISCOVERY_RETRY_MS }; throw error; },
    ).finally(() => { pending = undefined; });
  }

  // One key set per jwks_uri, kept across discovery refreshes so jose's cache and cooldown carry over.
  const keys = (d: Discovered): JWTVerifyGetKey => {
    if (jwks?.uri !== d.jwksUri)
      jwks = { uri: d.jwksUri, get: createRemoteJWKSet(new URL(d.jwksUri), o.cooldownDuration === undefined ? undefined : { cooldownDuration: o.cooldownDuration }) };
    return jwks.get;
  };

  // jwtVerify takes no signal, and jose coalesces JWKS reloads: one stalled JWKS body would hold every verification
  // that needs a reload until it settles. So each verification has its own overall deadline, its timer cleared on
  // every path, and a miss drops that key set: the next verification starts a fresh one rather than waiting on the
  // stalled fetch (one replacement per stall; the orphaned fetch ends at Bun's socket idle timeout).
  // jose stamps no time on a failed JWKS fetch, so it has no cooldown for one: without this, every verification
  // during an outage would refetch, each up to the deadline. A keys failure is kept and rethrown, as discovery's is,
  // for DISCOVERY_RETRY_MS (#1724 item 2).
  let keysFailed: { error: OidcKeysError; until: number } | undefined;

  async function verify(token: string, d: Discovered, options: Omit<JWTVerifyOptions, "issuer">): Promise<JWTPayload> {
    if (keysFailed && keysFailed.until > now()) throw keysFailed.error;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const get = keys(d);
    const verifying = jwtVerify(token, get, { ...options, issuer: o.issuer });
    verifying.catch(() => {});
    try {
      const { payload } = await Promise.race([verifying, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (jwks?.get === get) jwks = undefined;
          reject(new OidcKeysError(`${o.label} token verification exceeded ${deadline} ms`));
        }, deadline);
      })]);
      return payload;
    } catch (error) {
      // jose's: a token that failed a check is the identity; anything else (a JWKS fetch's timeout, status, network
      // error or bad body) is the issuer's keys.
      const code = (error as { code?: unknown }).code;
      const refused = error instanceof OidcError ? error : typeof code === "string" && TOKEN_CODES.test(code)
        ? new OidcIdentityError(`${o.label} token refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        : new OidcKeysError(`${o.label} token refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      if (refused instanceof OidcKeysError) keysFailed = { error: refused, until: now() + DISCOVERY_RETRY_MS };
      throw refused;
    } finally { clearTimeout(timer); }
  }

  return { endpoint, json, discovery, verify };
}
