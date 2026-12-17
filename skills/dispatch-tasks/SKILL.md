---
name: dispatch-tasks
description: List, inspect, preview, manually dispatch, comment on, or release GitHub tasks across stages and Worker pools. Use for 任务列表、查看Issue或PR、预览派发、手动触发派发、释放Worker槽位、回复GitHub评论、立即同步.
---

# Dispatch Tasks

Operate on cached and live GitHub Issues/PRs, Factory v3 stages, and Worker pool slots:

- `gh_dispatch_list_tasks(repo?, stage?, priority?, state?, kind?, query?, limit?)` - Query cached GitHub Issues & PRs ordered by priority (`P0`-`P3`) and stage.
- `gh_dispatch_read_task(repo, number, refresh?)` - Read full Issue/PR body, labels, active `factory:lease` locks, human overrides, complete timeline, and dispatch logs. Always pass `refresh=true` before acting on a dispatched task.
- `gh_dispatch_trigger(repo, number, subscriptionId?, slot?, dryRun?, force?)` - Preview (`dryRun=true`) or manually trigger dispatch to verify target window, model fallback chain, and rendered prompt.
- `gh_dispatch_reply(repo, number, body, dryRun?)` - Post a comment on an Issue or PR. Preview first with `dryRun=true`; never post autonomously unless the role SOP explicitly authorizes it or the user confirms.
- `gh_dispatch_release_slot(repo?, number?, subscriptionId?, memberId?, slot?)` - Release stale local Worker occupancy slots when a Worker finishes early, aborts, or gets stuck.
- `gh_dispatch_sync_now(repo?, forceFull?, evaluateOnly?)` - Pull fresh GitHub state immediately for one or all repositories and optionally evaluate dispatch rules.
