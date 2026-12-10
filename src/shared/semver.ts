// Release versions and their order: the CLI's update and plugin pin, the server's client release floor (#1735) and the
// CLI's update notice. Only Bun code compares versions; a client reports its release and the server decides.

/** A release version, `X.Y.Z[-pre]` with an optional leading `v`: a release tag or a `package.json` version. */
export const VERSION = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

/**
 * Semver order of versions `a` and `b` (negative, zero, positive), so a
 * pre-release sorts before its release ("2.3.1-rc1" < "2.3.1"). Throws on
 * anything that isn't a {@link VERSION}, naming it.
 */
export function versionOrder(a: string, b: string): number {
  for (const v of [a, b]) if (!VERSION.test(v)) throw new Error(`${JSON.stringify(v)} isn't a release version`);
  return Bun.semver.order(a.replace(/^v/, ""), b.replace(/^v/, ""));
}

/** True if version `a` is newer than `b` ("v1.2.0" vs "1.10.0" compares numerically). */
export const newer = (a: string, b: string): boolean => versionOrder(a, b) > 0;

/** True for a version with a pre-release part ("4.1.0-rc1"). */
export const prerelease = (v: string): boolean => VERSION.test(v) && v.includes("-");

/**
 * True when a client on `mine` should be told to update to the server's `server` (#1735 S3): `mine` is older, and
 * the server's release is no pre-release (`grayboard update` reads releases/latest, which skips pre-releases).
 */
export const behind = (mine: string, server: string): boolean => !prerelease(server) && versionOrder(mine, server) < 0;
