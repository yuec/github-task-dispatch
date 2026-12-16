---
name: github-task-dispatch
description: Use when opening GitHub Task Dispatch Kanban, importing Factory v3 role configs, binding Antigravity windows to roles or Worker pools, dispatching/previewing GitHub tasks, checking Sidecar health, or releasing busy worker slots.
---

# GitHub Task Dispatch

Use the `github-task-dispatch` MCP tools (`gh_dispatch_*` and `open_task_dispatch`) to orchestrate multi-role GitHub development across Antigravity windows without duplicate API polling or state collisions.

## Quick Setup Workflow

1. **Open UI**: Call `open_task_dispatch` with empty `{}` to open the Stage Kanban sidebar/pane.
2. **One-Click Factory Import or Plain-Repo Preset**:
   - Call `gh_dispatch_import_factory()` (auto-detects current workspace's `factory/config.json`) or `gh_dispatch_connect_repo(repo)` for smart auto-detection.
   - For plain repositories without `factory/config.json`, call `gh_dispatch_apply_preset(repo, preset="simple")` for zero-config Coder + Reviewer dispatch on open Issues/PRs, or `gh_dispatch_init_factory(repo, dryRun=true)` -> `dryRun=false` to idempotently bootstrap 23 standard labels and local `factory/` scaffold files without pushing.
3. **Bind Antigravity Windows**: In each role's Antigravity conversation window, ask the agent or call:
   - Control window: `gh_dispatch_bind_conversation(subscriptionId="sub:owner__repo:control")`
   - Planner/Sensor/Judge windows: same for each subscriptionId
   - Coder Window 1: `gh_dispatch_bind_conversation(subscriptionId="sub:owner__repo:worker-pool", memberId="worker-a")`
   - Coder Window 2: `gh_dispatch_bind_conversation(subscriptionId="sub:owner__repo:worker-pool", memberId="worker-b")`
4. **Enable Automatic Dispatch**: `dispatchEnabled` defaults to `false` for safety. Once bindings are verified, toggle it on via the UI header or `gh_dispatch_update_config(dispatchEnabled=true)`.

## Control Human Communication Channel (Optional)

- Configure external communication channels (currently **Slack**, extensible via `ChannelProviderRegistry`) selectively on `Control` roles from the UI or `gh_dispatch_channel_list_providers()`.
- When Control needs to read discussion context or send an escalation/decision card to the configured channel, use `gh_dispatch_channel_read(...)` and `gh_dispatch_channel_send(..., dryRun=true)` before posting.

## Troubleshooting & Safety

- Always preview with `gh_dispatch_trigger(..., dryRun=true)` before live testing a rule change.
- If a worker window finishes early or crashes while holding a local busy slot, inspect `gh_dispatch_status()` and free it with `gh_dispatch_release_slot(...)`.
- Never write personal tokens or GitHub PATs into repository config; all GitHub operations use local `gh` CLI authentication.
