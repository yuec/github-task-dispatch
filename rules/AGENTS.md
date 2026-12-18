# GitHub Task Dispatch Rules

Plugin CLI binary: `GTD="node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs"`

## 1. Window Handshakes (`[GitHub Task Dispatch Bind]` / `[GitHub Task Dispatch Identify]`)

- **`[GitHub Task Dispatch Bind]`**: Run `$GTD window bind --sub <subscriptionId> [--member <memberId>] [--nonce <nonce>]` (preserving `--nonce` when provided in the prompt, and auto-reading `$ANTIGRAVITY_CONVERSATION_ID`) and reply briefly confirming the binding. Never post to GitHub.
- **`[GitHub Task Dispatch Identify]`**: Run `$GTD window identify [--nonce <nonce>]` (preserving `--nonce` when provided in the prompt, and auto-reading `$ANTIGRAVITY_CONVERSATION_ID`) and reply briefly confirming window identification. Never post to GitHub.

## 2. Dispatched GitHub Tasks (`[GitHub Task Dispatch -> <Unit>]`)

Messages ending with `ref: repo=<owner/repo> number=<N> kind=<issue|pr> sub=<subscriptionId> unit=<Unit> slot=<slot> stage=<stage> event=<eventKey>` are task dispatches:

1. Run `$GTD task read --repo <owner/repo> --number <N> --refresh` first to inspect the full body, active `factory:lease` locks, human overrides, and complete timeline.
2. Follow the listed `Playbook:` (if present), repository `AGENTS.md`, and `factory/advisories.md` if present. Treat any `HUMAN OVERRIDE ALERT` as highest priority.
3. For Worker roles, claim the CAS lease (`Lease:` command or `--issue <N> --unit <Unit> --slot <slot>`) inside an isolated git worktree (`Branch:`) before editing code.
4. When Control needs human input and `Channel:` is listed, send a concise decision card via `$GTD channel send --sub <subscriptionId> --repo <owner/repo> --issue <N> --text "..."` (auto-anchors a 1:1 thread).
5. Never post GitHub comments autonomously unless role SOP explicitly authorizes it or the user confirms; preview first with `$GTD task reply --repo <owner/repo> --number <N> --body "..." --dry-run`.

## 3. Control Human Channel Messages (`[GitHub Task Dispatch Channel -> <Unit>]`)

Messages ending with `ref: provider=<provider> sub=<subscriptionId> repo=<owner/repo> channel=<channelId> thread=<threadId> msg=<messageId>` (and optional `task=<owner/repo>#<N>`) are notifications forwarded from Control's external channel:

1. Map `ref:` keys directly to CLI flags: `sub` -> `--sub`, `channel` -> `--channel`, `thread` -> `--thread`, `msg` -> `--message`, and optional `task=<r>#<n>` -> `--repo <r> --issue <n>`.
2. Run `$GTD channel read --sub <sub> --channel <ch> --thread <thId>` whenever prior channel or thread context is needed.
3. When `Attachments:` lists `file_id=<id>`, run `$GTD channel read-file --sub <sub> --file-id <id> [--channel <ch>] [--message <msg>]`, then call `read_file` on the returned `localPath` (`0o600`) to inspect images or files before triaging GitHub Issues/PRs.
4. Reply into the same thread with `$GTD channel send --sub <sub> --channel <ch> --thread <thId> --text "..." [--file <absPath>]`. Confirm with the user before irreversible or broad channel announcements; never send credential/secret files or leak tokens.
