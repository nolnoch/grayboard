// grantWritable (#1683 B): a grant without its bit counts on every lookup but logs once per grant, so a client retrying
// its token can't flood the log.
import { expect, spyOn, test } from "bun:test";
import { grantInvalidCount } from "./metrics.ts";
import { grantWritable } from "./oauth-rules.ts";
import type { OAuthGrant } from "./oauth-types.ts";

test("a grant without its bit is refused and counted on every lookup, logged once", () => {
  const grant = { id: `grant-${crypto.randomUUID()}`, clientId: "native", resource: "https://bus.example.com/mcp", scopes: ["grayboard:tools"], userId: 1, createdAt: 0, expiresAt: 1, revokedAt: null } as unknown as OAuthGrant;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const before = grantInvalidCount("no_write_capable");
    expect([grantWritable(grant), grantWritable(grant), grantWritable(grant)]).toEqual([undefined, undefined, undefined]);
    expect(grantInvalidCount("no_write_capable")).toBe(before + 3);
    expect(log.mock.calls.filter(c => String(c[0]).includes(grant.id))).toHaveLength(1);
    expect(grantWritable({ ...grant, writeCapable: false })).toBe(false);
  } finally { log.mockRestore(); }
});
