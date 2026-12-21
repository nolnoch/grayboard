import { FIRST_PARTY_CLIENT_IDS } from "./oauth-config.ts";
import { countRefusal } from "./metrics.ts";
import { RateLimiter } from "./rate_limit.ts";
import { writeAudit } from "./audit.ts";
import type { Repo } from "./db.ts";
import { RELEASE } from "../shared/release.ts";
import { RELEASE_HEADER, SERVER_RELEASE_HEADER } from "../shared/http.ts";
import { behind, isRelease, versionOrder } from "../shared/semver.ts";

// The client release floor (#1735, docs/server-client-releases.md): one answer for a first-party client too old for this server,
// at the three points a request is authenticated (handleHttp after requireAuth, mcp.fetch and the attachment route
// after oauth.authenticate), so OAuth, discovery, sign-in, /healthz and the admin page never meet it and a bad token
// gets its 401 first. The floor is a UX mechanism, not an authorization control: the header is self-asserted.

// Who a gated request authenticated as: a CLI session token (/api), or an OAuth grant (MCP and attachments).
export type GateCaller = { userId: number } & (
  | { kind: "session"; id: number; email: string; service: boolean }
  | { kind: "grant"; id: string; clientId: string; email: string });
export type GateSurface = "api" | "mcp";

// Longer than any release version; a header past it is refused unparsed.
const MAX_HEADER = 64;
// A refusal streak ends ten minutes after its last refusal (one token's refill), writing client.refusal_ended.
const STREAK_IDLE_SECONDS = 600;
const STREAK_KEYS = 4096;

/** The release a gated request declared: null with no header, "unparsable" for one that isn't a release version. */
export function declaredRelease(req: Request): string | null {
  const raw = req.headers.get(RELEASE_HEADER);
  if (raw === null) return null;
  return raw.length <= MAX_HEADER && isRelease(raw) ? raw.replace(/^v/, "") : "unparsable";
}

// The first release that sends Grayboard-Release: a first-party client without it is older.
const FIRST_DECLARING_RELEASE = "4.1.0";

export function outdatedMessage(declared: string | null, floor: string): string {
  const which = declared === null ? `before ${FIRST_DECLARING_RELEASE}` : declared === "unparsable" ? "(an unreadable release)" : declared;
  return `grayboard ${which} is older than this server supports (≥ ${floor}): update it (CLI, Claude Code plugin and adapters: run \`grayboard update\`)`;
}

// A client behind the server's release (#1735 S3): the release it declared and the server's.
export type ClientBehind = { mine: string; server: string };

/** The request's declared release when it is behind `server`: none with no header or an unreadable one, and none
 * from a pre-release server (`grayboard update` reads releases/latest, which skips pre-releases). */
export function behindRelease(req: Request, server = RELEASE): ClientBehind | undefined {
  const declared = declaredRelease(req);
  return declared === null || declared === "unparsable" || !behind(declared, server) ? undefined : { mine: declared, server };
}

/** The hosted update notice: it rides bind and whoami results only, never standing text. */
export const updateNotice = (b: ClientBehind): string => `grayboard ${b.server} is available (this client runs ${b.mine}): ask your user to update it`;

// A streak key's last segment is the stored release (a release version or "unparsable", never ":"), or "none".
function streakRelease(key: string): string | null {
  const release = key.slice(key.lastIndexOf(":") + 1);
  return release === "none" ? null : release;
}

export type ClientGate = ReturnType<typeof createClientGate>;

export function createClientGate(repo: Repo, opts: { floor: string; release?: string; now?: () => number; onAccepted?: (caller: GateCaller, release: string | null) => void; streakKeys?: number }) {
  const server = opts.release ?? RELEASE;
  // One streak per (credential, declared release): its first refusal writes client.refused, its end client.refusal_ended
  // with the count. Past STREAK_KEYS live streaks a refusal is still answered and counted, but writes no row.
  const streaks = new RateLimiter({ burst: 1, perSec: 1 / STREAK_IDLE_SECONDS }, {
    start: (key, { email, ...detail }) => writeAudit(repo, repo.read, "client.refused", typeof email === "string" ? email : null, key, detail),
    end: (key, refused) => writeAudit(repo, repo.read, "client.refusal_ended", null, key, { release: streakRelease(key), refused }),
    full: (size, uncharged) => {
      console.error(`[grayboard] client release floor is tracking ${size} refusal streaks, its cap; ${uncharged} refusals of new streaks wrote no row`);
      writeAudit(repo, repo.read, "client.refusal_full", null, null, { tracked: size, uncharged });
    },
  }, opts.now, opts.streakKeys ?? STREAK_KEYS);

  function refuse(req: Request, caller: GateCaller, surface: GateSurface, declared: string | null): Response {
    countRefusal("client_outdated");
    const key = `client:${caller.kind}:${caller.id}:${declared ?? "none"}`;
    const ctx = { email: caller.email, release: declared, min_release: opts.floor, client_id: caller.kind === "grant" ? caller.clientId : null, route: new URL(req.url).pathname.slice(0, 120) };
    streaks.spend(key, ctx);
    streaks.check(key, ctx);
    const message = outdatedMessage(declared, opts.floor);
    const headers = { "Cache-Control": "no-store", [SERVER_RELEASE_HEADER]: server };
    const data = { code: "client_outdated", min_release: opts.floor, server_release: server };
    // The MCP form names no request id: the gate runs before the body is read, as the capacity refusals do. Its message
    // comes before data, inside the first 512 characters a released hosted-core shows of a refused body.
    if (surface === "mcp") return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message, data } }, { status: 426, headers });
    return Response.json({ code: "client_outdated", message, min_release: opts.floor, server_release: server }, { status: 426, headers });
  }

  return {
    floor: opts.floor,
    /** The 426 for a request below the floor, else null (onAccepted sees the admitted request). */
    check(req: Request, caller: GateCaller, surface: GateSurface): Response | null {
      const declared = declaredRelease(req);
      if (declared === null) {
        // Only a grayboard release authenticates as a person's CLI session or a first-party OAuth client; one of them
        // sending no header predates it. Any other client without the header is not judged, so generic MCP clients keep working.
        const firstParty = caller.kind === "session" ? !caller.service : FIRST_PARTY_CLIENT_IDS.has(caller.clientId);
        if (firstParty) return refuse(req, caller, surface, null);
      } else if (declared === "unparsable" || versionOrder(declared, opts.floor) < 0) return refuse(req, caller, surface, declared);
      opts.onAccepted?.(caller, declared);
      return null;
    },
    sweep() { streaks.sweep(); },
  };
}
