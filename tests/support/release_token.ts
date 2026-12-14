// A built-in client's OAuth access token from a release server's own endpoints (upgrade.test.ts, old_server.test.ts).
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { hashToken } from "../../src/server/auth.ts";
import { OAUTH_TTL } from "../../src/server/oauth-types.ts";
import { HOSTED_CLIENT, HOSTED_SCOPES } from "./hosted_session.ts";
import { Browser, consentForm, submitConsent } from "./oauth_browser.ts";
import type { ServerProcess } from "./server.ts";

// A built-in client's access token from the release server's own OAuth
// endpoints: authorize, consent and the token exchange. The upstream Google
// sign-in can't be stubbed in another process, so the one row written by
// hand is the browser session that sign-in leaves (oauth_browsers, in the
// shape every hosted release writes it). `email` has signed in (dev login),
// so its user exists.
export async function releaseToken(server: ServerProcess, dbPath: string, email: string): Promise<string> {
  const secret = () => randomBytes(32).toString("base64url");
  const session = secret();
  const db = new Database(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const { id } = db.query("SELECT id FROM users WHERE email = ?").get(email) as { id: number };
    const now = Date.now();
    const row = { sessionHash: hashToken(session), userId: id, createdAt: now, expiresAt: now + OAUTH_TTL.browser };
    db.run("INSERT INTO oauth_browsers(hash, user_id, expires_at, data) VALUES (?, ?, ?, ?)", [row.sessionHash, id, row.expiresAt, JSON.stringify(row)]);
  } finally {
    db.close();
  }
  // ServerProcess's public URL: the issuer, and the origin its redirects name.
  const issuer = "http://localhost";
  const browser = new Browser({ cookies: { gb_oauth_session: session }, rewrite: url => url.replace(issuer, server.base) }), request = browser.request.bind(browser);
  const verifier = secret();
  const redirectUri = "http://127.0.0.1:45678/callback";
  const binding = { client_id: HOSTED_CLIENT, redirect_uri: redirectUri, resource: `${issuer}/mcp` };
  const authorize = await request(`${issuer}/oauth/authorize?` + new URLSearchParams({ ...binding, response_type: "code", scope: HOSTED_SCOPES.join(" "), state: secret(),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
  expect(authorize.status, await authorize.clone().text()).toBe(303);
  // Anywhere else (Google's sign-in) means the release refused the hand-written session.
  expect(authorize.headers.get("Location"), "the release didn't accept the hand-written oauth_browsers session").toStartWith(`${issuer}/oauth/consent`);
  const page = await (await request(authorize.headers.get("Location")!)).text();
  const decided = await submitConsent(browser, `${issuer}/oauth/consent`, consentForm(page));
  expect(decided.status, page).toBe(303);
  const code = new URL(decided.headers.get("Location")!).searchParams.get("code")!;
  const token = await fetch(`${server.base}/oauth/token`, { method: "POST", body: new URLSearchParams({ ...binding, grant_type: "authorization_code", code, code_verifier: verifier }) });
  const answer = (await token.json()) as { access_token?: string };
  expect(token.status, JSON.stringify(answer)).toBe(200);
  return answer.access_token!;
}
