---
name: dispatch-setup
description: Open the GitHub Task Dispatch Kanban sidebar, connect repositories, import Factory v3 configs, apply presets, initialize standard labels and local factory scaffolds, update polling/dispatch config, or bind Antigravity windows to roles and Worker pool members. Use for 打开看板、接入仓库、导入Factory、初始化标签、应用模板、绑定窗口、开关自动派发.
---

# Dispatch Setup & Window Binding

Set up repositories, role subscriptions, presets, and Antigravity conversation bindings:

- `open_task_dispatch(repo?, subscriptionId?, view?)` - Open the GitHub Task Dispatch Kanban sidebar/pane (call with `{}` by default).
- `gh_dispatch_list_repos()` - Inspect connected repositories, current role subscriptions, and workspace detection context.
- `gh_dispatch_connect_repo(repo, localPath?, importFactory?)` - Smart-connect a repository (`owner/name`) and auto-import `factory/config.json` when present.
- `gh_dispatch_import_factory(repo?, localPath?)` - Import Factory v3 roles and Worker pools from the current workspace or specified local `factory/config.json`.
- `gh_dispatch_apply_preset(repo, preset, replaceExisting?)` - Apply `simple` (label-less Coder + Reviewer) or `factory-v3` (5-role pipeline) without modifying repository files.
- `gh_dispatch_init_factory(repo, localPath?, syncLabels?, writeScaffold?, overwrite?, applySubscriptions?, replaceExisting?, dryRun?)` - Preview (`dryRun=true`) then execute (`dryRun=false`) to idempotently create 23 standard Factory v3 GitHub labels and local `factory/` scaffold files (never commits or pushes).
- `gh_dispatch_upsert_repo` / `gh_dispatch_remove_repo` / `gh_dispatch_upsert_subscription` / `gh_dispatch_remove_subscription` - Manage custom repository entries and role rule subscriptions.
- `gh_dispatch_bind_conversation(subscriptionId, memberId?, conversationId?, windowMode?, model?, fallbackModels?)` - Bind a window (`windowMode="bound"`, `conversationId` auto-detected if omitted) or switch a role/slot to automatic new window per task (`windowMode="ephemeral"`). Control typically uses a fixed bound window; Planner/Sensor/Worker/Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `gh_dispatch_identify_window(conversationId?)` - Register the active window identity for the sidebar UI.
- `gh_dispatch_update_config(dispatchEnabled?, pollIntervalSec?, channelPollIntervalSec?, defaultModel?, defaultFallbackModels?, notifyDesktop?, defaultOccupancyTtlMin?)` - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`) and polling intervals.
