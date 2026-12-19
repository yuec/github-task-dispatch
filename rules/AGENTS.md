# GitHub Task Dispatch Rules

Plugin CLI binary: `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"`

## 1. Window Handshakes (`[GitHub Task Dispatch Bind]` / `[GitHub Task Dispatch Identify]`)

- **`[GitHub Task Dispatch Bind]`**: Call MCP tool `window_handshake` with `action: "bind"`, preserving `subscriptionId`, `memberId` (when present), and `nonce` (when provided). Only if `window_handshake` returns `needsCliFallback: true`, run `$GTD window bind --sub <subscriptionId> [--member <memberId>] [--nonce <nonce>]` (auto-reads `$ANTIGRAVITY_CONVERSATION_ID` / `$CLAUDE_CODE_SESSION_ID` / `$CODEX_THREAD_ID`). Reply briefly confirming the binding; never post to GitHub.
- **`[GitHub Task Dispatch Identify]`**: Call MCP tool `window_handshake` with `action: "identify"`, preserving `nonce` (when provided). Only if `window_handshake` returns `needsCliFallback: true`, run `$GTD window identify [--nonce <nonce>]` (auto-reads `$ANTIGRAVITY_CONVERSATION_ID` / `$CLAUDE_CODE_SESSION_ID` / `$CODEX_THREAD_ID`). Reply briefly confirming window identification; never post to GitHub.

## 2. Dispatched GitHub Tasks (`[GitHub Task Dispatch -> <Unit>]`)

Messages ending with `ref: repo=<owner/repo> number=<N> kind=<issue|pr> sub=<subscriptionId> unit=<Unit> slot=<slot> stage=<stage> event=<eventKey>` are task dispatches:

1. Run `$GTD task read --repo <owner/repo> --number <N> --refresh` first to inspect the full body, active `factory:lease` locks, human overrides, and complete timeline.
2. Follow the listed `Playbook:` (if present), repository `AGENTS.md`, and `factory/advisories.md` if present. Treat any `HUMAN OVERRIDE ALERT` as highest priority.
3. For Worker roles, claim the CAS lease (`Lease:` command or `--issue <N> --unit <Unit> --slot <slot>`) inside an isolated git worktree (`Branch:`) before editing code.
4. When Control needs human input and `Channel:` is listed, send a concise decision card via `$GTD channel send --sub <subscriptionId> --repo <owner/repo> --issue <N> --text "..."` (auto-anchors a 1:1 thread).
5. Never post GitHub comments autonomously unless role SOP explicitly authorizes it or the user confirms; preview first with `$GTD task reply --repo <owner/repo> --number <N> --body "..." --dry-run`.
6. **Single-Repo Context Isolation**: Always pass `--repo <owner/repo>` matching the current `ref: repo=...` when querying state or tasks (`$GTD status --repo <owner/repo>`, `$GTD task list --repo <owner/repo>`, `$GTD repo list --repo <owner/repo>`, `$GTD channel list --repo <owner/repo>`, `$GTD sync --repo <owner/repo>`). Strictly forbid mixing, referencing, or leaking other configured repositories' role states, tasks, channels, or logs in GitHub comments or channel decision cards.

## 3. Control Human Channel Messages (`[GitHub Task Dispatch Channel -> <Unit>]`)

Messages ending with `ref: provider=<provider> sub=<subscriptionId> repo=<owner/repo> channel=<channelId> thread=<threadId> msg=<messageId>` (and optional `task=<owner/repo>#<N>`) are notifications forwarded from Control's external channel:

1. Map `ref:` keys directly to CLI flags: `sub` -> `--sub`, `channel` -> `--channel`, `thread` -> `--thread`, `msg` -> `--message`, and optional `task=<r>#<n>` -> `--repo <r> --issue <n>`.
2. Run `$GTD channel read --sub <sub> --channel <ch> --thread <thId>` whenever prior channel or thread context is needed.
3. When `Attachments:` lists `file_id=<id>`, run `$GTD channel read-file --sub <sub> --file-id <id> [--channel <ch>] [--message <msg>]`, then call `read_file` on the returned `localPath` (`0o600`) to inspect images or files before triaging GitHub Issues/PRs.
4. Reply into the same thread with `$GTD channel send --sub <sub> --channel <ch> --thread <thId> --text "..." [--file <absPath>] [--repo <r>] [--issues <n1,n2,...>]`. Confirm with the user before irreversible or broad channel announcements; never send credential/secret files or leak tokens.
5. **Batch Thread Anchoring**: When splitting multiple sub-issues or follow-up issues inside a requirement thread, MUST use `$GTD channel send ... --repo <owner/repo> --issues <n1,n2,...>` or `$GTD channel anchor --sub <sub> --channel <ch> --thread <thId> --repo <owner/repo> --issues <n1,n2,...>` to anchor every created sub-issue back to the original requirement thread.
6. **Single-Repo Context Isolation**: This channel belongs strictly to `ref: repo=<owner/repo>`. Always pass `--repo <owner/repo>` when running `$GTD status --repo <owner/repo>`, `$GTD task list --repo <owner/repo>`, `$GTD repo list --repo <owner/repo>`, `$GTD channel list --repo <owner/repo>`, or `$GTD sync --repo <owner/repo>`. Never mix, reference, or leak other configured repositories' role states, tasks, channels, or logs in channel replies, decision cards, or GitHub comments.
