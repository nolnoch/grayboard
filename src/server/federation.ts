// Workload federation (#1691 §6b): a CI platform's signed token (RFC 7523's JWT-bearer assertion) authenticates a
// service credential that holds a matching rule, in place of a secret. The issuers are operator configuration
// (GRAYBOARD_FEDERATION_ISSUERS), never a request's or the admin API's: a rule only narrows one of them. Discovery, keys
// and the signature are oidc_issuer.ts's, one issuer object per configured URL, so each keeps its own cached discovery
// and JWKS. The assertion itself is never stored or logged; the mint spends its jti (the store's replay guard).
import { decodeJwt, type JWTPayload } from "jose";
import { LOOPBACK } from "../shared/endpoint.ts";
import { OidcDiscoveryError, OidcIdentityError, OidcKeysError, oidcIssuer, type OidcIssuer } from "./oidc_issuer.ts";
import { ASSERTION_SKEW_SECONDS, federationText } from "./oauth-rules.ts";
import type { AssertionRefusal, FederationRule, ServiceMintMethod } from "./oauth-types.ts";

export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
// The algorithms a workload token may be signed with, before discovery narrows them: GitHub Actions and GitLab sign
// RS256; ES256 for issuers that use EC keys. Never `none`, never HS*.
const ALGORITHMS = ["RS256", "ES256"];

export type FederationOptions = {
  issuers: readonly string[];        // exact URLs, as configured
  audience: string;                  // the AS's issuer URL: every assertion's `aud`
  maxAssertionSeconds: number;       // an assertion's exp - iat, at most
  now?: () => number;
  // Tests only: jose's JWKS cooldown and the verification deadline.
  cooldownDuration?: number;
  verifyDeadlineMs?: number;
};

// Why an assertion was refused, for oauth.assertion_refused: a fixed vocabulary, never the token's text. `iss` is
// the assertion's issuer only when it is a configured one, so an attacker's string never reaches the audit log.
export type FederationRefusal = { reason: AssertionRefusal; iss: string | null };
// A configured issuer's discovery or keys couldn't be read: the caller answers 503, uncharged. `iss` is that
// configured issuer, for the refusal's audit row.
export class FederationUnavailable extends Error {
  override name = "FederationUnavailable";
  constructor(readonly iss: string, options: ErrorOptions) { super(`federation issuer ${iss} is unavailable`, options); }
}

export type Federation = {
  // The mint method a verified assertion and the matching live rule give, or the refusal. Throws
  // FederationUnavailable when the issuer's discovery or keys are unreachable.
  verify(assertion: string, rules: readonly FederationRule[]): Promise<{ method: Extract<ServiceMintMethod, { federation: unknown }> } | FederationRefusal>;
};

const loopbackHttp = (issuer: string) => { const u = new URL(issuer); return u.protocol === "http:" && LOOPBACK.has(u.hostname); };

export function createFederation(o: FederationOptions): Federation {
  const now = o.now ?? Date.now;
  const issuers = new Map<string, OidcIssuer<object>>(o.issuers.map(issuer => [issuer, oidcIssuer({
    issuer, label: `federation issuer ${issuer}`, allowLoopbackHttp: loopbackHttp(issuer), now,
    ...(o.cooldownDuration === undefined ? {} : { cooldownDuration: o.cooldownDuration }),
    ...(o.verifyDeadlineMs === undefined ? {} : { verifyDeadlineMs: o.verifyDeadlineMs }),
  }, () => ({}))]));

  async function verify(assertion: string, rules: readonly FederationRule[]): ReturnType<Federation["verify"]> {
    // The unverified iss picks the issuer object, whose verification then requires that same iss exactly.
    let peek: JWTPayload;
    try { peek = decodeJwt(assertion); } catch { return { reason: "malformed", iss: null }; }
    const iss = typeof peek.iss === "string" && issuers.has(peek.iss) ? peek.iss : null;
    if (iss === null) return { reason: "issuer_not_configured", iss: null };
    // No live rule names this issuer: refused before any network read, so a credential without rules costs nothing.
    const candidates = rules.filter(r => r.issuer === iss);
    if (!candidates.length) return { reason: "no_rule", iss };
    const idp = issuers.get(iss)!;
    let claims: JWTPayload;
    try {
      const d = await idp.discovery();
      const algorithms = ALGORITHMS.filter(a => d.algorithms.includes(a));
      if (!algorithms.length) return { reason: "algorithm", iss };
      claims = await idp.verify(assertion, d, {
        audience: o.audience, algorithms, requiredClaims: ["exp", "iat", "sub", "jti"], clockTolerance: ASSERTION_SKEW_SECONDS, maxTokenAge: o.maxAssertionSeconds,
        currentDate: new Date(now()),
      });
    } catch (error) {
      if (error instanceof OidcDiscoveryError || error instanceof OidcKeysError) throw new FederationUnavailable(iss, { cause: error });
      if (error instanceof OidcIdentityError) return { reason: joseReason(error.cause), iss };
      throw error;
    }
    // jose accepts an audience array that contains ours; a token minted for several parties is refused here.
    if (claims.aud !== o.audience) return { reason: "claim_aud", iss };
    if (typeof claims.exp !== "number" || typeof claims.iat !== "number" || claims.exp - claims.iat > o.maxAssertionSeconds) return { reason: "lifetime", iss };
    if (!federationText(claims.sub, 1024) || !federationText(claims.jti, 256)) return { reason: "claim_shape", iss };
    // Rules are in id order (the store's); the first whose subject and every claim match exactly is the one minted with.
    const rule = candidates.find(r => r.subject === claims.sub && Object.entries(r.claims).every(([k, v]) => claims[k] === v));
    if (!rule) return { reason: "no_match", iss };
    return { method: { federation: { id: rule.id, iss, sub: claims.sub as string, jti: claims.jti as string, exp: claims.exp * 1000, claims: rule.claims } } };
  }
  return { verify };
}

// jose's refusal as a reason: the claim that failed (claim_exp, claim_aud…), or the error's code (signature,
// algorithm, …). jose's codes and claim names are a closed set, so the vocabulary stays bounded.
const JOSE_CLAIMS: Record<string, AssertionRefusal> = { iss: "claim_iss", aud: "claim_aud", sub: "claim_sub", iat: "claim_iat", nbf: "claim_nbf", exp: "claim_exp", jti: "claim_jti", typ: "claim_typ" };
function joseReason(cause: unknown): AssertionRefusal {
  const c = cause as { code?: unknown; claim?: unknown } | undefined;
  if (c?.code === "ERR_JWT_EXPIRED") return "expired";
  if (c?.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" && typeof c.claim === "string" && Object.hasOwn(JOSE_CLAIMS, c.claim)) return JOSE_CLAIMS[c.claim]!;
  if (c?.code === "ERR_JOSE_ALG_NOT_ALLOWED" || c?.code === "ERR_JOSE_NOT_SUPPORTED") return "algorithm";
  if (c?.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") return "signature";
  if (c?.code === "ERR_JWKS_NO_MATCHING_KEY" || c?.code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") return "key";
  return "invalid";
}
