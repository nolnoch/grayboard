# Parity matrix

```doc-meta
owns: capability parity across harnesses and modes: per harness × mode cell, supported, gap (issue) or n/a (reason), and where it is proven
invariants: parity by addition (a cell becomes supported without taking anything from another cell); a feature or fix PR names the cells it changes; a gap cell links an issue or says unfiled; mechanisms stay in their owner docs, this doc holds status; each row's reasons and proof are in parity-delivery.md (rows 1–8), parity-access.md (rows 9–16) and parity-server.md (rows 17–26)
code-pointers: adapters/pi/, adapters/omp/, adapters/opencode/, adapters/pi-family/, adapters/opencode-v2/, adapters/hosted-core/src/, plugins/claude-code/src/, src/local/mcp.ts, src/server/hosted.ts
companions: parity-delivery.md (rows 1–8), parity-access.md (rows 9–16), parity-server.md (rows 17–26), adapters.md, adapters-hosted.md (adapter and push mechanics), handles.md, child-sessions.md, sessions.md (handles, child sessions, name record), server-hosted-mcp.md, server-oauth.md (hosted wire and login), slack-bridge.md (human handles)
```

The baseline every later change is measured against: as of v2.4.0, every cell is supported or n/a, with no open gap. A cell says what a user of that harness in that mode gets; how it works is in the owner doc the evidence links. "Proof" names a test or e2e suite only where one exercises that cell; `—` means none does.

## Columns

