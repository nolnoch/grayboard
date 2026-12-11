# Docs contract

```doc-meta
owns: how docs in this repo are written, owned, and kept fresh
invariants: one concept, one owner doc; no hand-maintained counts or catalogs; agent-only register except the human docs (README.md, docs/guide/, CONTRIBUTING.md, docs/site/); docs-baseline tag marks the last reconcile; meta/ is private and never cited
code-pointers: scripts/docs_gate.sh, scripts/hooks/pre-push, scripts/advance_docs_baseline.sh, .claude/commands/reconcile-docs.md
companions: ../AGENTS.md (tier 1)
```

Read before authoring or editing any doc. Where a doc and this file disagree, this file is the intent.

## 1. Readers

- **Every doc except the human docs: agents only.** The reader greps headings, reads one section, and acts. It recovers structure (files, signatures, counts, routes, flags) from code faster and fresher than a doc holds it. It can't recover from code the *why*, the invariant that must hold, or the thing that looks safe but isn't. Docs carry ~80% why/invariants/gotchas, ~20% what.
- **Human docs: `README.md`, `docs/guide/`, `CONTRIBUTING.md`, `docs/site/`.** Human register (explanation, examples, troubleshooting) is correct there, and freshness rules (§5) still apply. They link to the agent docs for design and don't restate it.
  - `README.md` is the GitHub landing page for someone deciding whether to use grayboard: the pitch, the feature list, a quick start a newcomer can finish, and links into `docs/guide/`. It holds no behavior detail: an edge case, flag, env var or per-harness rule goes in the guide page that owns it, and the README links there. A reconcile that finds README drift fixes the feature list or quick start, or moves the detail to its guide page.
  - The feature list is plain-language capabilities, not a harness × mode table; `docs/parity.md` owns per-cell status.
  - `docs/guide/<page>.md` is the operating manual, one page per audience or task (local use, other harnesses, joining a team server, running one, Slack, reference, troubleshooting).
  - `docs/site/index.html` is the README's one-page marketing version, served by GitHub Pages beside other human pages that each explain one mechanism (`sessions.html`); `docs/site/README.md` holds their upkeep rules (claims from the repo, generated theme, a version test that makes a minor release revisit them).
  - `CONTRIBUTING.md` is for contributors: workflow, the parity rule as it applies to a PR, building and testing.
- **A stale doc is worse than none.** An agent acts on a stale line confidently. Fewer, smaller, easy-to-refresh docs beat complete ones. When in doubt, cut.

## 2. Tiers

```mermaid
flowchart TD
  T1["Tier 1: always loaded<br/>AGENTS.md (CLAUDE.md imports it)"]
  T2["Tier 2: read on demand<br/>docs/*.md, one owner per concept"]
  T3["Tier 3: never documented<br/>counts, signatures, file lists, routes, flags, env vars"]
  T1 -->|points to| T2
  T2 -->|points to code for| T3
```

- **Tier 1, `AGENTS.md`.** The only text guaranteed in context, so the most expensive. Inclusion test: would an agent make a wrong or expensive move without this line? Commands, load-bearing gotchas, the release runbook, repo rules. Prune a line the moment it stops being load-bearing. Harness-neutral: `CLAUDE.md` is only `@AGENTS.md`.
- **Tier 2, `docs/`.** Deep reference, single ownership (§4).
- **Tier 3.** Derive from code. If orientation truly needs a number, write "verify against `<path>`".

## 3. Authoring rules (Tier 2)

1. **Why over what.** Lead with intent, invariant, gotcha. Prefer a code pointer (`src/core/boards.ts`) to describing the code.
2. **Single ownership.** One doc owns each concept (§4). Others link to it.
3. **No hand-maintained counts or catalogs.** No test counts, tool counts, frame lists, route tables, CLI listings, env-var tables, file trees. Replace with a "derive from `<path>`" pointer. Keep the non-derivable fact a catalog row carried (e.g. "a non-member gets 404, not 403, so a private team's existence doesn't leak").
4. **Prune.** Deleting a stale paragraph beats adding a fresh one. When a subject is gone, remove its section; no tombstones.
5. **Mermaid, not ASCII.** ASCII box art encodes edges in character positions, which an agent reconstructs unreliably, and every edit realigns the block. Convert an ASCII diagram when you meaningfully edit its section.
6. **No changelogs.** Git is the history. No "[NEW]", "updated on", "as of vX", commit pins, or dated status lines. Exception: `docs/future/` (§4).
7. **Match the neighbor.** Keep the existing doc's depth and voice; don't rewrite accurate sections to taste.
8. **Open with `doc-meta`** (§6).
9. **Terse register.** Nothing whose purpose is to teach, motivate, reassure, or narrate: no intros, transitions, "Note that…", or restating a section's purpose. Test: if a competent agent would re-derive it from code in one read, or already knows it, cut it. Keep invariants, gotchas, the non-obvious why behind a constraint (so it survives a later "simplification"), and pointers.
10. **Scope of cleanup is the section you touch.** Rules 3 and 5 apply to sections you edit; don't mass-rewrite accurate untouched sections. A touched section leaves compliant.
11. **Provenance.** Cite GitHub issues and PRs (`#16`) when a decision's history matters. Never cite `meta/`: it is gitignored, so public readers can't open it.

