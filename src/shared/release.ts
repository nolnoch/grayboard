import pkg from "../../package.json" with { type: "json" };
import { VERSION, versionOrder } from "./semver.ts";

// The client release floor (#1735): the oldest first-party client release this release's server serves. Only a release
// that breaks the wire (principle 12 deletes a route or field outright) raises it; it never exceeds the package version
// (release.test.ts). A server refuses an older client with one 426 answer at its authenticated gate sites
// (src/server/client_gate.ts), and the image job stamps it as the OCI label org.grayboard.min-client-release. A
// first-party client that sends no Grayboard-Release (every release before the header) is refused whatever this says.
// The 4.1.0 bump sets it to 4.1.0 (AGENTS.md Releasing step 1).
export const MIN_CLIENT_RELEASE = "4.0.1";

// This build's release: what a client sends as Grayboard-Release and a server answers as Grayboard-Server-Release.
export const RELEASE: string = pkg.version;

export const RELEASE_HEADER = "Grayboard-Release";
export const SERVER_RELEASE_HEADER = "Grayboard-Server-Release";

/**
 * The floor a server enforces: MIN_CLIENT_RELEASE, or GRAYBOARD_MIN_CLIENT_RELEASE when set, which may only raise it
 * and never past the server's own release (lowering it would send an old client back into a removed route's bare 404;
 * past the server, no client could pass). Throws on anything else, so a bad value fails startup.
 */
export function clientFloor(raw: string | undefined, server = RELEASE): string {
  if (raw === undefined || raw === "") return MIN_CLIENT_RELEASE;
  if (!VERSION.test(raw)) throw new Error(`GRAYBOARD_MIN_CLIENT_RELEASE must be a release version (X.Y.Z), not "${raw}"`);
  const floor = raw.replace(/^v/, "");
  if (versionOrder(floor, MIN_CLIENT_RELEASE) < 0) throw new Error(`GRAYBOARD_MIN_CLIENT_RELEASE can't be below this release's floor ${MIN_CLIENT_RELEASE}`);
  if (versionOrder(floor, server) > 0) throw new Error(`GRAYBOARD_MIN_CLIENT_RELEASE can't be above this server's release ${server}`);
  return floor;
}
