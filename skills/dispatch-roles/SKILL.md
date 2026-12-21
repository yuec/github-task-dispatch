---
name: dispatch-roles
description: Manage role subscriptions and Worker pools, identify or bind chat windows across Antigravity, Claude, ChatGPT/Codex, and MCP hosts, switch bound vs ephemeral window modes, and update global auto-dispatch or polling config. Use for 角色管理、Worker池、新增角色、绑定窗口、识别窗口、自动新开窗口、开关自动派发、轮询配置.
---

# Dispatch Roles, Window Binding & Config

Use `window_handshake` (cross-host MCP tool) for interactive `gtd: handshake` (`action: identify` / `action: bind`) window handshakes, and run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to manage custom role subscriptions, Worker pools, window bindings, and global dispatch configuration:

- `window_handshake` (`window_handshake({ action: "identify" | "bind", nonce?, subscriptionId?, memberId?, model?, fallbackModels?, conversationId?, workspacePath?, host? })`) - Primary cross-host MCP handshake for Antigravity, Claude, ChatGPT/Codex, and generic MCP desktop clients (map `gtd: handshake` frontmatter `sub`, `member`, `model`, `fallback`, `nonce` directly); hooks/metadata/env resolve the active session when omitted, and returns `needsCliFallback: true` only when shell CLI fallback (`window identify` / `window bind`) is required.
- `role upsert` (`$GTD role upsert --json '<json>' [--member <id>] [--github-account <id> | --clear-github-account] [--assignees <a,b>] [--unassigned-only] [--no-sync-labels]`) & `role remove` (`$GTD role remove --sub <subscriptionId>`) - Create, update, or delete custom role and Worker pool subscriptions (`--stdin` or `--repo`/`--unit`/`--all-labels`/`--assignees`/`--unassigned-only` flags also supported; referenced missing GitHub labels are additively synced by default).
- `window bind` (`$GTD window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--nonce <token>] [--host <adapter>]`) - Bind a fixed window (`--mode bound`, auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID` when omitted) or switch a role/slot to automatic new window per task (`--mode ephemeral`). Control typically uses a fixed bound window, while Planner, Sensor, Worker, and Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `window identify` (`$GTD window identify [--conversation <id>] [--nonce <token>] [--workspace <path>] [--host <adapter>]`) - CLI fallback to register the active window identity and workspace context for the current session-isolated sidebar pane (auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID`).
- `config update` (`$GTD config update [--dispatch-enabled true|false] [--poll-interval <sec>] [--channel-poll-interval <sec>] [--default-model <m>] [--fallback-models <a,b>]`) - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`), polling intervals, and default/fallback models.

## Scoped GitHub Identities & Wrapper Execution

- `github account list` (`$GTD github account list`) - List registered GitHub accounts (non-sensitive metadata and bindings only).
- `github account discover` (`$GTD github account discover [--host <hostname>]`) - Discover accounts currently logged into local `gh auth status`.
- `github account add` (`$GTD github account add [--id <id>] [--source gh-cli|token] [--host <hostname>] [--login <user>] [--token-stdin]`) - Verify credentials via `GET /user` and register an isolated GitHub account (`0o600` secret storage; never echoes tokens).
- `github account verify` (`$GTD github account verify (--id <id> | --all)`) - Live-verify stored GitHub account credentials (fail-closed on expiry or login mismatch).
- `github account remove` (`$GTD github account remove --id <id> [--unbind]`) - Unregister a GitHub account and remove any stored credential.
- `github exec` (`$GTD github exec --account <id> -- <gh|git> <args...>`) - Execute `gh` (with isolated `GH_TOKEN`/`GH_HOST`) or `git` (with `GIT_TERMINAL_PROMPT=0` and ephemeral `GIT_CONFIG_COUNT` credential helper calling `gh auth git-credential`, zero `.git/config` mutation) under the exact bound account. Always use this wrapper whenever `gtd: task` frontmatter specifies `gh_account: <id>`.

## Multi-User Territory Sharding & Topologies (1-5 Developers)

- **Territory Rules**: Configure `rules.assignees` (`--assignees alice,bob`) and/or `rules.unassignedOnly` (`--unassigned-only`) on subscriptions. Leaving both unset matches all open items; setting both uses union semantics (`unassigned OR intersects(assignees)`). Sharded dispatches automatically enable `factory:lease` + remote readback backoff (`subscriptionId` / `instanceId` / `nonce`).
- **GitHub Native Gates**: Enable Branch Protection on `main`, required CI checks, `CODEOWNERS`, and cross-account PR reviews (no self-approval).
- **Deployment Modes**: Mode A (single controller host) | Mode B (central Control+Judge + per-developer local sharded Workers) | Mode C (fully sharded per-developer hosts).
- **Dual-Layer Slack Topology**: Keep shared `#ctrl-<repo>` (Thread-per-Task) for team coordination and use personal DM / `#ctrl-<repo>-<user>` via `humanChannel` when individual notification isolation is needed.
- **Stage 2 Escalation Triggers**: Upgrade beyond local Sidecars when reaching 5+ high-frequency contenders, controller offline stalls, or strict Slack-side approval RBAC requirements.
