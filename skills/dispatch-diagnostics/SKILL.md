---
name: dispatch-diagnostics
description: Diagnose GitHub Task Dispatch Sidecar health, gh CLI authentication, Worker pool occupancy, Slack HTTP polling or Socket Mode status, missing Bot scopes, dead-letter channel inbox, and loop-guard blocks. Use for 排查派发失败、Sidecar健康检查、Slack未收到消息、补齐权限、死信重试、循环保护.
---

# Dispatch Diagnostics

Run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to diagnose delivery stalls, missing Slack messages, authentication errors, or stuck pool slots:

1. Run `status` (`$GTD status [--repo <owner/repo>]`) first to inspect:
   - `dispatchEnabled`: confirm global auto-dispatch is `true`.
   - `sidecar`: check `running`, PID, heartbeat age, and restart/error state (`sidecar.syncedRepos` is scoped when `--repo` is provided).
   - `auth`: verify local `gh` CLI authentication (`ok` and `login`). All GitHub calls rely on `gh` CLI rather than stored PATs.
   - `activeOccupancies` & `recentDispatches`: check if Worker slots are saturated or failing delivery (e.g., unbound `conversationId` or unreachable `agentapi`).
   - `channelRuntimeStatus` & `channelInboxSummary`: inspect Control Slack Bot transport mode (`polling` vs `socket`), last poll/heartbeat, reconnect status, missing Bot scopes (such as `files:read` or `files:write`), and pending/dead-letter inbox items.
   - `agentStates`, `syncSummary`, & `syncState` (returned when `--repo <owner/repo>` is passed): inspect per-role runtime status and sync timestamps strictly for that repository.
2. Run `repo list` (`$GTD repo list [--repo <owner/repo>]`) when rule filters or subscription `windowMode` / `routeMode` settings look mismatched.

## Single-Repo Context Boundary

- When diagnosing inside a dispatched task (`gtd: task` frontmatter `repo`) or Control channel thread (`gtd: channel` frontmatter `sub` bound to one repo), ALWAYS pass `--repo <owner/repo>` to `status`, `repo list`, `task list`, `channel list`, and `sync` so shared config/SQLite data from other repositories is never returned or leaked into replies.

## Common Remediations

- **Stuck Worker slot**: Free crashed/abandoned slots with `task release-slot` (`$GTD task release-slot --repo <owner/repo> ...`).
- **Stale GitHub state**: Trigger an immediate refresh with `sync` (`$GTD sync [--repo <owner/repo>]`).
- **Missing Slack scopes (`files:read`, `files:write`, etc.)**: Ask the user to open the Control channel dialog in the sidebar UI and click the missing-scope upgrade button (auto-updates the Bot manifest and opens OAuth).
- **Socket Mode instability**: Confirm the App-Level Token (`xapp-...`); HTTP polling fallback (default `channelPollIntervalSec=5`) automatically covers missed intervals.
- **Automated Bot loop guard or dead-letter messages**: Consecutive automated bot messages exceeding the hop limit are paused (`max_automated_hops_exceeded`) to prevent loops, and exhausted deliveries move to dead-letter in the sidebar Logs tab for manual retry or dismissal.
- **Orphan DB rows blocking v8 migration**: Run `db prune-orphans` (`$GTD db prune-orphans --dry-run`) to inspect unconfigured orphan repository/subscription rows and active `channel_inbox` counts without triggering migration, then run `$GTD db prune-orphans --apply` (add `--allow-pending-inbox` only after confirming pending/active inbox rows) to create a `0o600` backup and atomically prune orphans.
- **Stale merged worktrees accumulation**: Run `worktree prune` (`$GTD worktree prune --repo <owner/repo> --dry-run`) to inspect linked worktrees safely with read-only `dispatch.db` checks, 3-tier merge proof, and dirty/occupancy/lease guards before executing `--apply` (optionally `--delete-branches`).
