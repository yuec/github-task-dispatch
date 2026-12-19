# GitHub Task Dispatch

> Role-aware GitHub task dispatcher, multi-coder worker pool scheduler, and Factory v3 Stage Kanban plugin for Antigravity.

Built cleanly from scratch without legacy shared-session or single-label limitations.

## Architecture

```text
+-------------------------------------------------------------------+
| Layer 1: Shared GitHub Cache (1 ETag poll per repo per tick)      |
|   repos_sync_state / repo_items / repo_events                     |
+---------------------------------+---------------------------------+
                                  | feeds N isolated subscriptions
        +-------------------------+-------------------------+
        v                         v                         v
+---------------+       +-------------------+       +---------------+
| Control       |       | Worker Pool       |       | Judge         |
| per-role      |       | Best-of-2 + Lease |       | per-role      |
| stage:spec,   |       | cap:* + Backpress |       | stage:judge   |
| human-gate    |       | Worker-A | -B     |       | hetero check  |
+-------+-------+       +---------+---------+       +-------+-------+
        |                         |                         |
        +-------------------------+-------------------------+
                                  v
              agentapi (--model + fallbackModels Cascade)
```

## Core Capabilities

1. **2-Layer SQLite Isolation (`node:sqlite`, WAL)**: Layer 1 caches GitHub facts once per repo via ETag (`304 Not Modified` uses zero quota); Layer 2 isolates unread counts, label transition epochs, worker occupancies, and dispatch logs strictly by `subscription_id`.
2. **Compound Rules + Rework Re-Entry**: Supports `allLabels` (AND), `anyLabels` (OR), and `excludeLabels` (NOT, e.g. `stage:blocked`). Stateful `label_epochs` re-triggers reliably when a task exits and re-enters a stage (such as `stage:judge -> rc:split -> stage:work`).
3. **Multi-Coder Worker Pool + Native `factory:lease` & `mode:best-of-2`**:
   - Skips normal issues with an active non-expired `<!-- factory:lease ... -->`.
   - Routes each slot (`default`, or `candidate-a` + `candidate-b` for `mode:best-of-2`) to idle Pool members sorted by priority (`P0 > P1 > P2 > P3`), matching `cap:*` capabilities and preferring heterogeneous `modelFamily` pairs.
   - Enforces `maxConcurrent` backpressure with queued retry when all eligible workers are busy, releasing automatically on stage exit or TTL expiration.
4. **One-Click `factory/config.json` Import**: Reads local or remote `factory/config.json` to configure Control / Planner / Sensor / Worker Pool / Judge in seconds without losing existing `conversationId` bindings.
5. **Single-Account & Multi-Account Support**: Configurable `allowSelfWakeMarkers` handles `<!-- wake:<agentId>:<delivery> -->` markers authored by bots or GitHub Actions under the same login while guarding against self-loops.
6. **Role Playbooks & Model Fallback Cascade**: Injects role playbook paths, branch hints, and `<!-- factory:human-override -->` alerts; cascades across `fallbackModels` on quota/rate-limit errors (`429`).
7. **Interactive MCP App Stage Kanban**: Single-file React UI (`dist/app.html`) powered by `@modelcontextprotocol/ext-apps` with adaptive Board view, Task Timeline & Inspector (Dry-Run + confirmed GitHub reply), Worker Pool bindings, and Dispatch Health logs.

## Commands

```bash
npm install
npm run typecheck
npm run build
npm test
npm run install:local
```

## Configuration Data Directory

Runtime config (`config.json`) and SQLite database (`dispatch.db`) live outside git in `~/.gemini/config/plugin-data/github-task-dispatch/` (or `~/.gemini/antigravity/plugin_data/github-task-dispatch/` on Antigravity; override via `GITHUB_TASK_DISPATCH_DATA_DIR`). Zero secrets are stored; GitHub auth delegates entirely to local `gh` CLI.

## OpenCode Desktop Support (Isolated Lifecycle)

OpenCode Desktop (`opencode-cli`) uses an isolated installation and data lifecycle completely separate from Antigravity:

- **Install**: `node scripts/install-local.mjs --host opencode` installs into `~/.github-task-dispatch/installs/opencode` without touching `~/.config/opencode/` or `~/.gemini/`.
- **Data Directory**: Isolated under `~/.github-task-dispatch/hosts/opencode` (`dispatch.db`, `config.json`, `sidecar.lock`).
- **MCP Registration**: Register the MCP server manually using `adapters/opencode/opencode-mcp.template.json` (replace literal `~` with your expanded `$HOME` absolute path, because Node `spawn` and `path.resolve` do not expand `~`) or the `opencode-cli mcp add` command printed by the installer (with `GTD_HOST_ID=opencode` and `GITHUB_TASK_DISPATCH_DATA_DIR=~/.github-task-dispatch/hosts/opencode`). On macOS, if `opencode-cli` is not on `PATH`, invoke `/Applications/OpenCode.app/Contents/Resources/opencode-cli`.
- **Auth & Lifecycle Notes**: By default, `opencodeAdapter` discovers the running OpenCode Desktop service via `opencode-cli service status` and invokes `opencode-cli api ...` without `--server` so the official CLI handles `service.json` authentication directly (never triggers `service.ensure` when `stopped`, though an unavoidable narrow TOCTOU window exists if OpenCode Desktop exits between `service status` and `api` since `opencode-cli v2.6.4` has no `--no-start` flag). If you explicitly set `OPENCODE_SERVER_URL` or `GTD_OPENCODE_SERVER_URL` to a password-protected server, also set `OPENCODE_PASSWORD` in the environment.
- **Sidecar Lifecycle**: Manage the `managed-child` Sidecar independently via:
  ```bash
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs stop
  ```
