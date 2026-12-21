# Client releases

```doc-meta
owns: the client release floor (#1735): the `Grayboard-Release` header, `MIN_CLIENT_RELEASE` and its override, the gate and who it judges, the `client_outdated` answer, the update notices, the `client_releases` record and its admin view, the floor's release order
invariants: the header is the only version signal (`clientInfo` is never read for it); a first-party client with no header is below every floor; anything else without the header is not judged; the floor only rises (`GRAYBOARD_MIN_CLIENT_RELEASE` within `MIN_CLIENT_RELEASE` ≤ value ≤ the server's release); one answer shape per surface, no per-route check and no exempt-route list; a refused client's body is never read and it holds no capacity; "behind" is measured against the server's own release, never a fetched latest; a floor-raising release merges its plugin pin before any server takes it
code-pointers: src/shared/release.ts, src/shared/semver.ts, src/server/client_gate.ts, src/server/client_releases.ts, src/server/store/client_releases.ts, src/server/http.ts (handleHttp), src/server/mcp.ts, src/server/mcp-attachments.ts, src/server/oauth-config.ts (FIRST_PARTY_CLIENT_IDS), src/cli/update_notice.ts, src/server/slack.ts (notifyUpdate), install.sh (the pin check), .github/workflows/release.yml (image label)
companions: vision.md principle 12 (why a floor, not kept routes); server-hosted-mcp.md (the MCP surface the gate fronts); server-admin-dashboard.md (the Client releases view); server-deploy.md (install.sh); guide/server.md (the operator's view)
```

## 1. Why a floor

Principle 12 deletes old routes and field names with no deprecation window. Without a floor, a client older than the wire meets a bare 404 or a missing field with no hint. The floor turns every such break into one protocol-level answer that names the remedy, so no route ever keeps an "outdated" shim. It is a UX mechanism, not an authorization control: the header is self-asserted.

## 2. The header

