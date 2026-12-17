---
name: dispatch-setup
description: Open the GitHub Task Dispatch Kanban sidebar, connect repositories, import Factory v3 configs, apply presets, initialize standard labels and local factory scaffolds, update polling/dispatch config, or bind Antigravity windows to roles and Worker pool members. Use for 打开看板、接入仓库、导入Factory、初始化标签、应用模板、绑定窗口、开关自动派发.
---

# Dispatch Setup & Window Binding

Use `open_task_dispatch` (MCP UI entrypoint) to open or focus the Kanban pane, and run `node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs` (`GTD`) for setup and binding operations:

- `open_task_dispatch(repo?, subscriptionId?, view?)` - MCP UI tool to open the GitHub Task Dispatch Kanban sidebar/pane (call with `{}` by default).
- `repo list` (`$GTD repo list [--workspace <path>]`) - Inspect connected repositories, current role subscriptions, and workspace detection context.
- `repo connect` (`$GTD repo connect --repo <owner/repo> [--local-path <dir>] [--no-sync]`) - Smart-connect a repository (`owner/name`) and auto-import `factory/config.json` when present.
- `repo upsert` (`$GTD repo upsert --repo <owner/repo> [--alias <a>] [--local-path <dir>]`) & `repo remove` (`$GTD repo remove --repo <owner/repo|id>`) - Add, update, or remove custom repository entries.
- `factory import` (`$GTD factory import [--repo <owner/repo>] [--local-path <dir>] [--dry-run]`) - Import Factory v3 roles and Worker pools from the current workspace or specified local `factory/config.json`.
- `factory preset` (`$GTD factory preset --repo <owner/repo> --preset <simple|factory-v3> [--replace-existing]`) - Apply `simple` (label-less Coder + Reviewer) or `factory-v3` (5-role pipeline) without modifying repository files.
- `factory init` (`$GTD factory init --repo <owner/repo> [--local-path <dir>] [--dry-run] [--overwrite]`) - Preview (`--dry-run`) then execute to idempotently create 23 standard Factory v3 GitHub labels and local `factory/` scaffold files (never commits or pushes).
- `role upsert` (`$GTD role upsert --json '<json>'`) & `role remove` (`$GTD role remove --sub <subscriptionId>`) - Create, update, or delete custom role/worker pool subscriptions (`--stdin` or `--repo`/`--unit`/`--all-labels` flags also supported).
- `window bind` (`$GTD window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral]`) - Bind a window (`--mode bound`, `$ANTIGRAVITY_CONVERSATION_ID` auto-detected if omitted) or switch a role/slot to automatic new window per task (`--mode ephemeral`). Control typically uses a fixed bound window; Planner/Sensor/Worker/Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `window identify` (`$GTD window identify [--conversation <id>]`) - Register the active window identity for the sidebar UI.
- `config update` (`$GTD config update [--dispatch-enabled true|false] [--poll-interval <sec>] [--channel-poll-interval <sec>] [--default-model <m>] [--fallback-models <a,b>]`) - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`) and polling intervals.
