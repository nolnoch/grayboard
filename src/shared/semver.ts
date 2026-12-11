// Release versions and their order: the CLI's update and plugin pin, the server's client release floor (#1735) and the
// CLI's update notice. Only Bun code compares versions; a client reports its release and the server decides.

// A release version's shape, `X.Y.Z[-pre]` with an optional leading `v`: a release tag or a `package.json` version.
const VERSION = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/**
 * True for a release version: the {@link VERSION} shape, and one Bun's semver parses, so a part past its 64-bit range
 * ("99999999999999999999.0.0") is no release rather than a throw in {@link versionOrder}.
 */
export function isRelease(v: string): boolean {
  if (!VERSION.test(v)) return false;
  try { Bun.semver.order(v.replace(/^v/, ""), "0.0.0"); return true; } catch { return false; }
}

/**
 * Semver order of versions `a` and `b` (negative, zero, positive), so a
 * pre-release sorts before its release ("2.3.1-rc1" < "2.3.1"). Throws on
 * anything that isn't {@link isRelease}, naming it.
 */
export function versionOrder(a: string, b: string): number {
  for (const v of [a, b]) if (!isRelease(v)) throw new Error(`${JSON.stringify(v)} isn't a release version`);
  return Bun.semver.order(a.replace(/^v/, ""), b.replace(/^v/, ""));
}

/** True if version `a` is newer than `b` ("v1.2.0" vs "1.10.0" compares numerically). */
export const newer = (a: string, b: string): boolean => versionOrder(a, b) > 0;

/** True for a version with a pre-release part ("4.1.0-rc1"). */
export const prerelease = (v: string): boolean => isRelease(v) && v.includes("-");

/**
 * True when a client on `mine` should be told to update to the server's `server` (#1735 S3): `mine` is older, and
 * the server's release is no pre-release (`grayboard update` reads releases/latest, which skips pre-releases).
 */
export const behind = (mine: string, server: string): boolean => !prerelease(server) && versionOrder(mine, server) < 0;
