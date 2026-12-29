---
name: dispatch-roles
description: Manage role subscriptions and Worker pools, identify or bind chat windows across Antigravity, Claude, ChatGPT/Codex, and MCP hosts, switch bound vs ephemeral window modes, and update global auto-dispatch or polling config. Use for 角色管理、Worker池、新增角色、绑定窗口、识别窗口、自动新开窗口、开关自动派发、轮询配置.
---

# Dispatch Roles, Window Binding & Config

Use `window_handshake` (cross-host MCP tool) for interactive `gtd: handshake` (`action: identify` / `action: bind`) window handshakes, and run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` to manage custom role subscriptions, Worker pools, window bindings, and global dispatch configuration:

- `window_handshake` (`window_handshake({ action: "identify" | "bind", nonce?, subscriptionId?, memberId?, model?, fallbackModels?, conversationId?, workspacePath?, host? })`) - Primary cross-host MCP handshake for Antigravity, Claude, ChatGPT/Codex, and generic MCP desktop clients (map `gtd: handshake` frontmatter `sub`, `member`, `model`, `fallback`, `nonce` directly); hooks/metadata/env resolve the active session when omitted, and returns `needsCliFallback: true` only when shell CLI fallback (`window identify` / `window bind`) is required.
- `role upsert` (`$GTD role upsert --json '<json>' [--member <id>] [--github-account <id> | --clear-github-account] [--assignees <a,b>] [--unassigned-only] [--no-sync-labels]`) & `role remove` (`$GTD role remove --sub <subscriptionId>`) - Create, update, or delete custom role and Worker pool subscriptions (`--stdin` or `--repo`/`--unit`/`--all-labels`/`--assignees`/`--unassigned-only` flags also supported; referenced missing GitHub labels are additively synced by default).
- `window bind` (`$GTD window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--nonce <token>] [--host <adapter>]`) - Bind a fixed window (`--mode bound`, auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID` when omitted) or switch a role/slot to automatic new window per task (`--mode ephemeral`). Control typically uses a fixed bound window, while Planner, Sensor, Worker, and Judge can run `ephemeral` sharing one local repo checkout with isolated `git worktree` branches.
- `window identify` (`$GTD window identify [--conversation <id>] [--nonce <token>] [--workspace <path>] [--host <adapter>]`) - CLI fallback to register the active window identity and workspace context for the current session-isolated sidebar pane (auto-reads `$ANTIGRAVITY_CONVERSATION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`, `$GTD_CONVERSATION_ID`).
- `config update` (`$GTD config update [--dispatch-enabled true|false] [--poll-interval <sec>] [--channel-poll-interval <sec>] [--default-model <m>] [--fallback-models <a,b>] [--ephemeral-session-cleanup archive|keep|delete]`) - Toggle global auto-dispatch (`dispatchEnabled` defaults to `false`), polling intervals, default/fallback models, and ephemeral session cleanup policy (`ephemeralSessionCleanup` defaults to `archive`).
- `sessions cleanup` (`$GTD sessions cleanup [--repo <owner/repo>] [--mode archive|delete] [--dry-run]`) - Scan finished `ephemeral` dispatch sessions (excluding bound windows and active occupancies) and archive (default) or explicitly delete them on supported hosts (`--dry-run` previews candidates with zero side effects).

## Scoped GitHub Identities & Wrapper Execution