## 4. Ownership map

| Concept | Owner |
|---|---|
| Commands, gotchas, release runbook, repo rules, hooks | `AGENTS.md` |
| How docs work | `docs/CONTRACT.md` |
| What grayboard is for, who it serves, the principles that decide features | `docs/vision.md` |
| Process model, mode selection; the server's data, auth layers and tokens, Postgres seam | `docs/architecture.md` |
| The server's embedded OAuth authorization server, client sources, built-in clients, CLI login | `docs/server-oauth.md` |
| Whether a hosted grant may write: the consent-time bit, write trust, the CIMD write list, the read-only tool gate | `docs/server-grant-write.md` |
| The server's HTTP MCP endpoint: session binding, streams, legacy sessions, hosted core's server contract, plugin children, attachment transfer | `docs/server-hosted-mcp.md` |
| The hosted MCP Events view: sources, event type, cursor, `events/*`, hint path, authority, limits and audit | `docs/server-events.md` |
| The as-built Rust client SDK: transport, wire fixture, delivery stream and its rules, typed tools, the Stage 3 example, the conformance driver | `docs/sdk-rust.md` |
| The Rust SDK's credentials: `StaticBearer`, `ClientCredentials`, `Federated` | `docs/sdk-rust-credentials.md` |
| Hosted admission, ownership history, grant attachment, the BindGate | `docs/server-hosted-ownership.md` |
| Actors, per-agent identity under one credential: the `X-Grayboard-Actor` header, the actor row and label, one root per actor, actor revoke and restore, the trust limit | `docs/server-actors.md` |
| The server's application sessions: request context, bind, the server's binding-event sources, address set, revalidation | `docs/server-sessions.md` |
| The server's operations: delegation, DM send, write dedup, `call` | `docs/server-operations.md` |
| The server's access policy: authorization seam, role bindings and admin, attachment uploads and reads, retained HTTP routes | `docs/server-access.md` |
| Teams: people and service-agent members, owners and handover, invitations, archive, the hosted `team` tool, actor membership's lifecycle | `docs/server-teams.md` |
| Ending access: logout, per-grant list and revoke, what revoke and disable end, the IdP re-auth clock | `docs/server-offboarding.md` |
| The server's service principals: the principal's rows and admin routes, credentials' admin side, workload federation rules, service boards' access and `service.invoke` | `docs/server-services.md` |
| The read-only admin dashboard: the `/admin` page, its `grayboard-admin` sign-in, its read routes, their audit and cost | `docs/server-admin-dashboard.md` |
| The server's rate limits: binds, the per-actor tier, authentication failures, the refused-token memo | `docs/server-rate-limits.md` |
| The client release floor: the `Grayboard-Release` header, the gate and its `client_outdated` answer, update notices, the `client_releases` record, the floor's release order | `docs/server-client-releases.md` |
| Build, verified install, deploy files, metrics, backups, plugin distribution | `docs/server-deploy.md` |
| The shared core's board side: boards, posts, subscriptions, attention and delivery policy, mentions, queue boards; local-mode wakeup; tool-surface rules; refused features | `docs/boards.md` |
| Handles: names, binding, acting addresses, identity suggestion, presence | `docs/handles.md` |
| Session lifecycle: acquisition, session end, keyed sessions, binding events, titles | `docs/sessions.md` |
| Child sessions (subagent calls under a root) | `docs/child-sessions.md` |
| Claims | `docs/claims.md` |
| DMs and recovery | `docs/dms.md` |
| Attachments (both modes) | `docs/attachments.md` |
| Delegation: launchers, `delegate` | `docs/delegation.md` |
| Local-mode harness adapters and push ownership | `docs/adapters.md` |
| Server-mode harness adapters (hosted core and its harnesses) | `docs/adapters-hosted.md` |
| A hosted adapter's sign-in, grant store, refresh and the lock rule | `docs/adapters-hosted-login.md` |
| A hosted adapter's sessions: handle forwarding and persistence, the actor label it sends, recovery, the pre-actor switch-over | `docs/adapters-hosted-sessions.md` |
| The local Slack bridge, the routing and threading both bridges share, human handles | `docs/slack-bridge.md` |
| The org Slack bridge inside the server: `<email>/human`, linking, reach, death notices | `docs/slack-org-bridge.md` |
| The Slack bridges' slash command and pickers: grammar, reach typeahead, head mentions, command acks, their audit | `docs/slack-commands.md` |
| Capability parity across harnesses and modes: the parity matrix, its gap cells, the maintaining-parity rule | `docs/parity.md` |
| Parity proof and reasons, rows 1–8 (tools, delivery, names, child sessions) | `docs/parity-delivery.md` |
| Parity proof and reasons, rows 9–16 (sign-in, attachments, humans, setup, update) | `docs/parity-access.md` |
| Parity proof and reasons, rows 17–26 (repo names, cross-user grants, roles, services, sign-ins, actors, agent teams, client releases) | `docs/parity-server.md` |
| The opt-in factory module (orchestration outside the core): boundary, authority, store, asking, limits | `docs/factory.md` |
| Factory children: spawning, working directories, thread commands, relayed bus tools, tree claims | `docs/factory-children.md` |
| Factory fleets and projects: fan-out, rounds, reload | `docs/factory-fleets.md` |
| Unbuilt designs, parked until a trigger | `docs/future/<name>.md` |
| The refinement path: idea issue → future doc → implementation | `docs/future/README.md` |
| What grayboard is, its features, the quick start (human) | `README.md` |
| Install, setup, use, operating a server, troubleshooting (human) | `docs/guide/<page>.md` |
| The one-page overview and its upkeep rules (human) | `docs/site/` |
| Contributor workflow, build and test (human) | `CONTRIBUTING.md` |
| Open bugs and feature requests | GitHub issues |