- **Uninstall**: `node scripts/install-local.mjs --host opencode --uninstall` stops the managed OpenCode Sidecar and removes the install directory while preserving `~/.github-task-dispatch/hosts/opencode` (`dispatch.db` and `config.json`).
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository in both Antigravity and OpenCode simultaneously (单仓库请勿同时开启双端自动派发), to prevent duplicate role triggers and competing leases.

## ChatGPT / Codex Desktop Support (Isolated Lifecycle)

ChatGPT / Codex Desktop (`codex-cli`) uses an isolated installation and data lifecycle completely separate from Antigravity and OpenCode:

- **Install**: `node scripts/install-local.mjs --host codex` installs into `~/.github-task-dispatch/installs/codex` without touching `~/.codex/`, `~/.config/opencode/`, or `~/.gemini/`.
- **Dual Directory Isolation (`CODEX_HOME` vs `dataDir`)**: Never redirect `CODEX_HOME` to the GTD data directory (`CODEX_HOME` holds Codex's own login, `config.toml`, and sessions under `~/.codex`). Keep GTD state (`dispatch.db`, `config.json`, `sidecar.lock`) strictly isolated under `~/.github-task-dispatch/hosts/codex` via `GITHUB_TASK_DISPATCH_DATA_DIR`.
- **MCP Registration**: Register the MCP server using the `codex mcp add` command printed by the installer or `adapters/codex/codex-mcp.template.toml` (replace `~` / `$HOME` with your expanded absolute home path). On macOS, if `codex` is not on `PATH`, invoke `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`.
- **Transport & App-Server Notes**: ChatGPT Desktop spawns a private `codex app-server --listen stdio://` child process and does not expose an external control port by default, so `codexAdapter` degrades honestly (`listSessions` returns `{ available: false, sessions: [] }` with zero spawned processes, and `createSession` / `sendMessage` explain the missing endpoint). To enable asynchronous `cli-session` dispatch and session liveness checks, launch `codex app-server --listen ws://127.0.0.1:<port>` and set `GTD_CODEX_APP_SERVER_URL` (plus optional `GTD_CODEX_APP_SERVER_TOKEN`); for remote hosts, bind loopback only and tunnel via SSH port forwarding or TLS `wss://` proxy.
- **Sidecar Lifecycle**: Manage the `managed-child` Sidecar independently via:
  ```bash
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs stop
  ```
- **Uninstall**: `node scripts/install-local.mjs --host codex --uninstall` stops the managed Codex Sidecar and removes the install directory while preserving `~/.github-task-dispatch/hosts/codex` (`dispatch.db` and `config.json`).
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository across Antigravity, OpenCode, and Codex simultaneously (单仓库请勿同时开启多端自动派发), to prevent duplicate role triggers and competing leases.

## DeepSeek Harness Desktop Support (Pull-Only / Isolated Lifecycle)

DeepSeek Harness Desktop (`dsh`) uses an isolated installation and data lifecycle and operates strictly in `pull-only` mode (`livenessProbe: 'none'`):

- **Install**: `node scripts/install-local.mjs --host deepseek-harness` installs into `~/.github-task-dispatch/installs/deepseek-harness` without touching `~/.dsh/`, `~/.codex/`, `~/.config/opencode/`, or `~/.gemini/`.
- **Dual Directory Isolation (`DSH_HOME` vs `dataDir`)**: Never redirect `DSH_HOME` to the GTD data directory (`DSH_HOME` holds DeepSeek Harness's own credentials, profiles, and sessions under `~/.dsh`). Keep GTD state (`dispatch.db`, `config.json`, `sidecar.lock`) strictly isolated under `~/.github-task-dispatch/hosts/deepseek-harness` via `GITHUB_TASK_DISPATCH_DATA_DIR`.
- **MCP Registration (`cordis.patch.yml`)**: Merge `config.servers.github-task-dispatch` from `adapters/deepseek-harness/deepseek-harness-mcp.template.yml` into your `mcp-manager` entry in `cordis.patch.yml` (expand `~` / `$HOME` to your absolute home path). Because Cordis patch replaces the whole `config` block, always merge into existing `servers` rather than overwriting other MCP servers. On macOS, if `dsh` is not on `PATH`, the bundled CLI is at `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`.
- **Verified Capability Matrix (`0.2.2-rc.2`)**:
  - `desktop`: Locked exclusively by the Electron app (`profile "desktop" is managed exclusively by the Electron application`) with no public headless session injection or listing API.
  - `web`: Runs an authenticated local server (`401 unauthorized` without its ephemeral token) with no public Desktop attach protocol.
  - `headless`: One-shot task execution that disables account credentials and `mcp-manager`, incompatible with interactive session dispatch.
  - `acp` / `sdk`: Per-client stdio JSON-RPC subprocesses that exit on stdin close, do not attach to the running Desktop UI, and do not load `dsh-mcp-manager`.
  - Therefore `deepseekHarnessAdapter` honestly declares `dispatchTransport: 'pull-only'` and `livenessProbe: 'none'` (`pool`, `per-role`, and `ephemeral` routes degrade to `pending_pane` with desktop notifications, and tasks are pulled via `active-pane` / `notify-only` / MCP).
- **Sidecar Lifecycle**: Manage the `managed-child` Sidecar independently via:
  ```bash
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs stop
  ```
- **Uninstall**: `node scripts/install-local.mjs --host deepseek-harness --uninstall` stops the managed DeepSeek Harness Sidecar and removes the install directory while preserving `~/.github-task-dispatch/hosts/deepseek-harness` (`dispatch.db` and `config.json`).
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository across Antigravity, OpenCode, Codex, and DeepSeek Harness simultaneously (单仓库请勿同时开启多端自动派发), to prevent duplicate role triggers and competing leases.
