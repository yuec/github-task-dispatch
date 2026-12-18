---
name: dispatch-roles
description: Manage role subscriptions and Worker pools, identify or bind chat windows across Antigravity, Claude, ChatGPT/Codex, and MCP hosts, switch bound vs ephemeral window modes, and update global auto-dispatch or polling config. Use for 角色管理、Worker池、新增角色、绑定窗口、识别窗口、自动新开窗口、开关自动派发、轮询配置.
---

# Dispatch Roles, Window Binding & Config

Use `window_handshake` (cross-host MCP tool) for interactive `[GitHub Task Dispatch Identify]` and `[GitHub Task Dispatch Bind]` handshakes, and run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to manage custom role subscriptions, Worker pools, window bindings, and global dispatch configuration:

- `window_handshake` (`window_handshake({ action: "identify" | "bind", nonce?, subscriptionId?, memberId?, conversationId?, workspacePath?, host? })`) - Primary cross-host MCP handshake for Antigravity, Claude, ChatGPT/Codex, and generic MCP desktop clients; hooks/metadata/env resolve the active session when omitted, and returns `needsCliFallback: true` only when shell CLI fallback (`window identify` / `window bind`) is required.
- `role upsert` (`$GTD role upsert --json '<json>' [--no-sync-labels]`) & `role remove` (`$GTD role remove --sub <subscriptionId>`) - Create, update, or delete custom role and Worker pool subscriptions (`--stdin` or `--repo`/`--unit`/`--all-labels` flags also supported; referenced missing GitHub labels are additively synced by default).
- `window bind` (`$GTD window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--nonce <token>] [--host <adapter>]`) - Bind a fixed window (`--mode bound`, auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID` when omitted) or switch a role/slot to automatic new window per task (`--mode ephemeral`). Control typically uses a fixed bound window, while Planner, Sensor, Worker, and Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `window identify` (`$GTD window identify [--conversation <id>] [--nonce <token>] [--workspace <path>] [--host <adapter>]`) - CLI fallback to register the active window identity and workspace context for the current session-isolated sidebar pane (auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID`).
- `config update` (`$GTD config update [--dispatch-enabled true|false] [--poll-interval <sec>] [--channel-poll-interval <sec>] [--default-model <m>] [--fallback-models <a,b>]`) - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`), polling intervals, and default/fallback models.
