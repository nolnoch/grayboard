import { expect, test } from "bun:test";

import { isRelease, newer, prerelease, versionOrder } from "./semver.ts";

test("newer compares release versions in semver order", () => {
  expect(newer("v1.0.1", "1.0.0")).toBe(true);
  expect(newer("v1.10.0", "1.9.3")).toBe(true);
  expect(newer("v1.0.0", "1.0.0")).toBe(false);
  expect(newer("v0.9.0", "1.0.0")).toBe(false);
  // A pre-release sorts before its release, so an rc user updates to the release (#511 audit).
  expect(newer("v2.3.1", "2.3.1-rc1")).toBe(true);
  expect(newer("v2.3.1-rc2", "2.3.1-rc1")).toBe(true);
  expect(newer("v2.3.1-rc1", "2.3.1")).toBe(false);
  // Anything but X.Y.Z[-pre] is refused, not guessed at.
  expect(() => newer("v2", "1.9.9")).toThrow('"v2" isn\'t a release version');
  expect(() => versionOrder("2.3.1", "")).toThrow('"" isn\'t a release version');
});

test("prerelease: only a version with a pre-release part", () => {
  expect(prerelease("4.1.0-rc1")).toBe(true);
  expect(prerelease("v4.1.0")).toBe(false);
  expect(prerelease("not-a-version")).toBe(false);
});

test("isRelease: the release shape that Bun's semver also parses", () => {
  expect(isRelease("4.1.0")).toBe(true);
  expect(isRelease("v4.1.0-rc1")).toBe(true);
  expect(isRelease("18446744073709551615.0.0")).toBe(true);
  expect(isRelease("99999999999999999999.0.0")).toBe(false);
  expect(isRelease("latest")).toBe(false);
  expect(() => versionOrder("99999999999999999999.0.0", "1.0.0")).toThrow("isn't a release version");
});