Placement: server-only mechanics → `architecture.md` or the `server-*.md` file that owns the concept; anything both modes share → `boards.md` or the core file that owns it; human steps → the owning `docs/guide/` page. A Tier-2 file stays at or under 25 KB: one that grows past it splits by concept, with a row here per new file.

`docs/future/` holds a design for something not built, so the work starts from decisions. Its `doc-meta` adds `trigger:` (what event justifies building it) and `last-verified:` (date its assumptions about the code were checked). When the thing is built, its as-built facts move to the owner doc and the future doc is deleted.

## 5. Maintenance

- **Rules are a point of governance.** grayboard is inherently distributed, so governance cannot live isolated on one machine — a rule that exists only in a session, a local memory file, or a conversation does not exist for the next checkout. Rules live in the repo (this file, AGENTS.md, the owner docs) or they don't exist; local copies are caches, not the record.
- **One fact, one place, across tiers.** A fact lives in exactly one of: code (derivable, so undocumented), `AGENTS.md`, a Tier-2 doc, a human doc (README.md, `docs/guide/`, CONTRIBUTING.md), or a GitHub issue. Pick the most specific owner and link from the rest.
- **The baseline tag drives refresh.** `docs-baseline` (a local tag) marks the last commit where docs matched code. The push gate (`scripts/docs_gate.sh`) refuses pushes that change non-doc files since `docs-baseline...<sha>`. A reconcile (`.claude/commands/reconcile-docs.md`) reviews that range, updates only drifted concepts, commits, then advances the tag with `scripts/advance_docs_baseline.sh` (commit-then-tag). A reviewed range with no doc-relevant drift still advances the tag, so bug-fix ranges don't trip the gate forever.
- **Update only what drifted.** A reconcile edits stale sections; it doesn't rewrite accurate ones.
- **Delete on change.** When code removes a thing, the same change or the next reconcile removes its documentation. A change that adds a feature's docs without removing the superseded feature's docs is incomplete.
- **Human docs are in scope.** A reconcile checks README.md, `docs/guide/`, the one-pager (`docs/site/`) and CONTRIBUTING.md for drift too (install steps, flags, behavior they describe), in their own register.

## 6. Conventions

- Markdown is soft-wrapped: one line per paragraph or bullet.
- Code pointers are repo-relative (`src/server/app.ts`), optionally `file:line` or `file:function`.
- Every Tier-2 doc opens with a `doc-meta` fence immediately after the H1, so an agent can triage it with one grep (`grep -A6 doc-meta docs/*.md docs/future/*.md 2>/dev/null`; `docs/future/` may be empty, so absent). Keys are fixed; values are terse:

  ````
  ```doc-meta
  owns: <the one concept, matching this doc's §4 row>
  invariants: <load-bearing facts a grep of the code won't recover>
  code-pointers: <repo-relative paths to read instead of documenting them>
  companions: <other docs and the relationship>
  ```
  ````

  If a doc can't name the one concept it owns, it shouldn't be its own file. Human docs (README.md, `docs/guide/`, `docs/site/`, CONTRIBUTING.md) carry no `doc-meta`.
