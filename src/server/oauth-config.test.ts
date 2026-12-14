import { expect, test } from "bun:test";
import { BUILTIN_CLIENT_IDS, BUILTIN_CLIENTS, clientLabel, harnessFor, matchesRedirect, oauthPublicUrl, OPENCODE_CLIENT, parseCimdWriteClients, parseOAuthClients, preCapabilityWriteIds, validateRedirect, writeTrusted, type OAuthClient } from "./oauth-config.ts";
const client: OAuthClient = { clientId: "native", name: "Native", redirectUris: ["http://127.0.0.1/callback?fixed=1", "http://[::1]/callback", "https://client.example/callback"], scopes: ["grayboard:tools"], tokenEndpointAuthMethod: "none" };
test("client registration is strict, bounded, hash-only, and opt-in for refresh", () => {
  expect(parseOAuthClients(undefined)).toEqual([]);
  expect(parseOAuthClients(JSON.stringify([client]))[0]?.allowRefresh).toBe(false);
  for (const patch of [{ clientId: "" }, { name: "\n" }, { scopes: ["offline_access"] }, { scopes: [] }, { scopes: ["grayboard:tools", "grayboard:tools"] }, { redirectUris: [] }, { clientSecretHash: "a".repeat(64) }, { tokenEndpointAuthMethod: "client_secret_post" }, { tokenEndpointAuthMethod: "client_secret_basic" }, { allowRefresh: "yes" }, { secret: "raw" }]) {
    expect(() => parseOAuthClients(JSON.stringify([{ ...client, ...patch }]))).toThrow();
  }
  expect(() => parseOAuthClients(JSON.stringify([client, client]))).toThrow();
  expect(parseOAuthClients(JSON.stringify([{ ...client, tokenEndpointAuthMethod: "client_secret_basic", clientSecretHash: "a".repeat(64) }]))).toHaveLength(1);
});
test("sessionSource is an operator boolean opt-in, on any client ID (#1683 B: the grant records its bit)", () => {
  const parsed = (patch: Partial<OAuthClient> | Record<string, unknown>) => parseOAuthClients(JSON.stringify([{ ...client, ...patch }]))[0]!;
  expect(parsed({}).sessionSource).toBe(false);
  expect(parsed({ sessionSource: false }).sessionSource).toBe(false);
  expect(parsed({ sessionSource: true }).sessionSource).toBe(true);
  for (const value of ["yes", 1, null, {}, []]) expect(() => parsed({ sessionSource: value })).toThrow("invalid OAuth client configuration");
  for (const clientId of ["https://client.example/client.json", "http://client.example/client.json"]) expect(parsed({ clientId, sessionSource: true }).sessionSource).toBe(true);
  // peer_list shows the ID as its sessions' harness, so it must fit the stored fact exactly.
  expect(parsed({ clientId: "c".repeat(64), sessionSource: true }).sessionSource).toBe(true);
  expect(() => parsed({ clientId: "c".repeat(65), sessionSource: true })).toThrow("sessionSource needs a client ID of at most 64 characters");
  expect(parsed({ clientId: "c".repeat(65) }).sessionSource).toBe(false);
  // Normalized output parses again (the OAuth server re-parses its configured clients).
  const clients = parseOAuthClients(JSON.stringify(parseOAuthClients(JSON.stringify([{ ...client, sessionSource: true }, { ...client, clientId: "plain" }]))));
  const map = new Map(clients.map(c => [c.clientId, c]));
  const listed = "https://agent.example/client.json";
  expect(["native", "plain", OPENCODE_CLIENT, listed, "https://other.example/client.json", "unregistered"].map(id => writeTrusted(id, map, new Set([listed]))))
    .toEqual([true, false, true, true, false, false]);
  // The startup map decides for an ID it holds: a write-list entry never reaches it (the parser refuses one anyway).
  const shadow = new Map([["https://agent.example/client.json", { ...client, clientId: listed }]]);
  expect(writeTrusted(listed, shadow, new Set([listed]))).toBe(false);
});
test("the CIMD write list must sit inside the CIMD allowlist and outside the operator clients, at any length (#1683 B, #1700)", () => {
  const listed = "https://agent.example/client.json";
  expect([undefined, "", "  "].map(raw => parseCimdWriteClients(raw, [OPENCODE_CLIENT], []))).toEqual([[], [], []]);
  expect(parseCimdWriteClients(` ${listed} `, [OPENCODE_CLIENT, listed], [])).toEqual([listed]);
  expect(() => parseCimdWriteClients(listed, [OPENCODE_CLIENT], [])).toThrow(`GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS entry "${listed}" is not in GRAYBOARD_OAUTH_CIMD_CLIENTS`);
  expect(() => parseCimdWriteClients(listed, [listed], [{ ...client, clientId: listed }])).toThrow("is also a GRAYBOARD_OAUTH_CLIENTS entry");
  expect(() => parseCimdWriteClients(`${listed},${listed}`, [listed], [])).toThrow("duplicate GRAYBOARD_OAUTH_CIMD_WRITE_CLIENTS entry");
  const long = `https://agent.example/${"c".repeat(64)}.json`;
  expect(parseCimdWriteClients(long, [long], [])).toEqual([long]);
});
test("an https: client shows its host, bounded to its rightmost 64 characters; any other ID shows itself (#1700)", () => {
  expect(harnessFor(`https://agent.example:8443/${"c".repeat(80)}/client.json`)).toBe("agent.example:8443");
  const host = `${"a".repeat(40)}.${"b".repeat(40)}.owner.example`;
  expect(clientLabel(`https://${host}/client.json`)).toBe(`…${host.slice(host.length - 63)}`);
  expect(clientLabel(`https://${host}/client.json`)).toHaveLength(64);
  expect(clientLabel(`https://${host}/client.json`).endsWith(".owner.example")).toBe(true);
  // An operator https: ID opted in at any length, and a non-https one still capped where peer_list would cut it.
  expect(parseOAuthClients(JSON.stringify([{ ...client, clientId: `https://agent.example/${"c".repeat(80)}`, sessionSource: true }]))[0]!.sessionSource).toBe(true);
  expect([clientLabel("native"), clientLabel("http://agent.example/client.json"), harnessFor(`svc_${"b".repeat(32)}`)]).toEqual(["native", "http://agent.example/client.json", `svc_${"b".repeat(32)}`]);
});
test("the cutover's write IDs are the rule before grants carried the bit: never an https: operator entry (#1683 B)", () => {
  const ops = parseOAuthClients(JSON.stringify([{ ...client, sessionSource: true }, { ...client, clientId: "plain" }, { ...client, clientId: "https://agent.example/client.json", sessionSource: true }]));
  expect(preCapabilityWriteIds(ops)).toEqual([...BUILTIN_CLIENT_IDS, OPENCODE_CLIENT, "native"]);
});
test("built-in clients are public loopback clients that label their harness", () => {
  expect(BUILTIN_CLIENT_IDS).toEqual(["grayboard-pi", "grayboard-omp", "grayboard-claude-code"]);
  for (const c of BUILTIN_CLIENTS) {
    expect(c).toMatchObject({ tokenEndpointAuthMethod: "none", allowRefresh: true, scopes: ["grayboard:delivery", "grayboard:tools"], redirectUris: ["http://127.0.0.1/callback", "http://[::1]/callback"] });
    expect(c.clientSecretHash).toBeUndefined();
    // The built-in shape is one the operator parser accepts, so nothing about it is special-cased.
    expect(parseOAuthClients(JSON.stringify([{ ...c, clientId: `copy-${c.clientId}` }]))[0]).toMatchObject({ ...c, clientId: `copy-${c.clientId}` });
    for (const uri of ["http://127.0.0.1:49152/callback", "http://[::1]:61000/callback", "http://127.0.0.1/callback"]) expect(matchesRedirect(c, uri)).toBe(true);
    for (const uri of ["http://localhost:49152/callback", "http://127.0.0.1:49152/other", "http://127.0.0.1:49152/callback?x=1", "https://127.0.0.1:49152/callback", "https://client.example/callback", "http://127.0.0.2:49152/callback"]) expect(matchesRedirect(c, uri)).toBe(false);
  }
  // Trusted by their entry in the startup map, which every server builds from BUILTIN_CLIENTS.
  const map = new Map(BUILTIN_CLIENTS.map(c => [c.clientId, c]));
  expect(BUILTIN_CLIENT_IDS.map(id => writeTrusted(id, map, new Set()))).toEqual([true, true, true]);
  expect(BUILTIN_CLIENT_IDS.map(id => harnessFor(id))).toEqual(["pi", "omp", "claude-code"]);
  expect([harnessFor(OPENCODE_CLIENT), harnessFor("native")]).toEqual(["opencode", "native"]);
});
test("an operator client reusing a built-in ID is refused, so that server doesn't start", () => {
  for (const clientId of BUILTIN_CLIENT_IDS) {
    for (const patch of [{}, { sessionSource: true }]) {
      expect(() => parseOAuthClients(JSON.stringify([{ ...client, clientId, ...patch }]))).toThrow(`OAuth client ID ${clientId} is reserved for a built-in client; rename that GRAYBOARD_OAUTH_CLIENTS entry`);
    }
  }
  // Exact IDs only: another spelling is an ordinary operator client.
  expect(parseOAuthClients(JSON.stringify([{ ...client, clientId: "grayboard-pi-fork" }]))).toHaveLength(1);
});

