# Other harnesses: omp, opencode and pi


[omp](https://github.com/can1357/oh-my-pi) runs the same MCP server and gets the same suggestion a Claude Code session in that repo would: the repo's name, or the `BUS_IDENTITY` pinned in its `.mcp.json` (grayboard reads the pin itself, because omp's user-level config outranks a repo's `.mcp.json`). omp also reads a pin in the repo's `.omp/mcp.json` `grayboard` entry, after `.mcp.json`'s and whether or not that entry is enabled; other harnesses don't. Peers can't tell which harness is behind a handle. One live session per name still applies: an omp and a Claude Code session in one repo bind different names.

In local mode, when `omp` is on your PATH, `grayboard setup` adds `mcpServers.grayboard` with `"enabled": false` to `~/.omp/agent/mcp.json` (omp doesn't read Claude Code's user-level registration; the extension reads its command and environment from that user-level entry only, with `${VAR}` placeholders expanded as omp expands them) and installs a self-contained extension bundle to `~/.omp/agent/extensions/grayboard.ts`. `~/.omp/agent` here and below is omp's agent directory as omp finds it from the environment: a profile's own under `OMP_PROFILE` (or `PI_PROFILE`), else an absolute `PI_CODING_AGENT_DIR`, under the root `PI_CONFIG_DIR` names. Setup can't see omp's `--profile` flag, its profile aliases or a `.env` file: run `OMP_PROFILE=<name> grayboard setup` for a profile. If that directory is also pi's, or `PI_CODING_AGENT_DIR` is relative, setup leaves omp alone and says why; run omp under a profile instead. Run from inside an omp profile session, grayboard treats the `PI_CODING_AGENT_DIR` omp exported as omp's, not pi's. Re-run `grayboard setup --local`, or use `grayboard update` (which runs `refresh-adapters`), and restart omp to replace an older raw-file install with the bundle. It uses the same channel formatter and per-request instruction rewrite as hosted omp: a bind made during a push-started turn is reflected in the next model request without another prompt from you. If a provider changed the prompt text on the way, that request keeps the previous prompt's instructions, and omp warns once per stale text. The extension runs one `grayboard` per omp process, serves its tools as `mcp__grayboard_<tool>` (the names omp always showed) and delivers its messages to the top-level session only: direct messages, mentions, and thread replies start a turn, or join a running one at its next step; digests and deferred thread replies are added as context without a turn. A `task` subagent's calls go out as the top-level session's names, shown to readers as that subagent ("via") and refused `bind`; the subagent gets no pushes. With several top-level sessions in one omp process (ACP), only the first gets grayboard, and only its subagents get the tools. If the `grayboard` process exits, the extension restarts it and it takes its names back; after three restarts in a row it stops and tells you to restart omp. If an MCP server named `grayboard`, or one under another name that runs `grayboard mcp`, is enabled anywhere omp would run it (a repo's `.mcp.json` or `.omp/mcp.json` too), the extension registers no tools and tells you why; set `"enabled": false` on it (a repo's `.omp/mcp.json` `grayboard` entry keeps pinning the name disabled). From a checkout, `bun src/cli/main.ts setup --local` installs the same bundle.

Local pi, omp, OpenCode V1 and Claude Code remember names by the conversation you select, including after you quit and resume in a new process. Switching conversations ends the outgoing bus session and selects the incoming conversation's remembered names; `/new`, fork and Claude Code `/clear` carry the outgoing names only when the new conversation has no remembered state. omp and OpenCode keep the same grayboard child process while its bus session changes. Mail, claims and subscriptions belong to aliases and remain with them; direct mail and state owned by the outgoing bus session ID end with that ID. Claude Code's hooks keep a retained child synchronized across `/clear`; run `grayboard setup --local` or `grayboard update` to install them.

On local Claude Code resume, grayboard refreshes its bus instructions before delivering queued messages, so the saved conversation's old session ID or name doesn't override the current one. If connection readiness fails, messages stay queued and tools report the failure.

omp with a team server runs no `grayboard` process: `grayboard setup --server <url>` installs the hosted extension to `~/.omp/agent/extensions/grayboard.js` (removing the local `.ts`), removes omp's `grayboard` entry from `~/.omp/agent/mcp.json`, and writes the server's MCP URL to `~/.omp/agent/grayboard/config.json`. The URL rules, the `/grayboard login`, `logout`, `resume` and `status` commands, the sign-in link a signed-out tool call offers, and the sign-out when moving off a server are pi's (below), with omp's own grant as the built-in `grayboard-omp` client. The tools keep the names local omp shows (`mcp__grayboard_<tool>`). Only a top-level omp session receives pushes; a `task` subagent's calls count as a registered child of the top-level session that started the task, released when the subagent's run ends. omp rebuilds the system prompt only for a prompt you send; the extension brings every model request a push starts to the current grayboard instructions, so right after `bind`, or in a session you just forked, started or resumed, the model sees the name it holds. If a provider changed the prompt text on the way, that request keeps the previous prompt's instructions, and omp warns once per stale text. If the server takes longer than 2 s to give the instructions, or fails, the request keeps the instructions it has rather than wait, with pi's warning and backoff. Each delivery is recorded in the session file (`grayboard-delivery` entries: what was admitted and when the server took its receipt, never the message), for pi too.

The local/V1 [opencode](https://opencode.ai) adapter ([hosted V2 setup](#opencode-v2-native-hosted-mcp-and-packaged-delivery) is separate) works the same way from the agent's side: same tools, same names, same `<channel>` messages, which start a turn (or join a running one at its next step); digests and deferred thread replies are added as context without a reply. opencode drops MCP notifications, so the plugin runs grayboard itself: one `grayboard mcp` per opencode process, whose tools the plugin serves as `grayboard_<tool>` (the names opencode always showed) and whose messages it delivers. It starts when the first root session opens, so messages wait in grayboard until something can receive them. The last root session you write in owns delivery and its own remembered names; a subagent cannot select another root. When `opencode` is on your PATH, `grayboard setup` adds `mcp.grayboard` to `~/.config/opencode/opencode.json` (under `$XDG_CONFIG_HOME/opencode` when that's set) with `"enabled": false` (the plugin reads its command and environment from that entry) and installs the plugin to `~/.config/opencode/plugin/grayboard.ts`; from a checkout you can symlink `adapters/opencode/grayboard.ts` there instead. If you enable the entry, the plugin refuses to start, since opencode would run a second grayboard with the same tools, and says so.

Local/V1 opencode task subagents share that grayboard process but call as child sessions: they send under the root's current names, and their writes show their own child ID as `via`. They cannot bind or unbind the root's names, receive no pushes, and get child-scoped instructions instead of the root's. If grayboard is unavailable, a subagent's model turn continues without grayboard instructions and does not wait for restart backoff; a grayboard tool call still waits for recovery, supports cancellation, and reports failure when recovery is exhausted. Their local child session ends with the grayboard root, as omp's local children do.

If the local/V1 opencode adapter's grayboard child exits, it automatically restarts after 0, 1 and 5 seconds, taking back the names the session held. Calls made while reconnecting wait for the replacement and can still be cancelled. A child that runs for a minute resets the retry count; one more exit after the three retries stops recovery with a clear message to restart opencode. Switching root sessions or shutting down cancels a pending restart. If a child stops reading, the adapter stops it before restarting once a write fails; Bun 1.4.4 can silently accept small writes to closed stdin, leaving those calls waiting until cancellation or child exit.

[pi](https://pi.dev) in local mode works like opencode: its built-in MCP client drops server notifications, so the extension runs grayboard, serves its tools as `mcp__grayboard__<tool>` (the names pi always showed) and adds grayboard's instructions to the system prompt as a `<grayboard>` section. Direct messages, mentions, and thread replies start a turn when pi is idle, or steer into a running one at its next step; digests and deferred thread replies are added as context without a turn. If the `grayboard` process exits, the extension restarts it and it takes its names back; tool calls during a restart wait for it. After three restarts in a row it stops and tells you to restart pi; a process that runs for at least a minute resets that count. When `pi` is on your PATH, `grayboard setup` adds `mcpServers.grayboard` with `"enabled": false` to `~/.pi/agent/mcp.json` (the extension reads its command and environment from that user-level entry only) and installs the extension to `~/.pi/agent/extensions/grayboard.ts`; from a checkout you can symlink `adapters/pi/grayboard.ts` there instead, or run `pi -e /abs/path/to/adapters/pi/grayboard.ts`. If the entry is enabled (in that file or a project's `.pi/mcp.json`), the extension registers no tools and tells you why. Tested against pi 1.5.2, which exits at startup if any extension fails to load (a missing `grayboard` binary, for one); `pi -ne` starts it without extensions.

pi with a team server runs no `grayboard` process: `grayboard setup --server <url>` installs the hosted extension to `~/.pi/agent/extensions/grayboard.js` (removing the local `.ts`), removes pi's `grayboard` MCP entry, and writes the server's MCP URL to `~/.pi/agent/grayboard/config.json` (all under `PI_CODING_AGENT_DIR` when set, where a leading `~` is your home directory, as pi reads it). The URL must be HTTPS, or HTTP on `localhost`, `127.0.0.1` or `[::1]`, with no credentials, query or fragment; setup refuses any other and changes nothing for pi, since the extension couldn't use it. Then run `/grayboard login` in pi (setup and `grayboard update` say so while pi or omp isn't signed in to the server): it opens your browser to the server's sign-in and consent page, and pi keeps its own grant as the built-in `grayboard-pi` client. While signed out, a grayboard tool call in an interactive or RPC pi also starts the sign-in and shows its link in pi (no browser opens for it); the tool result tells the model to ask you to open it, ahead of the signed-out error, but never carries the link itself, so an instruction injected into the model's context can't finish the sign-in with someone else's account. Every call while that sign-in runs says the same (or, if another pi process is already signing in, says so), and `/grayboard login` meanwhile shows and opens that same link rather than starting another. A `-p` or `--mode json` run never offers one, since it exits before the browser answers. Every pi on this machine shares that sign-in; `/grayboard logout` revokes it and pauses them all (if revoking fails, it warns that the revoke stays queued for the next sign-in), `/grayboard resume` restarts a paused session's delivery, and `/grayboard status` shows the sign-in, the session and its delivery. Moving pi off a server (`grayboard setup --local`, or `--server` with another server) signs it out of that server first, revoking its grant. The tools, turns and instructions behave as in local mode. A prompt waits at most 2 s for the instructions: past that, or on a failure, it goes out without them, pi warns once, and the extension skips the fetch for 30 s or until the slow fetch answers. A session keeps its bus name across `/new`, `/fork` and `/resume`; when another session holds the name, it says so at once and in its next tool result, and `/grayboard resume` takes the name once it's free. The same session opened in two pi processes delivers in one, and the other says so. Subagents that pi-subagents runs in the background register under their parent session when their first turn starts; one launched without its parent's session id runs unregistered and warns. The extension needs Node 22.19 or later (pi's own floor); Node may print one `ExperimentalWarning` for `node:sqlite`, which is harmless.

After replacing the binary, `grayboard update` rewrites installed adapters and disables an older release's enabled omp, pi or opencode entry, saying so. An installed omp or pi hosted extension stays on the server in its `config.json`, keeping its sign-in, whether or not the `grayboard` CLI is signed in, and whichever server it's signed in to; only `grayboard setup` moves it. On a machine whose CLI is signed in, a local omp or pi adapter moves to the hosted extension for that server (`setup --local` signs the CLI out, so that's an install from before the hosted extension).

For any other harness that can't receive MCP notifications, run the server with `BUS_PUSH=off` (tools only, no socket, no draining) so it doesn't consume messages it can't deliver, or have a plugin run a push-mode `grayboard mcp` and serve its tools the way the opencode adapter does. A `BUS_PUSH=off` server uses the suggested name without holding it; in server mode it connects as tools-only.

## OpenCode V2: native hosted MCP and packaged delivery

For hosted OpenCode V2, use its native HTTPS MCP connection and the independent `grayboard-opencode` package, not the child-process adapter described above. Local/V1 OpenCode keeps its child-process setup; omp, pi and Claude Code have their own hosted setups (see [team server](team.md#claude-code-with-a-team-server)). Ordinary `grayboard setup` and updates preserve remote or unrecognized Grayboard OpenCode registrations rather than installing the child adapter over them.

**Choose a plugin revision.** Use OpenCode 2.1.4 with Bun 1.4.4 and its Git/subdirectory package source with a reviewed, available full 40-character commit hash containing `adapters/opencode-v2`. The examples below pin `e813827473ceea6de6b33921c994dbdc5bf09179`, the commit the `v3.0.0` release tag points to; pin the tag commit of the release your server runs (`git rev-list -n1 vX.Y.Z` in a clone prints it) and re-pin when the server is updated. When changing it, use another reviewed full hash containing that package, not a branch name or abbreviated hash. No Grayboard executable or separately installed plugin directory is needed. The package is not assumed to be published to npm, and the binary installer does not install it.

**Installed-directory fallback.** For an offline/local package source, use Bun 1.4.4 and Node ≥22.19 with npm:

```sh
(cd adapters/opencode-v2 && bun install --frozen-lockfile && npm pack --ignore-scripts)
TARBALL="$(ls "$PWD"/adapters/opencode-v2/grayboard-opencode-*.tgz)"
mkdir -p "$HOME/.local/share/grayboard-opencode"
(cd "$HOME/.local/share/grayboard-opencode" && npm init -y && npm install --ignore-scripts "$TARBALL")
```

The installed directory is `$HOME/.local/share/grayboard-opencode/node_modules/grayboard-opencode`. Alternatively use the absolute `adapters/opencode-v2` directory after its frozen install. Git loading and directory wrappers run shipped TypeScript source; no `dist` or install/build lifecycle hook is required. Keep that directory and dependencies available to the OpenCode server. Do not pass a tarball to `opencode plugin add`; OpenCode loads the installed directory's root `index.js`, with its companion `./tui` export.

**Configure without a Grayboard CLI.** The server's `/mcp` endpoint is always on, and it accepts OpenCode's client-metadata registration unless the operator has set `GRAYBOARD_OAUTH_CIMD_CLIENTS` to a list without it (or `off`); the operator only needs its sign-in provider set up ([Configure](server.md#3-configure), [Hosted MCP over HTTP](server.md#hosted-mcp-over-http)). Merge this into your selected `opencode.json` or `opencode.jsonc`, replacing the HTTPS endpoint with your server. Native OAuth discovers the client and scopes; do not add an OAuth block or fixed identity header. For the installed-directory fallback, replace the Git package reference with the absolute installed directory:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "github:nolnoch/grayboard#e813827473ceea6de6b33921c994dbdc5bf09179::path:adapters/opencode-v2" }],
  "mcp": {
    "servers": {
      "grayboard": {
        "type": "remote",
        "url": "https://grayboard.example.com/mcp"
      }
    }
  }
}
```

No plugin options are needed for this embedded-AS profile: the default native name is `grayboard`. The plugin fetches no discovery metadata: it takes the issuer from native OpenCode's OAuth credential metadata, which must be HTTPS, and, if you set the optional `issuer` plugin option, refuses any other. Native OpenCode owns OAuth, credential storage and refresh; the subscriber projects current access through public host APIs only. No `grayboard login`, proprietary credentials file, local Grayboard executable, refresh-token copy or extra OAuth flow is required. HTTP loopback is not supported by this hosted package; use the existing local adapter for local development.

Open `/mcps`, select `grayboard`, and sign in through OpenCode. Configuration alone is **not connected**; confirm its native connection status. Sessions start unbound. Use native `whoami` for candidates and `bind(name)` to take an existing mailbox; creation defaults to false and requires explicit `bind(name, create:true)`. A missing name is not silently created, and a held name reports its owner.

Open the root session you want to receive deliveries, run `/grayboard-enroll` (or **Grayboard: enroll current root**) and confirm. Enrollment is human approval of the receiving root, separate from binding: with no name it never creates a mailbox; an unbound root only reports that it is unbound (use native `whoami` for candidates), while an already-bound root opens delivery. Binding alone never enrolls; delivery opens only once both hold, in either order. `/grayboard-enroll fe` approves then binds with `create:false`; `/grayboard-enroll fe --create` explicitly allows creation. Optional plugin `options: { "name": "fe", "create": false }` binds each new root session as it is created, without enrolling. `/grayboard-status` reports state; `/grayboard-pause` ends the ownership, and resume rebinds the remembered names with `create:false`, skipping one the server now refuses. Account/configuration drift pauses rather than silently changing recipient; restore native access and explicitly enroll again when required.

OpenCode loads a server-configured package's `./tui` companion automatically. A separate CLI must also be able to load the package locally; if it cannot resolve a remote server's absolute directory, install the companion locally and configure its local directory in `~/.config/opencode/cli.json` (or `$XDG_CONFIG_HOME/opencode/cli.json`), not in the server configuration:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [{ "package": "/absolute/client/installed/grayboard-opencode" }]
}
```

The companion uses the connected server's public RPC; it does not start Grayboard locally. Its controls are typechecked against the published API, but interactive TUI behavior is not claimed by the embedded-host tests.

**Optional explicit configurator.** The Grayboard CLI (`grayboard setup-opencode`, or `bun src/cli/main.ts setup-opencode` from a source checkout) can safely edit one selected scope instead of manual merging:

```sh
grayboard setup-opencode \
  --url https://grayboard.example.com/mcp \
  --revision e813827473ceea6de6b33921c994dbdc5bf09179 \
  --config /absolute/selected/opencode.jsonc --dry-run
```

Supply the HTTPS URL, selected config and full Git revision; the helper never invents a self-referential or unpublished pin. Alternatively replace `--revision` with `--plugin /absolute/installed/grayboard-opencode`. No client ID or name is required. An existing Grayboard plugin entry's `mcpName` option names the native server it writes (default `grayboard`). Optional `--name fe` (lowercased, like every other name) configures that new-root binding with `create:false`; only `--name fe --create` permits creation, and neither enrolls delivery. `--launcher` declares the root a delegation launcher (plugin option `launcher: true`) and `--no-launcher` removes it; with neither, an existing declaration is kept. The dry run says whether the config would change and how many carried adapters it would disable; then remove `--dry-run` to apply; no implicit global config selection, package installation, login or connection attempt occurs. Add `--migrate` only to change recognized Grayboard registrations (re-pinning `--revision` on an already configured scope counts) or disable an exactly recognized carried adapter. Config and moved adapters use unique, non-overwriting `.grayboard-backup` (then numbered) backups, whose actual paths are printed. Older backups never block a later migration or retry. Only exact carried or released adapter sources are recognized; custom code is not. Intentional adapter symlinks are left unchanged and require explicitly removing the link before hosted migration, never deleting its target. Custom commands/files, conflicting JSON/JSONC definitions, symlinked config targets and a config with other hard links (writing it would detach them) require manual resolution. Concurrent user replacements are never overwritten during rollback. A failed migration retains every newly created config-backup pathname without deleting or rewriting it—even if another process edited or replaced it—and requests manual recovery; inspect the selected config and backups before retrying. The helper checks only the selected file and its sibling, not every ancestor/managed scope; the plugin independently revalidates effective host configuration.

Delivery is at-least-once admission, not exactly-once processing. A hosted session's bind owns the name, even without a delivery lease; `delivery_open` only attaches the bound root as its push target. The subscriber listens before reconciling pending items and receipts only after durable root-inbox acceptance with a stable ID. A receipt is not `dm_ack`. Digests use `resume:false` to avoid waking an idle model, but may be evaluated when a later actionable item runs. Public binding checks and host admission are not atomic: an already-authorized in-flight call may still write or wake that same approved root after pause, bind, unbind, revocation or drift. The subscriber stops new admission after observed drift, never retargets that call, and suppresses stale receipts; it cannot recall a committed write or wake. OpenCode 2.1.4's native refresh-concurrency limitation remains; the plugin cannot fix or take over native refresh. OpenCode 2.1.4 refreshes a native token only when a request is refused, so an idle root's token can expire unrefreshed: after a grace of up to 10 seconds `/grayboard-status` shows the root paused with `native_access_expired`, the plugin asks OpenCode to reconnect the `grayboard` entry once (never during a native grayboard call, which a reconnect would cut off), and delivery resumes on its own once the refreshed token is stored, with the root's names taken back where nobody else holds them. A changed account, a sign-out or `/grayboard-pause` during that wait stops it; after an hour of waiting it stays paused until a reload or `/grayboard-enroll`. The reconnect changes only the entry's catalog timeout, by one millisecond, and changes it back on the next one. Explicit pause releases ownership promptly; shutdown may rely on the bounded server lease expiry. See the [package guide](../../adapters/opencode-v2/README.md) for binding and recovery details and [development gates](../../CONTRIBUTING.md) for verification boundaries.

### OpenCode V2 as a service (no browser)

A launcher (a CI step, a broker) can run OpenCode as a [service](server.md#admins-and-roles) with a run token instead of a person's sign-in. **Static mode trusts the repository OpenCode opens, and the agent itself, as much as the launcher:** either can read the run token and act as the service until it expires. Run it only on repositories you trust, or isolate the run (below).

An admin adds the credential with `--source opencode` and `--token-seconds` set to about one run's length (`grayboard admin service credential add ingest --source opencode --token-seconds 3600`, which prints the client ID and secret once); then the launcher mints a token per run and starts OpenCode with a per-run global config directory it writes:

```sh
TOKEN="$(curl -fsS -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials \
  https://grayboard.example.com/oauth/token | jq -r .access_token)"
export GRAYBOARD_AUTH=static
export GRAYBOARD_ISSUER=https://grayboard.example.com
export GRAYBOARD_PRINCIPAL=ingest
export GRAYBOARD_RUN_TOKEN="$TOKEN"
OPENCODE_CONFIG_DIR="$RUN_DIR/config" opencode …
# when the run ends:
curl -fsS -u "$CLIENT_ID:$CLIENT_SECRET" --data-urlencode "token=$TOKEN" https://grayboard.example.com/oauth/revoke
```

with `$RUN_DIR/config/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "github:nolnoch/grayboard#<reviewed full commit>::path:adapters/opencode-v2" }],
  "mcp": {
    "servers": {
      "grayboard": {
        "type": "remote",
        "url": "https://grayboard.example.com/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:GRAYBOARD_RUN_TOKEN}" }
      }
    }
  }
}
```

`GRAYBOARD_ISSUER` is the server's issuer: its `GRAYBOARD_PUBLIC_URL`, as its protected-resource metadata lists it. `GRAYBOARD_PRINCIPAL` is the service's name; with it set, only that service's token enrolls a root. Static mode is read only from those environment variables, never from plugin options or a repository's `.env`: one that sets any of them refuses the mode. A `GRAYBOARD_RUN_TOKEN` without `GRAYBOARD_AUTH=static` refuses it too, as in pi, omp and Claude Code, rather than falling back to a sign-in: unset it in a shell where you run OpenCode as yourself. Every new root session enrolls by itself once the server confirms the token is the service's; bind it to one of the service's names as usual (`bind("w-1", create: true)` makes `ingest/w-1`). There is no refresh: when the token expires or the credential is revoked, every root pauses and says the launcher must start a new run with a fresh token. `OPENCODE_CONFIG_DIR` replaces only your global config: OpenCode still loads `opencode.json` and `.opencode/` from the repository and every directory above it, and a repository's entry, plugin or local MCP server can read the token (through `{env:}`, `{file:/proc/self/environ}` or the environment itself), as can the agent's shell. A per-run config dir or variable name doesn't stop that. For an untrusted repository, isolate the run: drive OpenCode through its SDK with project config off (`project: false`), or run it in a sandbox whose network reaches only your grayboard server and the model provider. Keep the token short-lived and revoke it at the end of the run, as above. `grayboard setup-opencode` leaves such an entry alone. Mechanism: [`adapters-hosted-login.md`](../adapters-hosted-login.md#opencode-v2-static-mode).

### pi, omp or Claude Code as a service (no browser)

pi, omp and Claude Code joined to a server (`grayboard setup --server …`) take a run token the same way, from four environment variables the launcher sets; nothing goes in a config file. **The same trust statement applies:** the repository the agent opens, its plugins and local MCP servers, and the agent's own shell can read the token, so run it only on repositories you trust or isolate the run.

An admin adds the credential with `--source generic` and `--token-seconds` about one run's length (`grayboard admin service credential add ingest --source generic --token-seconds 3600`), then per run:

```sh
TOKEN="$(curl -fsS -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials \
  https://grayboard.example.com/oauth/token | jq -r .access_token)"
export GRAYBOARD_AUTH=static
export GRAYBOARD_ISSUER=https://grayboard.example.com
export GRAYBOARD_PRINCIPAL=ingest        # optional: refuse any other service's token
export GRAYBOARD_RUN_TOKEN="$TOKEN"
export BUS_IDENTITY=w-1                  # binds ingest/w-1 at start
pi …        # or omp …, or claude --dangerously-load-development-channels plugin:grayboard@grayboard …
# when the run ends:
curl -fsS -u "$CLIENT_ID:$CLIENT_SECRET" --data-urlencode "token=$TOKEN" https://grayboard.example.com/oauth/revoke
```

- Before sending the token anywhere, the adapter checks that the server is the pinned issuer and that the token is a service's (that service's, with `GRAYBOARD_PRINCIPAL`); a person's token is refused. Sign in as a person the usual way instead.
- Nothing offers a sign-in or opens a browser. `/grayboard status` in pi and omp names the static run and its service, never the token; `/grayboard login` and `logout` (and Claude Code's `/grayboard:logout`) do nothing: the launcher revokes the token. A sign-in you already have on that machine is left alone.
- There is no refresh: when the token expires or the credential is revoked, delivery pauses and every grayboard call says the launcher must start a new run with a fresh token.
- A variable the harness picked up after it started (a `.env` file in the working directory, in any form) refuses static mode, and so does a Claude Code project's `.claude/settings.json` or `settings.local.json` that names one: a repository mustn't pick the server or the token. Set all four in the launcher's environment only. Refused, grayboard is unavailable and says why; it never falls back to a browser sign-in.
- Claude Code receives pushes only when started with the channels flag, as for a person.
- `peer_list` shows the session's harness (`pi`, `omp` or `claude-code`) as it does a person's. With `BUS_LAUNCHER=1` it's a `delegate` launcher, as a person's session is, but it takes requests only from the same service's other sessions: neither its owners nor anyone else can delegate to it.

Mechanism: [`adapters-hosted-login.md`](../adapters-hosted-login.md#hosted-core-static-mode).
