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
- **One-Click Slack App Manifest**: In the Control Channel setup dialog, use the prefilled Slack App Manifest create link (`createAppUrl` / `socketCreateAppUrl`) to bootstrap required Bot Scopes (`channels:read`, `channels:history`, `groups:read`, `groups:history`, `im:read`, `im:history`, `app_mentions:read`, `chat:write`, `users:read`, `files:read`, plus `connections:write` and bot event subscriptions when enabling Socket Mode).
- **Transport Modes & Independent Channel Polling**:
  - Control channels poll independently from the 30s GitHub loop at `channelPollIntervalSec` (default `5` seconds, range `3` to `300` seconds, configurable via UI or `gh_dispatch_update_config`).
  - Optionally enable **Slack Socket Mode** (`transportMode="socket"`) with an App-Level Token (`xapp-...`) stored in `0o600` `channel-secrets.json` for real-time WebSocket event delivery with automatic reconnect and HTTP polling fallback. Inspect live transport health via `gh_dispatch_status()` (`channelRuntimeStatus`) or the UI Logs tab.
- **Attachments & Screenshots**: When a channel message includes files or screenshots (`Attachments: file_id=...`), call `gh_dispatch_channel_read_attachment(subscriptionId, fileId, channelId?, messageId?, refresh?, includeBase64?)` to download/cache the file locally (`localPath`) and view inline images (<= 4 MiB) before creating or updating GitHub Issues.
- When Control needs to read discussion context or send an escalation/decision card to the configured channel, use `gh_dispatch_channel_read(...)` and `gh_dispatch_channel_send(..., dryRun=true)` before posting.

## Troubleshooting & Safety

- Always preview with `gh_dispatch_trigger(..., dryRun=true)` before live testing a rule change.
- If a worker window finishes early or crashes while holding a local busy slot, inspect `gh_dispatch_status()` and free it with `gh_dispatch_release_slot(...)`.
- Never write personal tokens or GitHub PATs into repository config; all GitHub operations use local `gh` CLI authentication.