test("an operator client under the svc_ prefix is refused: it would shadow a service credential (#270 D2)", () => {
  for (const clientId of ["svc_", `svc_${"a".repeat(32)}`, "svc_launcher"]) {
    expect(() => parseOAuthClients(JSON.stringify([{ ...client, clientId }]))).toThrow(`OAuth client ID ${clientId} is under the prefix svc_, reserved for service credentials`);
  }
  expect(parseOAuthClients(JSON.stringify([{ ...client, clientId: "svc-launcher" }]))).toHaveLength(1);
});

test("a service credential's source decides its write trust and harness alone (#270 D3)", () => {
  const id = `svc_${"b".repeat(32)}`;
  expect([writeTrusted(id, new Map(), new Set(), "opencode"), writeTrusted(id, new Map(), new Set(), "generic"), writeTrusted(id, new Map(), new Set(), null)]).toEqual([true, true, false]);
  expect([harnessFor(id, "opencode"), harnessFor(id, "generic")]).toEqual(["opencode", id]);
});
test("only a generic source reads a declared built-in client, and a built-in never relabels (#1298)", () => {
  const id = `svc_${"b".repeat(32)}`;
  expect(harnessFor(id, "generic", "grayboard-omp")).toBe("omp");
  expect([harnessFor(id, null, "grayboard-omp"), harnessFor(id, undefined, "grayboard-omp"), harnessFor(id, "opencode", "grayboard-omp")]).toEqual([id, id, "opencode"]);
  expect([harnessFor("operator-broker", null, "grayboard-pi"), harnessFor("grayboard-pi", "generic", "grayboard-omp")]).toEqual(["operator-broker", "pi"]);
  expect([harnessFor(id, "generic", "pi"), harnessFor(id, "generic", "grayboard-opencode"), harnessFor(id, "generic")]).toEqual([id, id, id]);
});
test("redirect matching is exact except a registered loopback HTTP port", () => {
  for (const url of ["http://127.0.0.1:45678/callback?fixed=1", "http://[::1]:45678/callback", "https://client.example/callback"]) expect(matchesRedirect(client, url)).toBe(true);
  for (const url of ["http://localhost:45678/callback", "http://127.0.0.2/callback?fixed=1", "http://127.0.0.1:45678/callback?fixed=2", "http://127.0.0.1:45678/callback/", "https://client.example/callback?x=1", "https://client.example:444/callback", "https://client.example/callback#", "http://2130706433/callback?fixed=1"]) expect(matchesRedirect(client, url)).toBe(false);
  const fixed = { ...client, redirectUris: ["http://localhost:8080/callback", "http://127.0.0.1:8080/callback?fixed=1", "http://[::1]:8080/callback?fixed=1"] };
  for (const uri of ["http://127.0.0.1:8081/callback?fixed=1", "http://[::1]:8081/callback?fixed=1", "http://127.0.0.1/callback?fixed=1", "http://[::1]/callback?fixed=1", "http://127.0.0.1:80/callback?fixed=1", "http://[::1]:80/callback?fixed=1", "http://127.0.0.1:65535/callback?fixed=1", "http://[::1]:1/callback?fixed=1"]) expect(matchesRedirect(fixed, uri)).toBe(true);
  expect(matchesRedirect(fixed, "http://localhost:8081/callback")).toBe(true);
  for (const uri of ["http://127.0.0.2:8081/callback?fixed=1", "http://[::2]:8081/callback?fixed=1", "http://127.0.0.1:8081/other?fixed=1", "http://[::1]:8081/callback?fixed=2", "https://127.0.0.1:8081/callback?fixed=1", "https://[::1]:8081/callback?fixed=1"]) expect(matchesRedirect(fixed, uri)).toBe(false);
  for (const url of ["javascript:alert(1)", "custom://callback/path", "http://remote.example/cb", "https://user@client.example/cb", "https://client.example/cb#fragment", "https://client.example/a/../cb", "https://client.example/%2fcb", "https://client.example/cb?code=x", "https://client.example/cb?x=%0a", "https://client.example\\evil/cb"]) expect(() => validateRedirect(url)).toThrow();
});
test("issuer is fixed and HTTPS, with explicit loopback-only development exemption", () => {
  expect(oauthPublicUrl("https://grayboard.example.com:443/hosted", false)).toBe("https://grayboard.example.com:443/hosted");
  for (const base of ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
    expect(oauthPublicUrl(base, true)).toBe(base);
    expect(() => oauthPublicUrl(base, false)).toThrow();
  }
  for (const base of ["http://remote.example", "https://example.com?x=1", "https://example.com#", "https://user@example.com", "https://example.com/a/../b", "https://example.com/%2f", "https://example.com/a//b", "https://example.com/hosted?", "https://example.com/hosted?/", "https://example.com/hosted/?", "https://example.com:443/hosted?", "https://example.com?"]) expect(() => oauthPublicUrl(base, true)).toThrow();
});
