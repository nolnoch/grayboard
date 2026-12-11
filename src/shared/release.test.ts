import { expect, test } from "bun:test";

import { clientFloor, MIN_CLIENT_RELEASE, RELEASE } from "./release.ts";
import { versionOrder } from "./semver.ts";

test("the floor never exceeds this release", () => {
  expect(versionOrder(MIN_CLIENT_RELEASE, RELEASE)).toBeLessThanOrEqual(0);
});

test("GRAYBOARD_MIN_CLIENT_RELEASE may only raise the floor, never past the server's release", () => {
  expect(clientFloor(undefined, "9.0.0")).toBe(MIN_CLIENT_RELEASE);
  expect(clientFloor("", "9.0.0")).toBe(MIN_CLIENT_RELEASE);
  expect(clientFloor("v9.0.0", "9.0.0")).toBe("9.0.0");
  expect(() => clientFloor("0.0.1", "9.0.0")).toThrow(`can't be below this release's floor ${MIN_CLIENT_RELEASE}`);
  expect(() => clientFloor("9.0.1", "9.0.0")).toThrow("can't be above this server's release 9.0.0");
  expect(() => clientFloor("latest", "9.0.0")).toThrow('must be a release version (X.Y.Z), not "latest"');
});
