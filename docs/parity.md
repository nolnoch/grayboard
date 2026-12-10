# Parity matrix

```doc-meta
owns: capability parity across harnesses and modes: per harness × mode cell, supported, gap (issue) or n/a (reason), and where it is proven
invariants: parity by addition (a cell becomes supported without taking anything from another cell); a feature or fix PR names the cells it changes; a gap cell links an issue or says unfiled; mechanisms stay in their owner docs, this doc holds status; each row's reasons and proof are in parity-delivery.md (rows 1–8) and parity-access.md (rows 9–16)
code-pointers: adapters/pi/, adapters/omp/, adapters/opencode/, adapters/pi-family/, adapters/opencode-v2/, adapters/hosted-core/src/, plugins/claude-code/src/, src/local/mcp.ts, src/server/hosted.ts
companions: parity-delivery.md (rows 1–8), parity-access.md (rows 9–16), adapters.md, adapters-hosted.md (adapter and push mechanics), handles.md, child-sessions.md, sessions.md (handles, child sessions, name record), server-hosted-mcp.md, server-oauth.md (hosted wire and login), slack-bridge.md (human handles)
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

## Evidence by row

Rows 1–8: `parity-delivery.md`. Rows 9–16: `parity-access.md`. Rows 17–24: §Not covered.

## Notes (known limits, not cells)

- #559 items 3, 6: omp L robustness edges (a renamed entry running grayboard through its own script, or one an ACP client declares, is reported but not refused (#1140), except an exactly named `grayboard` over HTTP, through its own script or an unlisted wrapper, or on Windows; Windows). A child that wedges after it initializes (in a call, or omp's switch-time handshake) holds calls until abort; `tools/call` has no deadline, since a timed-out send may have landed (item 2). An omp advisor gets built-in tools only, so it never calls grayboard (item 5, omp 18.14).
- #1381 (pi L, omp L, OC V1 (L)): an adapter's child takes a name a push-on grayboard its harness started directly beside it holds (sessions.md, which covers the wrapped-sibling exception).
- #489: local `whoami` says `aliases` where hosted says `held`.
- OC V1: N root sessions in one opencode process share one binding (adapters.md §opencode).
- On a signed-in machine, `refresh-adapters` keeps the V1 opencode entry, which serves the local bus, and prints the `setup-opencode` command that reaches the server, with the URL's credentials stripped (#474); the entry's `grayboard mcp` already says on stderr that it serves the local bus (#491). Proof: `src/cli/opencode-setup.test.ts` ("(#474)").
- #427: pi's `pi update --extensions` doesn't refresh the loose-file adapter; only `grayboard update` does.
- Identity differs by mode on purpose (#1690 §8; `vision.md` principle 6, the transport supplies identity): a hosted session is the handle its `bind` minted, which every hosted adapter injects as the `session` argument and hides from the model; local mode keeps process identity (one `grayboard mcp` per agent over stdio), so local tool schemas have no `session` and local children keep `GRAYBOARD_AGENT_META` and Claude Code's hook records. Under an actor (#1691, row 24) a hosted session is also found by the actor its adapter names, which local mode has no counterpart for: a local process is one agent with no shared credential.

## Maintaining parity

- A feature or fix PR names the cells it changes (row number and column) and updates this doc and the row's proof (`parity-delivery.md`, rows 1–8; `parity-access.md`, rows 9–16) in the same change.
- A new capability lands in every applicable cell, or files a gap issue per cell it leaves and adds the row with those gap cells. An n/a cell states why the capability can't apply. Local mode is the single-user edition (`vision.md` §1): a capability that only means something with more than one principal (roles, grants, service principals, cross-user policy) is n/a in every local cell, not a gap.
- Parity by addition: moving a cell to supported never removes a capability from another cell.

## Not covered

Harnesses without an adapter (any MCP client run with `BUS_PUSH=off`, tools only) and the Slack bridges themselves (slack-bridge.md) have no columns.

The admin dashboard (`/admin`, #1651; `server-admin-dashboard.md`) is a browser page on a team server, not something a harness or mode does: no row. Local mode's equivalent is the inspector. Nor do the team and service `create-alias` and `delete-alias` routes get one (#347, #1695): they're CLI and HTTP management of a team's or service's names, which mean something only on a server.

The hosted MCP Events view (`events/list`, `events/poll`, `events/stream`, and `subscriptions/listen` and `resources/read` for every source; #1683, `server-events.md`) is a server protocol surface any MCP client may call, not something a harness adapter does: no row. Local cells would be n/a (server-only); no hosted adapter calls it yet. A native caller carries no session (#1690 §5): it reads as its principal, so `grayboard://inbox` (a session's own addresses) is refused to it and stays the lease holder's (the subscriber's) source, and it watches `grayboard://inbox/<address>` per address instead, visible when the address's scope is its own principal or a team it belongs to at read time, held or not. Proof: `tests/integration/events.test.ts` (tests 14 and 27), `src/server/events.test.ts`, `tests/integration/mcp_resources.test.ts`.

