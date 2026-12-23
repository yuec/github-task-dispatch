---
name: dispatch-setup
description: Open the GitHub Task Dispatch Kanban sidebar, connect or manage repositories, import Factory v3 configs, apply presets, and initialize standard labels and local scaffolds. Use for 打开看板、接入仓库、管理仓库、导入Factory、应用模板、初始化标签与脚手架.
---

# Dispatch Setup (Kanban, Repos & Factory v3)

Use `open_task_dispatch` (MCP UI entrypoint) to open or focus the Kanban pane, and run `node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs` (`GTD`) for repository connection and Factory v3 initialization:

- `open_task_dispatch(repo?, subscriptionId?, view?)` - MCP UI tool to open the GitHub Task Dispatch Kanban sidebar/pane (call with `{}` by default; hooks auto-fill the current conversation ID and workspace directory so the board stays strictly isolated to this conversation's repository).
- `repo list` (`$GTD repo list [--workspace <path>]`) - Inspect connected repositories, current role subscriptions, and workspace detection context.
- `repo connect` (`$GTD repo connect --repo <owner/repo> [--local-path <dir>] [--no-sync]`) - Smart-connect a repository (`owner/name`) and auto-import `factory/config.json` when present.
- `repo add` / `repo upsert` (`$GTD repo add --repo <owner/repo> [--alias <a>] [--local-path <dir>] [--github-account <id> | --clear-github-account]`) & `repo remove` (`$GTD repo remove --repo <owner/repo|id>`) - Add, update, or remove custom repository entries and scoped GitHub account bindings (`repo upsert` also works identically).
- `factory import` (`$GTD factory import [--repo <owner/repo>] [--local-path <dir>] [--no-sync-labels] [--dry-run]`) - Import Factory v3 roles, custom roles (`customRoles`), and Worker pools from `factory/config.json`, additively syncing missing labels.
- `factory preset` (`$GTD factory preset --repo <owner/repo> --preset <simple|factory-v3> [--replace-existing]`) - Apply `simple` (label-less Coder + Reviewer) or `factory-v3` (5-role pipeline) without modifying repository files.
- `factory init` (`$GTD factory init --repo <owner/repo> [--local-path <dir>] [--dry-run] [--overwrite]`) - Preview (`--dry-run`) then execute to idempotently create 23 standard Factory v3 GitHub labels and local `factory/` scaffold files (never commits or pushes).
- `factory sync-labels` (`$GTD factory sync-labels --repo <owner/repo> [--labels <a,b>] [--include-standard] [--dry-run]`) - Additively create any missing GitHub labels referenced by `factory/config.json` or active role rules (never overwrites or deletes existing labels).
- `factory sync-playbooks` (`$GTD factory sync-playbooks --repo <owner/repo> [--local-path <dir>] [--apply] [--dry-run]`) - Preview (default) diffs between local `factory/playbooks/*.md` and current plugin templates; pass `--apply` to back up modified files and sync them idempotently.
- `factory label-workflow-template` (`$GTD factory label-workflow-template [--path <factory/config.json>]`) - Render an optional `.github/workflows/factory-labels-sync.yml` GitHub Actions workflow template for additive label sync.