- `github account list` (`$GTD github account list`) - List registered GitHub accounts (non-sensitive metadata and bindings only).
- `github account discover` (`$GTD github account discover [--host <hostname>]`) - Discover accounts currently logged into local `gh auth status`.
- `github account add` (`$GTD github account add [--id <id>] [--source gh-cli|token] [--host <hostname>] [--login <user>] [--token-stdin]`) - Verify credentials via `GET /user` and register an isolated GitHub account (`0o600` secret storage; never echoes tokens).
- `github account verify` (`$GTD github account verify (--id <id> | --all)`) - Live-verify stored GitHub account credentials (fail-closed on expiry or login mismatch).
- `github account remove` (`$GTD github account remove --id <id> [--unbind]`) - Unregister a GitHub account and remove any stored credential.
- `github exec` (`$GTD github exec --account <id> -- <gh|git> <args...>`) - Execute `gh` (with isolated `GH_TOKEN`/`GH_HOST`) or `git` (with `GIT_TERMINAL_PROMPT=0` and ephemeral `GIT_CONFIG_COUNT` credential helper calling `gh auth git-credential`, zero `.git/config` mutation) under the exact bound account. Always use this wrapper whenever `gtd: task` frontmatter specifies `gh_account: <id>`.
- **Sidebar UI & Identity Audit**: Bind accounts at repository (`仓库设置`) or role/worker-pool (`角色设置`) level (`poolMember -> subscription -> repo -> system default gh`). One-click `gh auth` discovery/binding and fine-grained PAT entry never expose tokens to UI state. Synced `factory:lease` comments, PR authors, and Judge reviews/comments are audited against expected `@login`; mismatches auto-tag `stage:blocked` and raise Control + UI alerts. Multi-account repos also surface a non-blocking hint if `Judge` and `Worker` resolve to the same `@login`.
- **Security Boundary**: Single-machine multi-account isolation (`gh-cli` / `token`) prevents accidental cross-account mixups by scoping subprocess environments (`GH_TOKEN`/`GH_HOST`), and does **not** replace OS-level strong sandboxing (local agent processes under the same OS user share local files/keyring). For zero-trust isolation, use multi-host or independent container Mode B/C topologies (#104).
- **Future Extensibility**: Credential resolution is modular (`CREDENTIAL_SOURCE_HANDLERS`) and designed to support `source: "github-app"` for automatic GitHub App Installation Token rotation without changing `$GTD github exec` or downstream callers.

## Multi-User Territory Sharding & Topologies (1-5 Developers)

- **Territory Rules**: Configure `rules.assignees` (`--assignees alice,bob`) and/or `rules.unassignedOnly` (`--unassigned-only`) on subscriptions. Leaving both unset matches all open items; setting both uses union semantics (`unassigned OR intersects(assignees)`). Sharded dispatches automatically enable `factory:lease` + remote readback backoff (`subscriptionId` / `instanceId` / `nonce`).
- **GitHub Native Gates**: Enable Branch Protection on `main`, required CI checks, `CODEOWNERS`, and cross-account PR reviews (no self-approval).
- **Deployment Modes**: Mode A (single controller host) | Mode B (central Control+Judge + per-developer local sharded Workers) | Mode C (fully sharded per-developer hosts).
- **Dual-Layer Slack Topology**: Keep shared `#ctrl-<repo>` (Thread-per-Task) for team coordination and use personal DM / `#ctrl-<repo>-<user>` via `humanChannel` when individual notification isolation is needed.
- **Stage 2 Escalation Triggers**: Upgrade beyond local Sidecars when reaching 5+ high-frequency contenders, controller offline stalls, or strict Slack-side approval RBAC requirements.

## Control Plane Identity, Pairing & Standalone Daemon

- `control init` (`$GTD control init [--data-dir <dir>]`) - Idempotently initialize the node's Ed25519 identity, `cluster_state`, and self-signed TLS certificate (`{ nodeId, pubKeyFp, clusterId, controlEpoch }`).
- `control claim` (`$GTD control claim [--data-dir <dir>] [--max-known-epoch <n>] [--reason <text>]`) - Monotonically promote this node to active `center` (`control_epoch = max(...) + 1`) and clear `fenced_standby` / `split_brain_conflict` fence state.
- `control daemon start` (`$GTD control daemon start [--data-dir <dir>] [--host <ip>] [--port <port>]`) - Start the standalone Control Daemon acquiring `sidecar.lock` (`mode: "standalone-control"`), failing closed with `CONTROL_ALREADY_RUNNING` if a host-managed Sidecar is already active.
- `control daemon status` (`$GTD control daemon status [--data-dir <dir>]`) - Inspect live lock and `kv_store['control_runtime']` status (`running`, `mode`, `pid`, `url`, `pubKeyFp`).
- `control daemon stop` (`$GTD control daemon stop [--data-dir <dir>]`) - Send `SIGTERM` to whichever live process currently holds `sidecar.lock` (both `host-managed` and `standalone-control`), wait for lock release, and clear `control_runtime` and `sidecar.lock`.
- `control pair create` (`$GTD control pair create [--data-dir <dir>] [--ttl-ms <ms>] [--max-attempts <n>] [--url <https://...>]`) - Issue a single-use 5-minute pairing voucher auto-discovering the active `url` from `control_runtime`.
- `control pair accept` (`$GTD control pair accept [--data-dir <dir>] --url <https://...> --voucher-id <id> --token <tok> --pub-key-fp <hex> [--display-name <name>]`) - Redeem a pairing voucher from an isolated Thin Client using TLS public-key fingerprint pinning (`pinnedHttpsRequest`).
- `control peers list` (`$GTD control peers list [--data-dir <dir>] [--include-revoked]`) - List paired Control Plane peers stored in `trusted_peers`.
- `control peers revoke` (`$GTD control peers revoke [--data-dir <dir>] --node-id <nodeId>`) - Atomically revoke a peer and increment `saltEpoch` + rotate `clusterSalt`.
- `control scope-map list` (`$GTD control scope-map list [--data-dir <dir>] [--cluster-id <id>]`) - List local private `(clusterId, remoteScopeKey) -> localScopeKey` scope mappings.
- `control scope-map set` (`$GTD control scope-map set [--data-dir <dir>] --cluster-id <id> --remote-scope-key <sk> --local-scope-key <sk>`) - Add or update a same-repo explicit scope mapping in local `controlClient.scopeMappings`.
- `control scope-map remove` (`$GTD control scope-map remove [--data-dir <dir>] --cluster-id <id> --remote-scope-key <sk>`) - Remove an explicit scope mapping by `(clusterId, remoteScopeKey)`.
- `control scope-map check` (`$GTD control scope-map check [--data-dir <dir>] [--cluster-id <id>]`) - Validate all local scope mappings against enabled `repos` and physical directories (`UNCONFIGURED_LOCAL_SCOPE`).
