import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { HTTP_TIMEOUT_MS, RELEASE_HEADER, SERVER_RELEASE_HEADER, describeFetchError, transferTimeoutMs } from "../shared/http.ts";
import { RELEASE } from "../shared/release.ts";

export type Credentials = { session_token: string; server: string; user_email: string };

export function credentialsPath(env = process.env): string {
  return env.GRAYBOARD_CREDENTIALS ?? join(homedir(), ".grayboard", "credentials");
}

/**
 * Whether this machine is signed in to a server (a credentials file exists), which the server-mode
 * commands (`claim`, `claims`, `team`…) use. A signed-out credentials file still counts as server
 * mode, so they fail with "run grayboard login" instead of quietly moving you to a different bus.
 * `grayboard mcp` ignores it and is always local (#282).
 */
export function busMode(env = process.env): "local" | "server" {
  if (env.GRAYBOARD_TOKEN) return "server";
  return existsSync(credentialsPath(env)) ? "server" : "local";
}

let warnedMode = false;

export function loadCredentials(): Credentials | null {
  const credPath = credentialsPath();
  if (!existsSync(credPath)) return null;
  // A file another user can read leaks the session token (#88). Writes set
  // 0600; one made before that, or by hand, gets a warning, once per process.
  try {
    const mode = statSync(credPath).mode & 0o777;
    if (mode & 0o077 && !warnedMode) {
      warnedMode = true;
      console.error(`[grayboard] ${credPath} is readable by other users (mode ${mode.toString(8).padStart(4, "0")}); run: chmod 600 ${credPath}`);
    }
  } catch {}
  try {
    return JSON.parse(readFileSync(credPath, "utf8")) as Credentials;
  } catch {
    return null;
  }
}

/** What to tell someone whose token the server refused (401). envToken: it came from GRAYBOARD_TOKEN (MCP only). */
export function signInHint(server: string | undefined, envToken = false): string {
  const at = server ? ` at ${server}` : "";
  if (envToken) return `the server${at} refused GRAYBOARD_TOKEN; set a valid one or unset it`;
  return `your sign-in isn't valid on ${server ?? "the server"} (signed out, expired, revoked, or the server's database was reset). ` +
    `Run: grayboard login${server ? ` --server ${server}` : ""}`;
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string | null = null,
  ) {}

  // The release the server last answered with (Grayboard-Server-Release, #1735), for the update notice.
  serverRelease: string | null = null;

  // Every request has a deadline (ms), which covers reading the answer too, and names this client's release
  // (Grayboard-Release, #1735): a server refuses a CLI session request without it.
  private async request(path: string, options: RequestInit, ms: number): Promise<Response> {
    const signal = AbortSignal.timeout(ms);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...options, headers: { ...(options.headers as Record<string, string> | undefined), [RELEASE_HEADER]: RELEASE }, signal });
    } catch (e) {
      throw new Error(`grayboard server at ${this.baseUrl}: ${describeFetchError(e, ms)}`);
    }
    this.serverRelease = res.headers.get(SERVER_RELEASE_HEADER) ?? this.serverRelease;
    if (!res.ok) throw await apiError(res);
    return res;
  }

  private async fetch(path: string, options: RequestInit = {}, ms = HTTP_TIMEOUT_MS): Promise<unknown> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
    const res = await this.request(path, {
      ...options,
      headers: { ...headers, ...(options.headers as Record<string, string> | undefined ?? {}) },
    }, ms);
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw new Error(`grayboard server at ${this.baseUrl}: ${describeFetchError(e, ms)}`);
    }
    try { return JSON.parse(text); } catch { return {}; }
  }

  get(path: string)                  { return this.fetch(path); }
  post(path: string, body?: unknown) { return this.fetch(path, { method: "POST",  body: body !== undefined ? JSON.stringify(body) : undefined }); }
  del(path: string)                  { return this.fetch(path, { method: "DELETE" }); }
  // A raw body (an attachment upload); the answer is JSON.
  upload(path: string, data: Uint8Array) {
    return this.fetch(path, { method: "POST", body: new Uint8Array(data), headers: { "Content-Type": "application/octet-stream" } }, transferTimeoutMs(data.length));
  }

  // A raw answer (an attachment download) of at most `maxBytes`, read in full.
  async download(path: string, maxBytes: number): Promise<{ res: Response; data: Uint8Array }> {
    const ms = transferTimeoutMs(maxBytes);
    const res = await this.request(path, { headers: this.token ? { Authorization: `Bearer ${this.token}` } : {} }, ms);
    try {
      return { res, data: new Uint8Array(await res.arrayBuffer()) };
    } catch (e) {
      throw new Error(`grayboard server at ${this.baseUrl}: ${describeFetchError(e, ms)}`);
    }
  }
}

async function apiError(res: Response): Promise<ApiError> {
  let body: { code?: string; message?: string } = {};
  try { body = await res.json() as typeof body; } catch { /* not JSON, e.g. a proxy's page */ }
  return new ApiError(body.message ?? `HTTP ${res.status}`, body.code ?? "error", res.status);
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function makeClient(requireAuth = true): ApiClient {
  const creds = loadCredentials();
  const server = process.env.GRAYBOARD_SERVER ?? creds?.server;

  if (!server) {
    console.error("No server configured. Run `grayboard login` first.");
    process.exit(1);
  }
  if (requireAuth && !creds?.session_token) {
    console.error("Not logged in. Run `grayboard login` first.");
    process.exit(1);
  }
  return new ApiClient(server, creds?.session_token ?? null);
}

export function makeUnauthClient(serverUrl: string): ApiClient {
  return new ApiClient(serverUrl);
}