Per-grant write capability and grant-expiry ends (#1683 B; `server-grant-write.md`, `server-hosted-ownership.md`) are server-side: every hosted cell's client (the built-ins, OpenCode's CIMD client) stays write-trusted and its grants are migrated writable, so no cell changes; local cells would be n/a (grants exist only on a server). Proof: `tests/integration/hosted_read_only.test.ts`, `tests/integration/hosted_grant_expiry.test.ts`.

The Rust client SDK (`sdk/rust`, #929) is a library for services, not a harness adapter: no column, no cell. Its envelope is proved equal to hosted-core's by `tests/integration/rust_fixtures.test.ts` and the Rust test `requests_match_the_reference_clients_recording`, and its round trip by `tests/integration/rust_sdk.test.ts` (`scripts/e2e.sh rust-sdk`); its push delivery stream (`sdk-rust.md` §2), a typed method per native tool (`sdk-rust.md` §3) and its conformance driver, which runs every hosted scenario of `tests/conformance/` as `hosted/rust` (`sdk-rust.md` §4), are built, and so is its use of the server's service credential (row 21): `ClientCredentials` mints its own run tokens with a `generic` credential, which the example and the conformance run use, and `Federated` with a CI job's OIDC token and no secret (`sdk-rust-credentials.md`; proof: `credential_tests.rs` `federated_*`, `rust_sdk.test.ts`'s federated run). Row 24's actor is built too: `Client::with_actor` names one agent per client under any credential (`sdk-rust.md` §1). Proof: the crate's `the_actor_rides_every_request_of_both_connections`, `a_bind_answered_without_the_actor_is_server_too_old` and `a_revoked_agents_403_is_agent_revoked`, and `tests/integration/rust_sdk.test.ts`, whose example run sets `GRAYBOARD_ACTOR` and finds its root under that actor.

### 17. Repo-name suggestion while unbound

- Local (all four): `grayboard mcp` offers `sessionIdentity` first among an unbound session's candidates (handles.md §1). Proof: `tests/integration/binding.test.ts`.
- Server side, every hosted cell: the subscriber `whoami {suggested}` offers the name first among a root's candidates while free, on that call only (#443, #1690 §3; server-sessions.md). Proof: `tests/integration/hosted_core_wire.test.ts` ("a suggested name on the subscriber whoami is offered first"), `tests/integration/hosted_facts.test.ts`, `src/server/hosted.test.ts` ("a subscriber whoami's suggested name…").
- pi H, omp H, CC H, OC V2: each adapter computes the name (`sessionIdentity(env, cwd)` for hosted core's `ProxyOptions.suggested`, #522; OC V2's `HostPort.suggested`, `sessionIdentity({}, directory)` from a generated copy of `src/shared/naming.ts`, #696). An unminted root's instructions come from the subscriber's principal `whoami {suggested}` (`principalInstructions`, hosted-core `handles.ts`), whose text is `hostedConnectInstruction` over candidates that offer the name first. An unbind result's candidates carry no suggestion. Proof: `tests/integration/hosted_core_proxy.test.ts` ("an unminted session's instructions offer the harness's suggested name"), `adapters/opencode-v2/tests/instructions.test.ts` ("the native fetcher asks whoami…", "the suggested name is local mode's…").

### 18. Another user's item wakes only under a grant (`msg.wake`)

- Local (all four): n/a. Local mode is single-user (`vision.md` §1): every session is the same user's.
- Server side, every hosted cell: `application.pending()` marks another user's DM or push that no grant covers `ungranted` and not actionable, per pull (server-access.md §1 `msg.wake`, #806). The pull-free reads (`dm_inbox`, `dm_thread`, `dm_history`, `board_read`, a board resource's snapshot) carry the same `other_user`/`ungranted` fields per call, and every hosted session's instructions, poll, unbound and child ones included, say not to act on `ungranted` content without the user's approval (#825). Proof: `tests/integration/hosted_wake_grant.test.ts`, `tests/integration/hosted_read_marks.test.ts`, `src/server/hosted.test.ts` (bind result and initialize text).
- pi H, omp H: hosted-core's `wakes()` refuses an `ungranted` item whatever the actionable flag (adapters-hosted.md §Hosted core). Proof: `adapters/hosted-core/tests/channel.test.ts` ("an ungranted item never wakes…").
- OC V2: admits the item with `resume: item.actionable` (`adapters/opencode-v2/src/lifecycle.ts`), so it lands as context. Proof: the server half above; no host test sends a cross-user item.
- CC H: Claude Code wakes on any channel notification, so the plugin opens its lease with `context: false` and the server withholds a lone non-waking item, ungranted among them, until a waking one carries it (#854; adapters-hosted.md §Hosted Claude Code). Not a wake bound: a full page of 100 non-waking items still goes out, each item its own channel notification, so a sender who fills a page can still start turns. Proof: `tests/integration/hosted_context_off.test.ts`, `adapters/hosted-core/tests/controller.test.ts` ("context: false opens the lease…"); no Claude Code test sends a cross-user item.

### 19. Delegation to another user's launcher under a grant (`delegate.to`)

- Local (all four): n/a. Local mode is single-user (`vision.md` §1).
- Server side, every hosted cell: an explicit `to` naming another user's launcher is refused unless the two share a `delegating` team (delegation.md, #256); the launcher's reads and pull mark such a request `delegated` per call, and the launcher instruction acts on another user's request only with that mark. A service is never a team member, so no grant reaches a service's launcher, nor a service another principal's (#1241, #1299). Proof: `tests/integration/delegation_grant.test.ts`, `tests/integration/service_credentials.test.ts` (#1299 case: a person, the owner included, another service, and a `service_invoke` holder naming the launcher by name or raw ID are all refused).
- pi H, omp H, CC H: hosted-core's `channelParams` carries `delegated="true"` (`dmNotification`, `src/shared/notifications.ts`). Proof: `adapters/hosted-core/tests/channel.test.ts` ("channelParams carries the server's delegated mark…").
- OC V2: the item's JSON carries the field as the server sent it; no host test sends a cross-user delegation.

### 20. Runtime role bindings (`org_admin`, `team_owner`) and `grayboard admin role`

- Local (all four): n/a. Local mode is single-user (`vision.md` §1): there is no authorization model to grant into.
- Every hosted cell: server-side HTTP routes and the CLI, the same for every harness (server-access.md §1 Role bindings, #927); no MCP tool. Proof: `tests/integration/role_bindings.test.ts` (grant, revoke and list through the CLI against a server process; bootstrap admins; audit rows; `team_owner` scoping; stale authority), `tests/integration/authz_decision.test.ts`.

### 21. A service's agent signs in with a run token from a service credential (no browser)

- Local (all four): n/a. A service principal means something only with more than one principal (`vision.md` §1).
- The server side is built for every hosted cell (#270 step 3; `server-oauth.md` §2 Service credentials, `server-services.md` §1): an admin adds a credential, the launcher mints a run token with `client_credentials`, and any client that sends it as a bearer on `/mcp` is the service; each `bind` under it mints one of the service's sessions. Proof: `tests/integration/service_credentials.test.ts` (against a compiled server process: the CLI's credential, a token with no browser, bind and post, revoke and disable ending the session). A credential's federation rules mint the same token from a CI platform's signed token in place of the secret (#1691 §6b, `server-services.md` §3). Proof: `tests/integration/federation.test.ts`.
- OC V2: supported by its static credential mode (#270 step 4; `adapters-hosted-login.md` §OpenCode V2 static mode): the launcher sets the mode, the pinned issuer and the native entry's bearer header from its environment, and a root enrolls itself only when the server's `whoami` reports a service. Proof: `adapters/opencode-v2/tests/static-host.ts` (`test:native-host`: a real OpenCode host and server, a token minted by `client_credentials`, two roots auto-enroll, bind, post and receive a push, in direct and code mode; revoke pauses both with no OAuth fallback, and no file holds the token), `adapters/opencode-v2/tests/static.test.ts`. Its sessions' harness is `opencode`, from the credential's source: `tests/integration/service_credentials.test.ts`.
- pi H, omp H, CC H: supported by hosted core's static mode (#1243; `adapters-hosted-login.md` §Hosted core static mode): the launcher sets the mode, the pinned issuer, the run token and optionally the service in the environment; the pin and a keyless `whoami` (a service, the launcher's when named) are checked before the token is used, a 401 ends the run, and no sign-in surface runs. Proof: `tests/integration/hosted_core_static.test.ts` (against a real server: the environment rules, a pin on another origin or naming another issuer and a 4xx metadata refused with no request carrying the token, an outage not remembered, a person's or another service's token refused with no hosted session, a root bound as `ingest/w-1` under the `svc_` client receiving a push, a revoke pausing it with no retry or token request, a revoke at a restore's resume ending the run through its 401 with the token spent and the root paused, a revoke landing after the restore's rebind or a `BUS_IDENTITY` bind was admitted drawing the server's 401 (the root paused `login_required`, the token spent; a person's grant at the same point signs the store out) while a server stopping there ends nothing, a stored grant byte-identical, no file holding the token), `tests/integration/pi.test.ts` and `tests/integration/omp.test.ts` (`hostedStaticScenario`: the real harness binds its `BUS_IDENTITY` name, a DM from the service's other session starts a turn whose reply goes out as the service, a subagent (pi's detached runner, omp's task subagent) inheriting the run token registers as a child under the `svc_` root, writes as the service's name and ends with its run, status names the static run, `/grayboard login` and `logout` refuse, a revoke ends the run with no sign-in offer, browser or token request), `tests/integration/claude_plugin.test.ts` (static mode: lease with no prompt or link, revoke, the dotenv and project-settings refusals, the logout command leaving a grant untouched), `tests/e2e/claude_hosted.e2e.ts` (the real Claude Code: a lease as the service with no prompt or link, a revoke answering the next call with the new-run text). The session's `peer_list` harness is its harness's, from the wire's declared client (#1298): `tests/integration/service_credentials.test.ts` (each built-in name shows its harness and is found by `match: {harness}`, a child under it too; an unknown or bare name shows `svc_…`; a person's client declaring another keeps its own). `BUS_LAUNCHER` makes a service session a launcher for that service's own requests only (#1299): `tests/integration/service_credentials.test.ts` (a generic and an opencode credential's declaration stored and audited; the service's other session auto-picks and names it; a person, its owner included, a `service_invoke` holder naming it by name or raw ID, and another service don't reach it; session_end clears it). Open: OC V2's variables differ from hosted core's (#1300). A run past the token ceiling reads a launcher-rewritten `GRAYBOARD_RUN_TOKEN_FILE` (#1691 §6c). Proof: `hosted_core_static.test.ts` ("a run token file").

### 22. Invoke a service by posting on its board under a `service_invoke` grant; the service's reply wakes the invoker

- Local (all four): n/a. A grant means something only with more than one principal (`vision.md` §1).
- Every hosted cell: server-side, through the shared `board_post` and `claim_take` and the pull's writer marks, the same for every harness (#270 step 5; `server-services.md` §2, `boards.md` §3 Service boards). The service's own side needs its run token (row 21). Proof: `tests/integration/service_invoke.test.ts` (hosted-core wire sessions: one service lane, actionable; the reply wakes a direct and a team holder; a team-bound session, a non-holder and a removed member refused as a missing board with deny rows; no invoker lane on rotation, decline or mention; `ungranted` after a revoke; hidden on every listing and read), `tests/integration/role_bindings.test.ts` (the CLI grants a team).

### 23. List and revoke one sign-in (an OAuth grant or a CLI token) at a time, own or (admin) another user's

- Local (all four): n/a. Local mode has no sign-in to revoke (`vision.md` §1).
- Every hosted cell: server-side HTTP routes and the CLI (`grayboard grants`), the same for every harness, since each harness's sign-in is one OAuth grant (#930; `server-access.md` §1); no MCP tool. A revoked harness meets the sign-in flow of row 9. Proof: `tests/integration/grants.test.ts` (own and admin list and revoke over HTTP and through the CLI; another user's id is a 404; a revoked grant no longer refreshes while the user's other grant does; a credential's grant is a 409).

### 24. Per-agent identity (actor): each harness session names its agent beside the credential, holds one root session, and is revoked and restored on its own

- Local (all four): n/a. Local mode keeps process identity (#1690 §8): a local process is already one agent with no shared credential (`vision.md` principle 6), so there is no agent under a credential to name.
- Server side, every hosted cell (#1691; `server-actors.md`): `X-Grayboard-Actor` resolves to an actor with its refusals and bounds, one root per actor with `bind` get-or-create, handles valid only under their actor, revoke and restore, and the per-actor tier (`server-rate-limits.md`). Proof: `src/server/actors.test.ts` (creation, refusals, the cap and creation bucket, retention), `src/server/hosted-actors.test.ts` (handle binding, one root, calls without `session`, `peer_list`'s actor, a lease's opener, revoke ending root and child), `src/server/store/oauth.contract.ts` and `src/server/hosted.pg.test.ts` (both backends), `tests/integration/grants.test.ts` (list, revoke and restore over HTTP and the CLI, own and admin), `tests/integration/actor_fairness.test.ts` (200 actors and a looper under one grant; a bind loop).
- pi H, omp H, CC H: hosted core names each harness session's actor, `<harness>:<harness session ID>`, on every request, a child under its root's, static mode included; a `bind` without `actor` is `ServerTooOld`, `agent revoked` terminal, and a pre-actor handle is ended before the root binds (`adapters-hosted-sessions.md`). Proof: `adapters/hosted-core/tests/handles.test.ts` ("each dispatch carries the session's actor…", "a bind answered without the actor it named is ServerTooOld…"), `tests/integration/hosted_core_root.test.ts`, `tests/integration/claude_plugin.test.ts`. Open: no real-harness e2e yet shows one actor per harness session in `peer_list` or a resume finding its root through the actor.
- OC V2: the plugin's wires name `opencode:<root sessionID>` per OpenCode session, in OAuth and static mode; OpenCode's native connection carries none (`adapters-hosted-login.md` §OpenCode V2 static mode). Proof: `adapters/opencode-v2/tests/unit.test.ts` ("V2 transfers reuse the native connection…", each forwarded call's actor; "a dropped session handle is removed from OpenCode's plugin storage", a pre-actor handle ended and dropped). Open: no `test:native-host` run asserts the actor.
