# GitHub Task Dispatch

> Role-aware GitHub task dispatcher, multi-coder worker pool scheduler, and Factory v3 Stage Kanban plugin for Antigravity.

Built cleanly from scratch without legacy shared-session or single-label limitations.

## Architecture

```text
+-------------------------------------------------------------------+
| Layer 1: Shared GitHub Cache (1 ETag poll per repo per tick)      |
|   repos_sync_state / repo_items / repo_events                     |
+---------------------------------+---------------------------------+
                                  | feeds N isolated subscriptions
        +-------------------------+-------------------------+
        v                         v                         v
+---------------+       +-------------------+       +---------------+
| Control       |       | Worker Pool       |       | Judge         |
| per-role      |       | Best-of-2 + Lease |       | per-role      |
| stage:spec,   |       | cap:* + Backpress |       | stage:judge   |
| human-gate    |       | Worker-A | -B     |       | hetero check  |
+-------+-------+       +---------+---------+       +-------+-------+
        |                         |                         |
        +-------------------------+-------------------------+
                                  v
              agentapi (--model + fallbackModels Cascade)
```

## Core Capabilities

1. **2-Layer SQLite Isolation (`node:sqlite`, WAL)**: Layer 1 caches GitHub facts once per repo via ETag (`304 Not Modified` uses zero quota); Layer 2 isolates unread counts, label transition epochs, worker occupancies, and dispatch logs strictly by `subscription_id`.
2. **Compound Rules + Rework Re-Entry**: Supports `allLabels` (AND), `anyLabels` (OR), and `excludeLabels` (NOT, e.g. `stage:blocked`). Stateful `label_epochs` re-triggers reliably when a task exits and re-enters a stage (such as `stage:judge -> rc:split -> stage:work`).
3. **Multi-Coder Worker Pool + Native `factory:lease` & `mode:best-of-2`**:
   - Skips normal issues with an active non-expired `<!-- factory:lease ... -->`.
   - Routes each slot (`default`, or `candidate-a` + `candidate-b` for `mode:best-of-2`) to idle Pool members sorted by priority (`P0 > P1 > P2 > P3`), matching `cap:*` capabilities and preferring heterogeneous `modelFamily` pairs.
   - Enforces `maxConcurrent` backpressure with queued retry when all eligible workers are busy, releasing automatically on stage exit or TTL expiration.
4. **One-Click `factory/config.json` Import**: Reads local or remote `factory/config.json` to configure Control / Planner / Sensor / Worker Pool / Judge in seconds without losing existing `conversationId` bindings.
5. **Single-Account & Multi-Account Support**: Configurable `allowSelfWakeMarkers` handles `<!-- wake:<agentId>:<delivery> -->` markers authored by bots or GitHub Actions under the same login while guarding against self-loops.
6. **Role Playbooks & Model Fallback Cascade**: Injects role playbook paths, branch hints, and `<!-- factory:human-override -->` alerts; cascades across `fallbackModels` on quota/rate-limit errors (`429`).
7. **Interactive MCP App Stage Kanban**: Single-file React UI (`dist/app.html`) powered by `@modelcontextprotocol/ext-apps` with adaptive Board view, Task Timeline & Inspector (Dry-Run + confirmed GitHub reply), Worker Pool bindings, and Dispatch Health logs.

## Commands

```bash
npm install
npm run typecheck
npm run build
npm test
npm run install:local
```

## Configuration Data Directory

Runtime config (`config.json`) and SQLite database (`dispatch.db`) live outside git in `~/.gemini/config/plugin-data/github-task-dispatch/` (override via `GITHUB_TASK_DISPATCH_DATA_DIR`). Zero secrets are stored; GitHub auth delegates entirely to local `gh` CLI.