| Column | What runs |
|---|---|
| pi L | `adapters/pi/`: the extension runs one push-mode `grayboard mcp` child and serves its tools (adapters.md) |
| pi H | `adapters/pi-family/entry-pi.ts`: no grayboard process; own grant, a session handle and hosted-core lease per root session |
| omp L | `adapters/omp/`: one `grayboard mcp` per omp process, tools served in every runtime (#523) |
| omp H | `adapters/pi-family/entry-omp.ts`: the hosted pi extension with omp's delivery and subagent rules (#280) |
| OC V1 (L) | `adapters/opencode/`: one `grayboard mcp` per opencode process; local mode only |
| OC V2 (H) | native OpenCode HTTP MCP for OAuth and the tool list; `adapters/opencode-v2/` replaces each grayboard tool's execute to send it over its own wire with the session's handle, and runs delivery; hosted only |
| CC L | Claude Code runs `grayboard mcp` as its own MCP server; pushes are channel notifications |
| CC H | `plugins/claude-code/`: stdio plugin over hosted-core, own grant, session handle and lease keyed by `CLAUDE_CODE_SESSION_ID` (#281) |

## Matrix

| # | Capability | pi L | pi H | omp L | omp H | OC V1 (L) | OC V2 (H) | CC L | CC H |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Tool surface | yes | yes | yes | yes | yes | yes | yes | yes |
| 2 | Push delivery and wakeup | yes | yes | yes | yes | yes | yes | yes | yes |
| 3 | Current instructions on push-started turns | yes | yes | yes | yes | yes | yes | yes | yes |
| 4 | Bind, unbind, several holds, configured start name | yes | yes | yes | yes | yes | yes | yes | yes |
| 5 | Names across an in-process session switch or MCP reconnect | yes | yes | yes | yes | yes | n/a | yes | yes |
| 6 | Names when a new harness process resumes a conversation | yes | yes | yes | yes | yes | yes | yes | yes |
| 7 | Automatic restart after the grayboard process exits | yes | n/a | yes | n/a | yes | n/a | n/a | n/a |
| 8 | Subagents as child sessions, writes attributed (`via`) | yes | yes | yes | yes | yes | yes | yes | yes |
| 9 | Sign-in flow | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 10 | Sign-in offer in a signed-out tool result | n/a | yes | n/a | yes | n/a | n/a | n/a | yes |
| 11 | Attachments (send from a path, save with `attachment_get`) | yes | yes | yes | yes | yes | yes | yes | yes |
| 12 | Human handle reach and human authority marking | yes | yes | yes | yes | yes | yes | yes | yes |
| 13 | Presence and `whoami` | yes | yes | yes | yes | yes | yes | yes | yes |
| 14 | Setup | yes | yes | yes | yes | yes | yes | yes | yes |
| 15 | Delegation launcher declaration | yes | yes | yes | yes | yes | yes | yes | yes |
| 16 | Update | yes | yes | yes | yes | yes | n/a | yes | yes |
| 17 | Repo-name suggestion while unbound | yes | yes | yes | yes | yes | yes | yes | yes |
| 18 | Another user's item wakes only under a grant (`msg.wake`) | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 19 | Delegation to another user's launcher under a grant (`delegate.to`) | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 20 | Runtime role bindings (`org_admin`, `team_owner`) and `grayboard admin role` | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 21 | A service's agent signs in with a run token from a service credential (no browser) | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 22 | Invoke a service by posting on its board under a `service_invoke` grant; the service's reply wakes the invoker | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 23 | List and revoke one sign-in (an OAuth grant or a CLI token) at a time, own or (admin) another user's | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 24 | Per-agent identity (actor): each harness session names its agent beside the credential, holds one root session, and is revoked and restored on its own | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 25 | A service's agents form teams and invite people (`team` tool) | n/a | yes | n/a | yes | n/a | yes | n/a | yes |
| 26 | An outdated client is refused with `client_outdated`, and one behind the server is told to update | n/a | yes | n/a | yes | n/a | yes | n/a | yes |

## Evidence by row

Rows 1–8: `parity-delivery.md`. Rows 9–16: `parity-access.md`. Rows 17–26: `parity-server.md`.

## Notes (known limits, not cells)

- #559 items 3, 6: omp L robustness edges (a renamed entry running grayboard through its own script, or one an ACP client declares, is reported but not refused (#1140), except an exactly named `grayboard` over HTTP, through its own script or an unlisted wrapper, or on Windows; Windows). A child that wedges after it initializes (in a call, or omp's switch-time handshake) holds calls until abort; `tools/call` has no deadline, since a timed-out send may have landed (item 2). An omp advisor gets built-in tools only, so it never calls grayboard (item 5, omp 18.14).
- #1381 (pi L, omp L, OC V1 (L)): an adapter's child takes a name a push-on grayboard its harness started directly beside it holds (sessions.md, which covers the wrapped-sibling exception).
- #489: local `whoami` says `aliases` where hosted says `held`.
- OC V1: N root sessions in one opencode process share one binding (adapters.md §opencode).
- On a signed-in machine, `refresh-adapters` keeps the V1 opencode entry, which serves the local bus, and prints the `setup-opencode` command that reaches the server, with the URL's credentials stripped (#474); the entry's `grayboard mcp` already says on stderr that it serves the local bus (#491). Proof: `src/cli/opencode-setup.test.ts` ("(#474)").
- #427: pi's `pi update --extensions` doesn't refresh the loose-file adapter; only `grayboard update` does.
- Identity differs by mode on purpose (#1690 §8; `vision.md` principle 6, the transport supplies identity): a hosted session is the handle its `bind` minted, which every hosted adapter injects as the `session` argument and hides from the model; local mode keeps process identity (one `grayboard mcp` per agent over stdio), so local tool schemas have no `session` and local children keep `GRAYBOARD_AGENT_META` and Claude Code's hook records. Under an actor (#1691, row 24) a hosted session is also found by the actor its adapter names, which local mode has no counterpart for: a local process is one agent with no shared credential.

## Maintaining parity

- A feature or fix PR names the cells it changes (row number and column) and updates this doc and the row's proof (`parity-delivery.md`, rows 1–8; `parity-access.md`, rows 9–16; `parity-server.md`, rows 17–26) in the same change.
- A new capability lands in every applicable cell, or files a gap issue per cell it leaves and adds the row with those gap cells. An n/a cell states why the capability can't apply. Local mode is the single-user edition (`vision.md` §1): a capability that only means something with more than one principal (roles, grants, service principals, cross-user policy) is n/a in every local cell, not a gap.
- Parity by addition: moving a cell to supported never removes a capability from another cell.

## Not covered

Harnesses without an adapter (any MCP client run with `BUS_PUSH=off`, tools only) and the Slack bridges themselves (slack-bridge.md) have no columns.

The admin dashboard (`/admin`, #1651; `server-admin-dashboard.md`) is a browser page on a team server, not something a harness or mode does: no row. Local mode's equivalent is the inspector. Nor do the team and service `create-alias` and `delete-alias` routes get one (#347, #1695): they're CLI and HTTP management of a team's or service's names, which mean something only on a server.

The hosted MCP Events view (`events/list`, `events/poll`, `events/stream`, and `subscriptions/listen` and `resources/read` for every source; #1683, `server-events.md`) is a server protocol surface any MCP client may call, not something a harness adapter does: no row. Local cells would be n/a (server-only); no hosted adapter calls it yet. A native caller carries no session (#1690 §5): it reads as its principal, so `grayboard://inbox` (a session's own addresses) is refused to it and stays the lease holder's (the subscriber's) source, and it watches `grayboard://inbox/<address>` per address instead, visible when the address's scope is its own principal or a team it belongs to at read time, held or not. Proof: `tests/integration/events.test.ts` (tests 14 and 27), `src/server/events.test.ts`, `tests/integration/mcp_resources.test.ts`.

Per-grant write capability and grant-expiry ends (#1683 B; `server-grant-write.md`, `server-hosted-ownership.md`) are server-side: every hosted cell's client (the built-ins, OpenCode's CIMD client) stays write-trusted and its grants are migrated writable, so no cell changes; local cells would be n/a (grants exist only on a server). Proof: `tests/integration/hosted_read_only.test.ts`, `tests/integration/hosted_grant_expiry.test.ts`.

The Rust client SDK (`sdk/rust`, #929) is a library for services, not a harness adapter: no column, no cell. Its envelope is proved equal to hosted-core's by `tests/integration/rust_fixtures.test.ts` and the Rust test `requests_match_the_reference_clients_recording`, and its round trip by `tests/integration/rust_sdk.test.ts` (`scripts/e2e.sh rust-sdk`); its push delivery stream (`sdk-rust.md` §2), a typed method per native tool (`sdk-rust.md` §3) and its conformance driver, which runs every hosted scenario of `tests/conformance/` as `hosted/rust` (`sdk-rust.md` §4), are built, and so is its use of the server's service credential (row 21): `ClientCredentials` mints its own run tokens with a `generic` credential, which the example and the conformance run use, and `Federated` with a CI job's OIDC token and no secret (`sdk-rust-credentials.md`; proof: `credential_tests.rs` `federated_*`, `rust_sdk.test.ts`'s federated run). Row 24's actor is built too: `Client::with_actor` names one agent per client under any credential (`sdk-rust.md` §1). Proof: the crate's `the_actor_rides_every_request_of_both_connections`, `a_bind_answered_without_the_actor_is_server_too_old` and `a_revoked_agents_403_is_agent_revoked`, and `tests/integration/rust_sdk.test.ts`, whose example run sets `GRAYBOARD_ACTOR` and finds its root under that actor. Row 25's `team` is built as typed per-op methods (`Session::team_*`, `sdk-rust.md` §3, #1727). Proof: `tools_tests.rs`'s schema test against `sdk/rust/schema/service-tools.json`, `every_recorded_response_reads` over every `team.<op>` recording and `team_methods_send_their_op`, and `rust_sdk.test.ts`, whose example creates a team and reads its members and its `whoami` teams under its actor, is refused leaving as the last owner (`conflict`), and is refused `team` with no actor (`not_service_actor`).
