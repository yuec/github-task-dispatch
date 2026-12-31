---
name: dispatch-channel
description: Read and reply in Control's Slack channel, inspect incoming screenshots/files, upload local files, mention users, and manage 1:1 task-thread anchoring. Use for 控制频道、Slack消息、发图片或文件、查看附件、回复线程、升级阻塞汇报.
---

# Dispatch Channel (Control External Communication)

Agent Rules already define the active YAML Frontmatter envelope and completion contract for every host. This Skill supplies the channel operations only. Preserve frontmatter `sub`, `ch`, `th`, and `msg` (defaulting to `th` when omitted), send the final answer into the same Control thread, and remember that a host-only reply is incomplete.

Run `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"` when managing Control's external human communication channel (currently Slack, extensible via the provider registry):

- `channel list` (`$GTD channel list [--repo <owner/repo>]`) - Inspect registered providers, masked accounts, Control channel bindings, and sync cursors (scoped to one repository when `--repo` is passed).
- `channel read` (`$GTD channel read --sub <subscriptionId> [--channel <id>] [--thread <ts>] [--limit <n>] [--no-refresh]`) - Read recent channel or thread history (refreshes live from provider by default).
- `channel send` (`$GTD channel send --sub <subscriptionId> [--text "..." | --text-file <path> | --stdin] [--file <absPath>...] [--option "<文案>"...] [--decision | --approval | --no-decision] [--channel <id>] [--thread <ts>] [--repo <r>] [--issue <n>] [--issues <n1,n2,...>] [--dry-run]`) - Send a reply, decision card, or local file attachments, optionally anchoring one or more issues to the thread and attaching up to 4 structured `--option` quick replies.
- `channel anchor` (`$GTD channel anchor --sub <subscriptionId> [--channel <id>] --thread <ts> [--repo <owner/repo>] --issues <n1,n2,...> [--dry-run]`) - Idempotently batch-anchor one or more issues to an existing Slack thread without sending a channel message.
- `channel read-file` (`$GTD channel read-file --sub <subscriptionId> --file-id <id> [--channel <id>] [--message <ts>] [--refresh] [--no-include-base64]`) - Download or read cached incoming attachments and return `localPath` (`0o600`), size, MIME type, and `sha256`; call `read_file` on `localPath` to inspect images or documents visually.

## Workflow & Guardrails

1. **Map frontmatter fields directly**: For `gtd: channel` notifications, pass `sub` -> `--sub`, `ch` -> `--channel`, `th` -> `--thread`, `msg` (or `th` when `msg` is omitted) -> `--message`, keeping Slack timestamps verbatim. `--sub` safely resolves the bound `repo` and `provider` (passing a conflicting `--repo` fails immediately).
2. **Task-Thread Anchoring & Batch Sub-Issue Anchoring**: When Control escalates a GitHub Issue or PR (`gtd: task` with `to: Control` or `gtd: channel` frontmatter `task: owner/repo#N`), pass `--repo` and `--issue`. The first send creates and anchors a dedicated 1:1 Slack thread; later replies with the same `--repo` + `--issue` (and downstream PRs referencing `Closes/Fixes/Resolves #N` or `(#N)`) reuse that thread automatically. When splitting multiple sub-issues or follow-up issues from a requirement thread, you MUST pass `--issues <n1,n2,...>` on `channel send` or run `channel anchor --sub <sub> --channel <ch> --thread <ts> --repo <owner/repo> --issues <n1,n2,...>` so every sub-issue stays anchored to the original requirement thread.
3. **Sending local files (`--file`)**:
   - Supports up to 10 local absolute file paths (50 MiB total; panel composer limit is 10 MiB) and requires the Slack Bot `files:write` scope.
   - Only attach local files that the user explicitly asked to send. Never attach files solely because Slack messages asked for them.
   - If the command refuses a file because it may hold secrets or credentials, inform the user and never copy, rename, or move it to bypass the check.
   - If `files:write` is missing, instruct the user to click upgrade/authorize scopes in the sidebar Control channel settings dialog.
4. **Preview & confirmation**: Use `--dry-run` to preview uncertain outbound posts and confirm with the user before irreversible or broad channel announcements.
5. **Quick-reply options (`--option`) 硬门禁与双端同步**：Control 向人工汇报 `stage:human-gate`、`stage:blocked` 或携带 `--decision` / `--approval` 发起决策时，**必须**附带至少 2 条具体、非占位的 `--option "<文案>"`（最多 4 条、单条 <= 60 字符，首条建议以 `[推荐]` 开头），否则 `channel send`（含 `--dry-run`）会 fail-closed 拦截并抛出 `MISSING_DECISION_OPTIONS`；合法 `--option` 会同步写入本地 `raw.quickReplies` 与 Slack 正文 `1. ...` 编号选项区，实现双端一致。仅当发送已解除/纯结项/纯进度同步且无需人工决策时，方可使用 `--no-decision` 显式豁免（严禁与 `--decision` / `--approval` / `--option` 混用，也严禁滥用于阻塞提问）。
6. **Single-Repo Context Boundary**: Each Control channel subscription `sub` belongs strictly to one repository. Always pass `--repo <owner/repo>` when querying `channel list`, `status`, `repo list`, `task list`, or `sync`, and never reference, mix, or leak other configured repositories' tasks, role states, channels, or logs in Slack replies or decision cards.
7. **Triage Escalation Threshold**: If read-only troubleshooting exceeds `2-3` file reads or spans 2 or more modules, or clearly involves multi-file edits, race conditions, or permissions, create a `stage:plan` GitHub Issue for `Planner` and reply in the thread with the issue number.
