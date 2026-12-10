// A generic OpenID Connect provider behind the AS (#928, docs/architecture.md §3): Okta and `oidc` (#1418) are its
// configurations. Discovery, keys and verification are oidc_issuer.ts's; this adds the code flow: PKCE S256, the
// token and userinfo endpoints, the nonce and azp, and the email's domain (D5). `exchange` returns only after every
// check held (D1).
import { DomainRefused, type IdentityProvider, type UpstreamIdentity } from "./idp.ts";
import { OidcDiscoveryError, OidcEndpointError, OidcIdentityError, oidcIssuer } from "./oidc_issuer.ts";

export type OidcProviderOptions = {
  id: string;
  label: string;
  issuer: string;                     // exact: discovery's and every ID token's `iss` must equal it
  clientId: string;
  // Absent: a public client (#1418), which authenticates to the token endpoint by PKCE alone and names itself by
  // client_id in the form (RFC 6749 §4.1.3). Present: client_secret_basic.
  clientSecret?: string;
  allowedDomains: readonly string[];  // the email domains this provider may sign in (D5)
  // Tests only: loopback http: endpoints (D6), jose's JWKS cooldown, the verification deadline, the discovery clock.
  allowLoopbackHttp?: boolean;
  cooldownDuration?: number;
  verifyDeadlineMs?: number;
  now?: () => number;
};

// OIDC Core §2: `sub` is at most 255 ASCII characters.
const MAX_SUBJECT = 255;

// RFC 6749 §2.3.1: the client ID and secret are each form-encoded (application/x-www-form-urlencoded) before base64.
const formEncode = (s: string) => new URLSearchParams({ v: s }).toString().slice(2);
export const basicAuthorization = (id: string, secret: string) => `Basic ${Buffer.from(`${formEncode(id)}:${formEncode(secret)}`).toString("base64")}`;

export function oidcProvider(o: OidcProviderOptions): IdentityProvider {
  const domains = o.allowedDomains.map(d => d.toLowerCase());
  if (!domains.length) throw new Error(`${o.id}: allowedDomains is required`);
  const idp = oidcIssuer(o, (d, endpoint) => {
    if (!Array.isArray(d.code_challenge_methods_supported) || !d.code_challenge_methods_supported.includes("S256"))
      throw new OidcDiscoveryError(`${o.label} discovery doesn't offer PKCE S256`);
    return {
      authorization: endpoint(d.authorization_endpoint, "authorization_endpoint"),
      token: endpoint(d.token_endpoint, "token_endpoint"),
      userinfo: d.userinfo_endpoint === undefined ? null : endpoint(d.userinfo_endpoint, "userinfo_endpoint"),
    };
  });
  const { json, discovery } = idp;
  const verify = (idToken: string, d: Parameters<typeof idp.verify>[1]) => idp.verify(idToken, d, {
    audience: o.clientId,
    algorithms: d.algorithms,
    requiredClaims: ["exp", "iat", "sub"],
    clockTolerance: 60,
    maxTokenAge: 600,
  });

  return {
    id: o.id,
    label: o.label,
    issuer: o.issuer,
    // RFC 6749 §4.1.2 and §4.1.2.1, RFC 9207's `iss`, and OIDC Session Management's `session_state`.
    callbackParams: ["code", "state", "iss", "error", "error_description", "error_uri", "session_state"],
    async authorizeUrl({ redirectUri, state, nonce, challenge }) {
      const url = new URL((await discovery()).authorization);
      for (const [k, v] of Object.entries({ client_id: o.clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile",
        state, nonce, code_challenge: challenge, code_challenge_method: "S256" })) url.searchParams.set(k, v);
      return url.href;
    },
    async exchange({ code, verifier, redirectUri, nonce }): Promise<UpstreamIdentity> {
      const d = await discovery();
      const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
      const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
      if (o.clientSecret === undefined) form.set("client_id", o.clientId);
      else headers.Authorization = basicAuthorization(o.clientId, o.clientSecret);
      const tokens = await json(d.token, { method: "POST", headers, body: form }, "token exchange", OidcEndpointError);
      if (typeof tokens.id_token !== "string") throw new OidcEndpointError(`${o.label} token response has no id_token`);
      const claims = await verify(tokens.id_token, d);
      // Google's azp rules (verifyGoogleIdToken): a present azp is the client; several audiences need it.
      if ((claims.azp !== undefined && claims.azp !== o.clientId) || (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== o.clientId))
        throw new OidcIdentityError(`${o.label} ID token's azp is not this client`);
      if (typeof claims.nonce !== "string" || !nonce || claims.nonce !== nonce) throw new OidcIdentityError(`${o.label} ID token nonce mismatch`);
      const subject = claims.sub;
      if (typeof subject !== "string" || !subject || subject.length > MAX_SUBJECT) throw new OidcIdentityError(`${o.label} ID token sub is invalid`);

      // email and email_verified come from one document: the ID token when it has both, else userinfo.
      let source: Record<string, unknown> = claims;
      if (claims.email === undefined || claims.email_verified === undefined) {
        if (!d.userinfo) throw new OidcIdentityError(`${o.label} ID token lacks email claims and discovery has no userinfo_endpoint`);
        if (typeof tokens.access_token !== "string") throw new OidcEndpointError(`${o.label} token response has no access_token`);
        source = await json(d.userinfo, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } }, "userinfo", OidcEndpointError);
        // OIDC Core §5.3.2.
        if (source.sub !== subject) throw new OidcIdentityError(`${o.label} userinfo names another subject`);
      }
      if (typeof source.email !== "string" || !source.email.trim()) throw new OidcIdentityError(`${o.label} sent no email`);
      if (source.email_verified !== true) throw new OidcIdentityError(`${o.label} email is not verified`);
      const email = source.email.toLowerCase();
      const at = email.lastIndexOf("@");
      if (at < 1) throw new OidcIdentityError(`${o.label} sent an invalid email`);
      if (!domains.includes(email.slice(at + 1))) throw new DomainRefused(`account must be from one of ${domains.map(d => `@${d}`).join(", ")}`);
      const name = typeof claims.name === "string" ? claims.name : typeof source.name === "string" ? source.name : null;
      return { issuer: o.issuer, subject, email, displayName: name };
    },
  };
}