- `Grayboard-Release: <semver>` (`RELEASE_HEADER`, `src/shared/http.ts`) carries the release the client was built from. `X-Grayboard-Client` is a connection role (`subscriber`), unrelated.
- Senders: the CLI's `ApiClient`, hosted-core's `decorate()` and attachments (so the Claude Code plugin, pi, omp and opencode-v2's wire), and the Rust SDK's `post()` (`CARGO_PKG_VERSION`, lockstep by `rust_sdk_version.test.ts`). opencode-v2's own `VERSION` is lockstep by a test beside that one. OpenCode's native MCP requests send no header.
- MCP `clientInfo` can't identify a release: hosted clients send it per request in `_meta`, and the Rust SDK's is the integrating service's own. The gate never reads it.
- Local mode never reaches a server: n/a.

## 3. The gate

- `createClientGate` (`src/server/client_gate.ts`) runs at exactly three authenticated points: `handleHttp` after `requireAuth`, `/mcp` after `oauth.authenticate` and before capacity is reserved, and the attachment routes after their own authenticate. Unauthenticated paths (`/healthz`, OAuth, discovery, sign-in, `/admin`'s page, metrics) never reach it, and a bad token gets its 401 first.
- It runs before routing, so a pre-floor CLI gets 426 on any authenticated `/api` path, unknown ones included.
- Who is judged:
  - a request with the header: its release against the floor; a value over 64 characters or one that doesn't parse is below the floor;
  - `/api` with no header on a CLI session token: below the floor (session tokens are minted only for the CLI); the dashboard's `grayboard-admin` bearer is not judged;
  - MCP or attachments with no header from `FIRST_PARTY_CLIENT_IDS`: below the floor, which is what catches the 4.0.x clients that send none;
  - anything else with no header (dynamic or operator clients, opencode-v2's metadata-document client, service credentials and run tokens): not judged, so generic MCP clients keep working. Accepted gap: an old first-party adapter under an `svc_` credential isn't caught until it sends the header.
- The answer is HTTP 426, `Cache-Control: no-store`, no `Upgrade` header (hop-by-hop; the body is the contract). `/api` and attachments: `{ code: "client_outdated", message, min_release, server_release }`. `/mcp`: a JSON-RPC error `-32600` with `id: null` (the body is never read) and `data: { code: "client_outdated", min_release, server_release }`, the whole body under 512 characters with `message` first. The message names only public release numbers (principle 9) and says `grayboard update`, which fixes every client that can't map the code itself.
- hosted-core 4.1.0 on maps 426 `client_outdated` to a terminal `ClientOutdated`: the controller stops instead of retrying. Its message is the server's, unless the host names its own update (`ClientInfo.update`): opencode-v2 says to rerun `grayboard setup-opencode` with the release's revision, since `grayboard update` doesn't move it. The Rust SDK maps it to `Error::ClientOutdated { min_release }`, terminal, naming its Cargo dependency. A 4.0.x host shows `ConnectRefused` with the body, and its subscriber retries until `DeliveryStopped`; the refusal streak below bounds that cost.
- A refused 4.0.x `login` leaves its new session token live but unstored; it idles out under `cliTokenIdleDays`. Revoking in the gate would also revoke valid sessions.
- Audit and metrics: refusals are recorded in streaks per (credential, stored release), `client.refused` at the first and `client.refusal_ended` after 10 quiet minutes; the stored release is the declared one, `"unparsable"`, or null, never header text. The streak map is bounded (4096); past it a refusal is counted, not written, and `client.refusal_full` `{ tracked, uncharged }` (at most once a minute, with a log line) records the drop. `client_outdated` is a `REFUSAL_KINDS` kind.

## 4. The floor

- `MIN_CLIENT_RELEASE` (`src/shared/release.ts`) changes only in a release that breaks the wire; a test keeps it at or below `package.json`'s version.
- `GRAYBOARD_MIN_CLIENT_RELEASE` may only raise it, never past the server's own release; any other value fails startup. Lowering it would send old clients back to the deleted routes' bare 404s; raising it past the server would refuse every client with no remedy.
- `grayboard-server --min-client-release` prints the compiled floor (not the override) before the config loads.

## 5. Release order

`grayboard update` moves the Claude Code plugin only to the marketplace pin on the default branch, so a server whose floor passes the pin refuses plugins nobody can update. A floor-raising release therefore merges its plugin-pin PR before any server takes it (AGENTS.md "Releasing"). `install.sh` with `INSTALL_SERVER=1` enforces it for 4.1.0 and later: it reads `.claude-plugin/marketplace.json` through the releases origin's contents API and refuses a server whose `--min-client-release` is past the pin's `ref`. An image-based deploy reads the same floor from the image's `org.grayboard.min-client-release` label, which the release workflow stamps from the image's own binary.

## 6. Update notices

"Behind" means the declared release is older than the server's own (`Grayboard-Server-Release` on every response); a pre-release server never makes anyone behind, since `update` reads `releases/latest`. The server never fetches a latest release: operators may block outbound calls.

- **CLI:** one stderr line after the command, only on a TTY, at most once a day per server, stamped in `update-notice.json` beside the credentials file (`src/cli/update_notice.ts`). Agent and hook runs get the hosted notice; scripts see nothing.
- **Hosted sessions:** `bind` and `whoami` gain a notice (`updateNotice`) through the existing notices path, never in instructions or any standing text. No header or not behind: nothing.
- **Slack (org bridge):** after the bind that saw it commits, `notifyUpdate` DMs the person's linked Slack user once per (person, server release). The bind calls the bridge only while it runs, after an unlocked read of the row; the bridge keeps one post in flight per (person, server release) and re-reads the row before posting, so a bind that raced another's post sends nothing. The `client.update_notified` row is written only after the post succeeds, re-checked under the audit lock so concurrent processes write one; two server processes can each post once. Bridge down or unlinked: no post, no row. A refused post leaves the notice owed, and the person's next behind bind tries again.

## 7. Which releases are connected

The fleet sample cannot order a user’s version switches within an hour. The Users view samples admitted requests separately (server-admin-dashboard.md §2).

- `client_releases` (credential kind and ID, release, OAuth client ID, `seen_at`) records each (credential, parsed release) at most once an hour from authenticated requests, with at most 8 releases per credential in the in-memory map (one grant may carry agents on several releases, principle 8; bounded work, principle 13). Rows unseen for 30 days are pruned. Additive on SQLite; Postgres migration `0010_client_releases.sql`.
- `GET /api/admin/client-releases` (the dashboard's **Releases** view) counts live credentials seen in the last 7 days per (client, release), capped at 500 groups, with the floor and how many fall below it. A credential counts once per below-floor release group. `AdminOverview` stays O(1).
