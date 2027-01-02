---
name: dispatch-tasks
description: List, inspect, preview, manually dispatch, comment on, or release GitHub tasks across stages and Worker pools. Use for 任务列表、查看Issue或PR、预览派发、手动触发派发、释放Worker槽位、回复GitHub评论、立即同步.
---

# Dispatch Tasks

Run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to operate on cached and live GitHub Issues/PRs, Factory v3 stages, and Worker pool slots:

- `task list` (`$GTD task list [--repo <owner/repo>] [--stage <s>] [--priority P0..P3] [--state open|closed] [--kind issue|pr] [--query <q>] [--limit <n>]`) - Query cached GitHub Issues & PRs ordered by priority (`P0`-`P3`) and stage, including readonly `dependencyState` (`ready` / `blocked` / `cycle`) and `blockedByOpen`.
- `task read` (`$GTD task read --repo <owner/repo> --number <n> [--refresh]`) - Read full Issue/PR body, labels, active `factory:lease` locks, human overrides, readonly `dependencyState` / `blockedByOpen`, complete timeline, and dispatch logs. Pass `--refresh` before acting on a dispatched task.
- `task trigger` (`$GTD task trigger --repo <owner/repo> --number <n> [--sub <id>] [--slot <s>] [--dry-run] [--no-force]`) - Preview (`--dry-run`) or manually trigger dispatch to verify target window, model fallback chain, and rendered prompt.
- `task reply` (`$GTD task reply --repo <owner/repo> --number <n> (--body "..." | --body-file <path> | --stdin) [--dry-run]`) - Post a comment on an Issue or PR. Preview first with `--dry-run`; never post autonomously unless the role SOP explicitly authorizes it or the user confirms.
- `task sync-spec` (`$GTD task sync-spec --repo <owner/repo> --number <n> --body-file <path> [--attach <absPath>...] [--reason "..."] [--dry-run]`) - Validate `--attach` files (fail-closed credential check), bump `Spec-Rev: rX -> r(X+1)`, run scoped `gh issue edit --body-file ... --attach ...`, and automatically post a structured change alert comment when the Issue is in `stage:work` or `stage:judge`.
- `task release-slot` (`$GTD task release-slot [--repo <r>] [--number <n>] [--sub <id>] [--member <m>] [--slot <s>]`) - Release stale local Worker occupancy slots when a Worker finishes early, aborts, or gets stuck.
- `merge-queue run` (`$GTD merge-queue run --repo <owner/repo> --number <n> [--parent <m>] [--dry-run] [--no-sync] [--no-notify] [--no-prune-worktree] [--delete-branches] [--account <id>] [--sub <id>] [--local-path <dir>]`) - Fail-closed merge-queue runner: verify PR/CI/Judge/blocked_by/Spec-Rev/high-risk gates, squash merge, re-read `mergedSha`, label `stage:done`, safely close all-green parent tracking Issue, sync/build/install primary `main`, safely prune the merged issue's worktree (preserving local branch by default unless `--delete-branches`; skipped on `--no-sync` / `--no-prune-worktree`, conflict error if both `--no-prune-worktree` and `--delete-branches`), and send a `--no-decision` receipt to the anchored Control thread.
- `sync` (`$GTD sync [--repo <owner/repo>] [--force-full] [--evaluate-only]`) - Pull fresh GitHub state (including native `blocked_by` dependencies) immediately for one or all repositories and optionally evaluate dispatch rules.
- `flow init` (`$GTD flow init <flow-id> [--title <t>] [--goal <g>] [--local-path <dir>] [--repo <owner/repo>] [--force]`) - Create a `status: 'draft'` Business Flow Map v1 skeleton under `docs/flows/<flow-id>.json`.
- `flow validate` (`$GTD flow validate [--flow <id>] [--local-path <dir>] [--repo <owner/repo>] [--receipt <path>] [--commit <sha>]`) - Validate `docs/flows/*.json` schema/topology/filename parity and evaluate `FlowReceipt v1` (`verified | failed | stale | unverified`).
- `flow diff` (`$GTD flow diff --flow <id> [--base <ref>] [--head <ref>] [--local-path <dir>] [--repo <owner/repo>]`) - Compute node/edge Before/After diff between git refs or working tree.
- `flow render` (`$GTD flow render [--flow <id>] [--write-md] [--impacts-json <path>] [--receipt <path>] [--local-path <dir>] [--repo <owner/repo>]`) - Render Mermaid flowchart with 4-color impact highlights and 4-state verification badges.
- `flow history` (`$GTD flow history <flow-id> [--local-path <dir>] [--repo <owner/repo>] [--limit <n>]`) - Derive reverse-chronological flow diffs and PR/Issue references from `git log --follow` (with explicit shallow-clone flag).

## DAG Dependencies & Ready Queue

- When splitting or ordering tasks, prefer GitHub native `blocked_by` (`gh issue edit <N> --add-blocked-by <M>`) instead of custom body comments, and label unambiguous ready slices directly with `stage:work` so the DAG Ready Queue auto-dispatches them once all upstream blockers are closed or marked `stage:done`.

## Single-Repo Context Boundary

- When acting inside a dispatched task (`gtd: task` frontmatter `repo`) or Control channel (`gtd: channel` frontmatter `sub` bound to one repo), always pass `--repo <owner/repo>` to `task list`, `status`, `repo list`, `channel list`, and `sync`, and never reference or leak tasks, role states, or logs from other configured repositories in GitHub comments or channel replies.
