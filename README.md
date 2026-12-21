# GitHub Task Dispatch

> Role-aware GitHub task dispatcher, multi-coder worker pool scheduler, and Factory v3 Stage Kanban for Antigravity, [Codex](#chatgpt--codex-desktop), OpenCode and DeepSeek Harness.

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

多宿主统一架构、`HostAdapter` 能力契约、DeepSeek 侧栏投递链路、安装重启流程和验收清单见 [Host Adapter Architecture](docs/host-adapter-architecture.md)。

三端共用 `rules/AGENTS.md` 这份会话级 Agent Rules 和同一套消息信封。Antigravity、ChatGPT / Codex、DeepSeek Harness 的加载入口分别由宿主适配，规则内容与 Control 回传要求保持一致，消息正文不再重复注入回复指令。运行时解析在 `src/shared/channels/control-contract.mjs`，开发说明见 [Control Channel Contract](docs/control-channel-contract.md)。DeepSeek 原生侧栏只负责当前会话注入和助手回复回传，Slack 发送、线程锚定和去重仍由共享核心处理。

## Core Capabilities

1. **2-Layer SQLite Isolation (`node:sqlite`, WAL)**: Layer 1 caches GitHub facts once per repo via ETag (`304 Not Modified` uses zero quota); Layer 2 isolates unread counts, label transition epochs, worker occupancies, and dispatch logs strictly by `subscription_id`.
2. **Compound Rules + Rework Re-Entry**: Supports `allLabels` (AND), `anyLabels` (OR), and `excludeLabels` (NOT, e.g. `stage:blocked`). Stateful `label_epochs` re-triggers reliably when a task exits and re-enters a stage (such as `stage:judge -> rc:split -> stage:work`).
3. **Multi-Coder Worker Pool + Native `factory:lease` & `mode:best-of-2`**:
   - Skips normal issues with an active non-expired `<!-- factory:lease ... -->`.
   - Routes each slot (`default`, or `candidate-a` + `candidate-b` for `mode:best-of-2`) to idle Pool members sorted by priority (`P0 > P1 > P2 > P3`), matching `cap:*` capabilities and preferring heterogeneous `modelFamily` pairs.
   - Enforces `maxConcurrent` backpressure with queued retry when all eligible workers are busy, releasing automatically on stage exit or TTL expiration.
4. **Native `blocked_by` DAG Ready Queue & Cycle Detection**:
   - Syncs GitHub native Issue Dependencies (`GET /repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by` with pagination) into SQLite (`issue_dependencies`, schema `v6`), degrading gracefully on `404`/`403` without blocking normal dispatch.
   - Gates `stage:work` candidates before priority sorting: issues with any open, non-`stage:done` blocker are deferred cleanly (zero slot occupancy, zero failed/retry consumption) and auto-unlock as soon as upstream blockers close, reach `stage:done`, or lose the edge.
   - Runs repo-wide Tarjan SCC cycle detection (`dependencyState: 'cycle'`) and sends deduplicated Control alerts for cycles or newly-added blockers on already-running tasks (without killing active worktrees).
   - Supports optional `strictPriorityBarrier` (default `false` for maximum parallel throughput; when `true`, defers lower-priority `stage:work` dispatch while higher-priority tasks remain in `stage:work` / `stage:judge` / `stage:merge-queue`).
5. **One-Click `factory/config.json` Import**: Reads local or remote `factory/config.json` to configure Control / Planner / Sensor / Worker Pool / Judge in seconds without losing existing `conversationId` bindings.
6. **Single-Account & Multi-Account Support**: Configurable `allowSelfWakeMarkers` handles `<!-- wake:<agentId>:<delivery> -->` markers authored by bots or GitHub Actions under the same login while guarding against self-loops.
7. **Role Playbooks & Model Fallback Cascade**: Injects role playbook paths, branch hints, and `<!-- factory:human-override -->` alerts; cascades across `fallbackModels` on quota/rate-limit errors (`429`).
8. **Interactive MCP App Stage Kanban**: Single-file React UI (`dist/app.html`) powered by `@modelcontextprotocol/ext-apps` with adaptive Board view, readonly `dependencyState` / `blockedByOpen` badges, Task Timeline & Inspector (Dry-Run + confirmed GitHub reply), Worker Pool bindings, and Dispatch Health logs.
9. **Multi-User Territory Sharding (`rules.assignees` / `rules.unassignedOnly`) & Readback Backoff**:
   - Supports optional per-subscription territory filtering by GitHub `assignees` (case-insensitive) and/or `unassignedOnly` (union semantics when both are set: matches unassigned items OR items intersecting `rules.assignees`; default empty matches all open items).
   - Performs optimistic `factory:lease` claim + immediate remote `assignees` and comment readback backoff when sharding or `claimReadback` is active, distinguishing concurrent instances by `subscriptionId` + `instanceId` + `nonce` (safe even under a shared GitHub login).
10. **Scoped Single-Machine Multi-Account GitHub Isolation (`gh-cli` / `token`), `$GTD github exec` & Identity Readback Assertions**:
   - Binds isolated GitHub accounts (`gh-cli` via `gh auth status` discovery or fine-grained PAT `token` in `0o600` `channel-secrets.json`) per repository, role subscription, or Worker Pool member (`poolMember -> subscription -> repo -> system default gh`).
   - Fails closed (`github_account_auth_failed`) on missing/expired scoped credentials instead of falling back to default `gh`, injects `gh_account` in `gtd: task` frontmatter, executes isolated `gh`/`git` via `$GTD github exec`, and hard-audits `factory:lease`, PR author, and Judge review/comment identities (auto-blocking mismatches with `stage:blocked` and UI/Control alerts).

## Multi-User Territory Sharding & Dual-Layer Slack Topology (1-5 Developers)

在不引入中心 DB、OAuth 网关或 Slack RBAC 服务的前提下，团队（1-5 人 + 多 GitHub 账户 + 多 Agent）可基于 GitHub 唯一真相源按以下约定协作：

- **Territory Filtering Semantics (`rules.assignees` / `rules.unassignedOnly`)**:
  - Default (`assignees: []`, `unassignedOnly: false`): matches all open tasks (single-machine behavior).
  - `assignees: ["alice"]` only: matches items whose GitHub `assignees` intersect `["alice"]`.
  - `unassignedOnly: true` only: matches items with zero assignees.
  - Both set (`assignees: ["alice"]`, `unassignedOnly: true`): union semantics — matches unassigned items OR items assigned to `alice`. Claiming an unassigned item adds `alice` (when `authLogin` is in `rules.assignees`) and reads back remote `assignees` + `factory:lease` to back off automatically on race conflicts.
- **GitHub Native Hard Gates (Required for Multi-User Safety)**:
  - Enable **Branch Protection** on `main` (require PR + status checks passing + dismiss stale reviews).
  - Enforce required **CI** workflows (`typecheck` / `build` / `test` / `static-hygiene`).
  - Configure **`CODEOWNERS`** for sensitive paths and require **cross-account Review** (author account cannot self-approve its own PR).
- **Three Recommended Deployment Topologies**:
  - **Mode A (Single Controller Host)**: One shared workstation runs Control / Planner / Sensor / Worker Pool / Judge under a team or maintainer setup.
  - **Mode B (Central Control + Judge, Distributed Developer Workers)**: One host runs Control + Judge (or CI/merge queue), while each developer runs local Worker subscriptions sharded by `rules.assignees: ["<my-github>"]` (optionally with `unassignedOnly: true` for pickup).
  - **Mode C (Fully Sharded Peer Hosts)**: Each developer runs their own Sidecar locally with `rules.assignees: ["<my-github>"]` across Control/Worker/Judge roles and relies on GitHub native Branch Protection + `CODEOWNERS` for merge control.
- **Dual-Layer Slack Topology**:
  - **Shared Repo Layer (`#ctrl-<repo>`)**: Uses existing Thread-per-Task anchoring (`task_channel_threads`) for spec, blockers, and merge-queue coordination visible to the team.
  - **Personal Layer (DM or `#ctrl-<repo>-<user>`)**: Bind each developer's personal `humanChannel` DM or private channel as needed for personal Worker/Control notifications without duplicating shared task threads.
- **Stage 2 Escalation Thresholds (When to Outgrow Local Sidecar)**:
  - Consider centralizing orchestration (Stage 2) if you hit: **5+ active developers** contending frequently on shared unassigned queues, **single-controller offline bottlenecks** stalling `stage:merge-queue` / `stage:judge`, or hard requirements for **Slack-side RBAC / approval enforcement** beyond GitHub native Branch Protection.

## Single-Machine Multi-Account Isolation & Security Boundaries

当同一台开发机需要以多个 GitHub 身份运行不同角色（例如 Worker 账号提 PR，独立 Judge 账号审查并批准）时，可启用单机多账户作用域隔离：

- **凭证来源 (`gh-cli` / `token`)**：
  - `gh-cli`：在侧栏 **仓库设置 → GitHub 账户 → 一键发现并绑定 gh 账户**（或执行 `$GTD github account discover` / `add --source gh-cli`），动态读取本机 `gh auth token` 并通过 `GET /user` 校验 `login`。
  - `token`：录入细粒度 PAT（提交后立即清空输入框，密文仅写入 `0o600` 权限的本地 `channel-secrets.json`，`config.json` 与 `ui_get_state` 零明文返回）。
- **作用域优先级与 Fail-Closed**：严格按 `poolMember.githubAccountId -> subscription.githubAccountId -> repo.githubAccountId -> 系统默认 gh` 解析；已显式绑定账号若失效（`401`）或缺失，同步、派发与认领直接失败阻断，绝不静默回退到系统默认 `gh`。若仓库启用多账号策略且 `Judge` 与 `Worker` 解析到同一 `@login`，UI 会给出非阻断提示。
- **子进程隔离与 `$GTD github exec`**：Sidecar 与调度器通过 `runGh` 为子进程注入独立 `GH_TOKEN` / `GH_ENTERPRISE_TOKEN` 与 `GH_HOST`；当 `gtd: task` frontmatter 携带 `gh_account: <id>` 时，Agent 必须通过 `$GTD github exec --account <id> -- <gh|git> ...` 执行所有 `gh`/`git` 操作（`git` 使用 `GIT_TERMINAL_PROMPT=0` 与临时 `GIT_CONFIG_COUNT` 凭据助手，不污染 `.git/config`）。
- **身份回读硬断言**：每次同步与审计都会回读开放任务的 `factory:lease` 评论作者、PR 创建作者与 Judge Review / 验收评论作者，并与对应角色解析的 `@login` 严格比对；发生串号时自动打上 `stage:blocked` 标签、拦截后续验收与合入，并在 Control 频道与侧栏任务/工位 UI 中高亮告警。
- **安全边界（重要）**：单机多账户隔离仅用于**防止同机多角色/多仓库协作时的误用串号**，**不能替代 OS 级强沙箱**（同机同一 OS 用户下的本地进程与 Agent 仍可访问同用户的本地配置文件或 keyring）。若处于不可信代码或零信任场景，请采用 #104 的 **Mode B（中心 Control+Judge + 开发者各自隔离机器/容器）** 或 **Mode C（全分片独立宿主机/容器）** 部署。
- **后续可扩展性 (`source: "github-app"`)**：凭证解析层（`CREDENTIAL_SOURCE_HANDLERS`）已按 `source` 策略分发抽象，后续可直接扩展 `source: "github-app"`（GitHub App Installation Token 自动轮换），无需改动 `$GTD github exec` 与下游调度链路。

## Commands

By default, `npm run install:local` installs for Antigravity. For [Codex](#chatgpt--codex-desktop), use `npm run install:local -- --host codex`.

```bash
npm install
npm run typecheck
npm run build
npm test
npm run install:local
```

针对其他宿主可以显式指定适配器。

```bash
npm run install:local -- --host codex
npm run install:local -- --host deepseek-harness
npm run install:local -- --host opencode
```

## Unified Host Architecture

运行时只使用一套共享核心和 `HostAdapter` 能力契约。核心代码依赖 `dispatchTransport`、`livenessProbe`、`uiSurface`、`sidecarHost` 和 `sidecarControl`，不按具体宿主 ID 分支。宿主适配器负责会话识别、运行时路径、投递方式、工具链信息和生命周期边界。DeepSeek 的原生侧栏桥接只转换宿主协议，不复制 Slack 或任务看板业务。

| 宿主 | 投递方式 | UI 入口 | Sidecar 管理 |
| --- | --- | --- | --- |
| Antigravity | `cli-session` | MCP Apps 侧栏 | 宿主原生 |
| Codex | `cli-session` | MCP Apps 侧栏 | 插件生命周期 |
| DeepSeek Harness | `pull-only` | 原生侧栏 | 插件生命周期 |
| OpenCode | `cli-session` | 外部或无 | 外部命令 |

详细契约、适配边界、DeepSeek 投递链路和新增宿主流程见 [Host Adapter Architecture](docs/host-adapter-architecture.md)。

## Install, Restart and Acceptance

安装或更新后，重新打开对应的插件入口。Codex 的最后一个 MCP 进程退出时会结束 managed-child Sidecar，新 MCP 进程会清理旧租约并启动当前 bundle。DeepSeek Harness 的原生插件生命周期会同步结束旧 Sidecar 并在新 MCP 连接建立后拉起新进程。反重力仍由宿主的原生 Sidecar 管理。只有手动停止 Sidecar 时才需要通过 `sidecar-ctl.mjs start` 恢复。

```bash
npm run typecheck
npm run build
npm test
npm run install:local -- --host codex
npm run install:local -- --host deepseek-harness
```

验收时确认 Codex 和 DeepSeek 的 stdio `tools/list` 都只返回以下五个工具，且 Codex 只保留一个插件入口。

```text
open_task_dispatch
window_handshake
ui_get_state
ui_action
ui_channel_action
```

## Configuration Data Directory

Runtime config (`config.json`) and the SQLite database (`dispatch.db`) live outside Git in the host's data directory. Codex uses `~/.github-task-dispatch/hosts/codex`. Antigravity uses `~/.gemini/config/plugin-data/github-task-dispatch/` or `~/.gemini/antigravity/plugin_data/github-task-dispatch/`. Set `GITHUB_TASK_DISPATCH_DATA_DIR` to override the directory. GitHub authentication uses the local `gh` CLI by default, and optionally scoped `gh-cli` / PAT (`token`) accounts configured per repo or role. GitHub PAT secrets and Slack credentials live in a separate local `channel-secrets.json` file with owner-only permissions on POSIX systems. Keep this file private.

### Slack workspace credentials

Enter a Slack App Configuration Refresh Token once per workspace when creating a bot or under **高级设置 → Slack 配置令牌**. The plugin verifies the [workspace ID returned by Slack](https://docs.slack.dev/reference/methods/tooling.tokens.rotate/) and saves the rotated credentials. New GitHub projects using the same plugin data directory reuse them. Separate desktop installations keep their own data by default.

- A bound bot selects its own workspace. A new project selects the sole available workspace automatically. If several are available, select the intended workspace by name and ID. Choose **添加其他工作区** to add a new one.
- Automatic bot creation and permission upgrades use the selected workspace's credentials. Existing bots use their own bot tokens for channel messages. Each workspace refreshes independently. After revocation, update only the affected workspace. Clearing its configuration token leaves bot credentials, repository bindings and channels intact.
- Existing configuration credentials with a workspace ID migrate on first use. An entry without a verified ID is never assigned to a known workspace by name or repository. If prompted, verify a fresh token for that workspace. The panel shows masked tokens only.

## OpenCode Desktop Support (Isolated Lifecycle)

OpenCode Desktop (`opencode-cli`) uses an isolated installation and data lifecycle completely separate from Antigravity:

- **Install**: `node scripts/install-local.mjs --host opencode` installs into `~/.github-task-dispatch/installs/opencode` without touching `~/.config/opencode/` or `~/.gemini/`.
- **Data Directory**: Isolated under `~/.github-task-dispatch/hosts/opencode` (`dispatch.db`, `config.json`, `sidecar.lock`).
- **MCP Registration**: Register the MCP server manually using `adapters/opencode/opencode-mcp.template.json` (replace literal `~` with your expanded `$HOME` absolute path, because Node `spawn` and `path.resolve` do not expand `~`) or the `opencode-cli mcp add` command printed by the installer (with `GTD_HOST_ID=opencode` and `GITHUB_TASK_DISPATCH_DATA_DIR=~/.github-task-dispatch/hosts/opencode`). On macOS, if `opencode-cli` is not on `PATH`, invoke `/Applications/OpenCode.app/Contents/Resources/opencode-cli`.
- **Auth & Lifecycle Notes**: By default, `opencodeAdapter` discovers the running OpenCode Desktop service via `opencode-cli service status` and invokes `opencode-cli api ...` without `--server` so the official CLI handles `service.json` authentication directly (never triggers `service.ensure` when `stopped`, though an unavoidable narrow TOCTOU window exists if OpenCode Desktop exits between `service status` and `api` since `opencode-cli v2.6.4` has no `--no-start` flag). If you explicitly set `OPENCODE_SERVER_URL` or `GTD_OPENCODE_SERVER_URL` to a password-protected server, also set `OPENCODE_PASSWORD` in the environment.
- **Sidecar Lifecycle**: When `dispatchEnabled` is enabled, the native sidebar/MCP server automatically starts and recovers the `managed-child` Sidecar (and the panel banner provides a 1-click start CTA). Use `sidecar-ctl.mjs` to manually pause (`stop`), resume (`start`), or inspect (`status`) it independently:
  ```bash
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/opencode/adapters/opencode/sidecar-ctl.mjs stop
  ```
- **Uninstall**: `node scripts/install-local.mjs --host opencode --uninstall` stops the managed OpenCode Sidecar and removes the install directory while preserving `~/.github-task-dispatch/hosts/opencode` (`dispatch.db` and `config.json`).
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository in both Antigravity and OpenCode simultaneously (单仓库请勿同时开启双端自动派发), to prevent duplicate role triggers and competing leases.

## ChatGPT / Codex Desktop

### Install or update the native plugin

If GitHub Task Dispatch appears only in MCP settings, the old setup registered a standalone server. Codex needs a plugin installation to show **Plugins > Installed > GitHub Task Dispatch** and load its five skills.

Use Node.js 22.5+ and a Codex CLI with `codex plugin add` support. The installer detects the macOS desktop CLI automatically. Set `GITHUB_TASK_DISPATCH_CODEX_BIN` to use another binary.

On a fresh checkout, run `npm ci` first. For both installation and updates, run these commands from the repository root.

```bash
npm run build
npm run install:local -- --host codex
```

The [Codex installer](scripts/codex-plugin.mjs) builds `plugin.json`, `mcp.json`, the icon, the board and five host-specific skills in `~/.github-task-dispatch/installs/codex`. It merges one entry into `~/.agents/plugins/marketplace.json`, reuses the existing marketplace name or creates `gtd-local`, then runs `codex plugin add`.

**Keep a single registration.** The installer checks the cached files before removing a matching legacy server. It stops on a conflicting source, an alias for the same script, or custom settings such as tool restrictions. Review the conflict before retrying. Do not run `codex mcp add`, add a second TOML entry or copy the five skills into a global skills directory.

### Open the board in a conversation

In a local Codex conversation, open **New tab** in the right panel and choose **GitHub Task Dispatch**. The board opens for the conversation's connected repository. If the conversation has no repository yet, the panel offers repository setup. If the app was open during an update and the entry is missing, restart the desktop app to reload its tool list.

The [Codex adapter](src/shared/hosts/adapters/codex-adapter.mjs) declares one [conversation panel entrypoint](https://developers.openai.com/plugins/build/extensions#sidebar-apps) on `open_task_dispatch`. Codex calls that same tool with `{}` when the user selects the entry. The existing plugin supplies the MCP App and its board resource.

### Troubleshoot the setup panel

- With auto-dispatch enabled, the Codex MCP server starts Sidecar automatically. All windows using the same Codex data directory share one process. While at least one Codex MCP connection is open, it checks the process every 2.5 seconds and restarts it after an unexpected exit. When the last Codex plugin process exits, it pauses and stops the managed Sidecar. The next plugin process removes stale owner records, stops any old Sidecar and starts a clean process. Repeated crash launches within a minute are spaced at least 5, 10, 20, then 30 seconds apart. A live process with an overdue heartbeat is reported for inspection.
- `sidecar-ctl.mjs stop` pauses automatic recovery across windows and restarts. Use **启动 Sidecar** or `sidecar-ctl.mjs start` to resume. Turning off auto-dispatch suspends automatic launches and leaves a running service available for manual work. Set `GTD_NO_SIDECAR_AUTOSTART=1` on an MCP process to opt that process out of supervision.
- The GitHub account and repository lookups retry once after a temporary disconnection such as `EOF`. If the list still fails, use the refresh button beside search. You can still select the detected workspace or type `owner/name`. The panel only shows repository visibility after GitHub provides it.
- If GitHub rejects your login, run `gh auth login` and refresh. For a rate limit, wait before retrying. Reinstalling the plugin will not resolve these errors.

### Verify installation and check for duplicates

| Check | Expected result after installation and after a second install |
| --- | --- |
| `codex plugin list --json` | One enabled entry for `github-task-dispatch` in `installed`. The default ID is `github-task-dispatch@gtd-local`. |
| `codex mcp list` | One enabled `github-task-dispatch` server running `src/server/mcp-server.mjs` from the plugin cache. |
| MCP `tools/list` | Exactly one `thread` entry in `_meta["openai/ui"].entrypoints` across the five tools. It belongs to `open_task_dispatch` and points to `_meta.ui.resourceUri`. |
| Codex configuration | One enabled plugin entry and no standalone `[mcp_servers.github-task-dispatch]` section in `config.toml`. |
| New Codex chat | Each skill below appears once under `github-task-dispatch`. If the desktop list is stale, reopen the app. |

| Skill | Representative CLI command |
| --- | --- |
| `dispatch-setup` | `repo list` |
| `dispatch-roles` | `window identify` |
| `dispatch-tasks` | `task list` |
| `dispatch-channel` | `channel list` |
| `dispatch-diagnostics` | `status` |

Run the following smoke check in a POSIX shell. It uses a temporary data directory so window identification leaves the live session binding intact.

```bash
(
  set -eu
  check_dir=$(mktemp -d)
  trap 'rm -rf "$check_dir"' EXIT
  export GTD_HOST_ID=codex GITHUB_TASK_DISPATCH_DATA_DIR="$check_dir"
  cli="$HOME/.github-task-dispatch/installs/codex/bin/dispatch.mjs"
  node "$cli" repo list
  node "$cli" window identify --conversation "$(node -p 'crypto.randomUUID()')" --host codex
  node "$cli" task list
  node "$cli" channel list
  node "$cli" status
)
```

For MCP, check `tools/list` over stdio. The model can call `open_task_dispatch` and `window_handshake`. Only the app calls `ui_get_state`, `ui_action` and `ui_channel_action`. The board resource is `ui://task-dispatch/app.html`. The [installer tests](test/codex-plugin.test.mjs) cover repeat installation, conflict detection, rollback and uninstall.

<details>
<summary>Earlier desktop installation checks for v1.0.0</summary>

The desktop app-server's `plugin/installed` response contained the same single enabled plugin globally and for the project. Reinstallation kept one bundled MCP server and one conversation panel entry. The installed bundle and Codex cache both passed checks for all five skill commands, all five MCP tools, the board resource and recovery from a simulated GitHub `EOF`. Type checking and the build passed, and all 346 tests passed.

In the desktop app, both open panels displayed 30 repositories without alerts after a refresh. They shared one running Codex Sidecar. The checks left repository connections and auto-dispatch settings unchanged. Restart the desktop app to load updated MCP code in sessions that were already running during installation.

The production dependency audit previously reported a high-severity advisory for Zod 3.25.76 ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)); this was resolved in PR #56 by upgrading `zod` to `^4.6.7`.

</details>

The local stdio transport was verified separately in a temporary Codex profile. Two installations produced one enabled plugin, one MCP server and one board entry. The real CLI with a simulated model completed new, resumed and queued turns. Submitting the same event twice while the thread was busy produced one queued turn. See the [adapter tests](test/codex-adapter.test.mjs) and [receipt tests](test/host-delivery.test.mjs).

### Data, optional auto-dispatch and uninstall

- **Data**. Keep `CODEX_HOME` for Codex itself. The bundled MCP server and skill commands share `~/.github-task-dispatch/hosts/codex` by default. To inspect this state directly, run `GTD_HOST_ID=codex node "$HOME/.github-task-dispatch/installs/codex/bin/dispatch.mjs" status`. If you override `GITHUB_TASK_DISPATCH_DATA_DIR`, use the same value for installation and manual commands.
- **Export only**. Setting `GITHUB_TASK_DISPATCH_INSTALL_DIR` to a non-default directory produces a standalone bundle without modifying the personal marketplace or Codex configuration. The manual `adapters/codex/codex-mcp.template.toml` is only for standalone MCP use.
- **Local dispatch**. GTD starts `codex app-server --listen stdio://` on demand. The CLI uses your local Codex login and existing workspace permissions. Set `GITHUB_TASK_DISPATCH_CODEX_BIN` only to override the executable. No listening port, endpoint URL or separate access token is needed. Older WebSocket settings are ignored. Slack Socket Mode remains independent.
- **Session routing**. GTD resumes a bound thread or creates a new one for an ephemeral task. Only an explicit active-writer conflict for that same thread allows `thread/queue/add` in the same process. This experimental API requires a compatible Codex CLI. If unavailable, update the CLI or release the thread before retrying. GTD never redirects a busy thread to another conversation or auto-approves interactive requests.
- **Receipts**. An accepted turn is shown as 处理中 and a queued one as 已排队. The child exits after a direct turn ends or immediately after a queue acknowledgement. The existing Sidecar tick checks outstanding receipts in a batch. Idle polling launches no Codex process. An ambiguous submission or a missing receipt after 10 minutes is shown as 待确认. Check the original thread before taking further action. No automatic resend occurs in this state.
- **Unified host contract**. Every host implements the same `HostAdapter` contract and declares orthogonal capabilities for transport, liveness, UI surface, lifecycle hooks and Sidecar ownership. Runtime code consumes those capabilities and adapter methods for the default view, toolchain extras and session source. Concrete host IDs remain in the adapter and installer boundaries.
- **Host boundaries**. Adapters own the CLI or pull mechanism. A host can return a delivery ID, status and optional completion promise, and implement `checkDeliveries` for recovery. The shared dispatcher persists these receipts and deduplicates events. Antigravity uses `agentapi`, OpenCode uses its local server and DeepSeek Harness uses pull-only delivery. Update each installed bundle independently.
- **Upgrade an existing install**. Reinstalling updates the bundle and plugin cache, pauses and stops a managed Codex Sidecar, and leaves the data directory intact. Restart the desktop or reload the plugin so the new MCP process registers a fresh lifecycle owner. Existing panels may still show the previous tool list until they are reopened. Review old failed messages individually before retrying.
- **Sidecar lifecycle**. Use the following commands to manage the Codex Sidecar independently.
  ```bash
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/codex/adapters/codex/sidecar-ctl.mjs stop
  ```
- **Uninstall**. `npm run install:local -- --host codex --uninstall` removes the native plugin and its marketplace entry, stops the managed Codex Sidecar and deletes the source bundle. It preserves `~/.github-task-dispatch/hosts/codex` including `dispatch.db` and `config.json`.
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository across Antigravity, OpenCode, and Codex simultaneously (单仓库请勿同时开启多端自动派发), to prevent duplicate role triggers and competing leases.

## DeepSeek Harness Desktop Support (Native Sidebar / Pull-Only)

DeepSeek Harness Desktop (`dsh`) uses an isolated installation and data lifecycle and operates strictly in `pull-only` mode (`livenessProbe: 'none'`):

- **Install**: `node scripts/install-local.mjs --host deepseek-harness` installs into `~/.github-task-dispatch/installs/deepseek-harness` without touching `~/.dsh/`, `~/.codex/`, `~/.config/opencode/`, or `~/.gemini/`.
- **Native right sidebar**: The installer also registers the bundle in the `desktop` profile when the DeepSeek Harness CLI is available. The session right sidebar shows a **GitHub Task Dispatch** tab and opens the same built `dist/app.html` used by the MCP Apps hosts. DSH stores the tab per session, while the panel iframe, MCP bridge, `conversationId`, and current session workspace path are recreated for the currently selected session. Switching sessions therefore gets an independent plugin instance and state scope. Repository resolution then follows the shared workspace detection path. A workspace without a Git remote remains unresolved instead of falling back to the first configured repository.
- **Dual Directory Isolation (`DSH_HOME` vs `dataDir`)**: Never redirect `DSH_HOME` to the GTD data directory (`DSH_HOME` holds DeepSeek Harness's own credentials, profiles, and sessions under `~/.dsh`). Keep GTD state (`dispatch.db`, `config.json`, `sidecar.lock`) strictly isolated under `~/.github-task-dispatch/hosts/deepseek-harness` via `GITHUB_TASK_DISPATCH_DATA_DIR`.
- **MCP Registration (`cordis.patch.yml`)**: Merge `config.servers.github-task-dispatch` from `adapters/deepseek-harness/deepseek-harness-mcp.template.yml` into your `mcp-manager` entry in `cordis.patch.yml` (expand `~` / `$HOME` to your absolute home path). Because Cordis patch replaces the whole `config` block, always merge into existing `servers` rather than overwriting other MCP servers. On macOS, if `dsh` is not on `PATH`, the bundled CLI is at `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`.
- **Pending-pane 自动投递**: DeepSeek 侧栏每 30 秒发送活动窗格心跳，并在有 `pending_pane` 消息时以原子方式认领一条，通过 MCP Apps `ui/message` 注入当前会话。注入成功后记录为 `sent`，宿主拒绝或侧栏断开时回滚为 `pending_pane`，避免重复认领。
- **Verified Capability Matrix (`0.2.2-rc.2`)**:
  - `desktop`: Locked exclusively by the Electron app (`profile "desktop" is managed exclusively by the Electron application`) with no public headless session injection or listing API.
  - `web`: Runs an authenticated local server (`401 unauthorized` without its ephemeral token) with no public Desktop attach protocol.
  - `headless`: One-shot task execution that disables account credentials and `mcp-manager`, incompatible with interactive session dispatch.
  - `acp` / `sdk`: Per-client stdio JSON-RPC subprocesses that exit on stdin close, do not attach to the running Desktop UI, and do not load `dsh-mcp-manager`.
  - Therefore `deepseekHarnessAdapter` honestly declares `dispatchTransport: 'pull-only'` and `livenessProbe: 'none'` (`pool`, `per-role`, and `ephemeral` routes first enter `pending_pane`, 之后由当前侧栏心跳认领并注入当前会话).
- **Sidecar Lifecycle**: When `dispatchEnabled` is enabled, the native sidebar/MCP server automatically starts and recovers the `managed-child` Sidecar (and the panel banner provides a 1-click start CTA). Use `sidecar-ctl.mjs` to manually pause (`stop`), resume (`start`), or inspect (`status`) it independently:
  ```bash
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs start
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs status
  node ~/.github-task-dispatch/installs/deepseek-harness/adapters/deepseek-harness/sidecar-ctl.mjs stop
  ```
- **Plugin lifecycle**: DeepSeek Harness registers a native plugin cleanup hook. Loading or reloading the plugin pauses and stops the previous managed Sidecar before the new MCP bridge releases the lifecycle pause. This guarantees that a restarted desktop does not reuse a daemon loaded from an older bundle. The manual `sidecar.paused` marker remains independent and is never cleared by plugin reload.
- **Uninstall**: `node scripts/install-local.mjs --host deepseek-harness --uninstall` stops the managed DeepSeek Harness Sidecar and removes the install directory while preserving `~/.github-task-dispatch/hosts/deepseek-harness` (`dispatch.db` and `config.json`).
- **Single-Repo Auto-Dispatch Warning**: Do not enable auto-dispatch (`dispatchEnabled`) for the same GitHub repository across Antigravity, OpenCode, Codex, and DeepSeek Harness simultaneously (单仓库请勿同时开启多端自动派发), to prevent duplicate role triggers and competing leases.
