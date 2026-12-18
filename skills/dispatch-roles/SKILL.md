---
name: dispatch-roles
description: Manage role subscriptions and Worker pools, bind or identify Antigravity windows, switch bound vs ephemeral window modes, and update global auto-dispatch or polling config. Use for 角色管理、Worker池、新增角色、绑定窗口、识别窗口、自动新开窗口、开关自动派发、轮询配置.
---

# Dispatch Roles, Window Binding & Config

Run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to manage custom role subscriptions, Worker pools, Antigravity window bindings, and global dispatch configuration:

- `role upsert` (`$GTD role upsert --json '<json>' [--no-sync-labels]`) & `role remove` (`$GTD role remove --sub <subscriptionId>`) - Create, update, or delete custom role and Worker pool subscriptions (`--stdin` or `--repo`/`--unit`/`--all-labels` flags also supported; referenced missing GitHub labels are additively synced by default).
- `window bind` (`$GTD window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--nonce <token>]`) - Bind a fixed window (`--mode bound`, auto-reads `$ANTIGRAVITY_CONVERSATION_ID` when omitted) or switch a role/slot to automatic new window per task (`--mode ephemeral`). Control typically uses a fixed bound window, while Planner, Sensor, Worker, and Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `window identify` (`$GTD window identify [--conversation <id>] [--nonce <token>] [--workspace <path>]`) - Register the active window identity and workspace context for the current session-isolated sidebar pane.
- `config update` (`$GTD config update [--dispatch-enabled true|false] [--poll-interval <sec>] [--channel-poll-interval <sec>] [--default-model <m>] [--fallback-models <a,b>]`) - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`), polling intervals, and default/fallback models.
