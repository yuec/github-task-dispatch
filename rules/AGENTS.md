# GitHub Task Dispatch Rules

## 1. Window Handshakes (`[GitHub Task Dispatch Bind]` / `[GitHub Task Dispatch Identify]`)

- **`[GitHub Task Dispatch Bind]`**: Read `ANTIGRAVITY_CONVERSATION_ID` (e.g., `printenv ANTIGRAVITY_CONVERSATION_ID`), call `gh_dispatch_bind_conversation(subscriptionId, memberId?, conversationId)`, and reply briefly confirming the binding. Never post to GitHub.
- **`[GitHub Task Dispatch Identify]`**: Read `ANTIGRAVITY_CONVERSATION_ID`, call `gh_dispatch_identify_window(conversationId)`, and reply briefly confirming window identification. Never post to GitHub.

## 2. Dispatched GitHub Tasks (`[GitHub Task Dispatch -> <Unit>]`)

Messages ending with `ref: repo=<owner/repo> number=<N> kind=<issue|pr> sub=<subscriptionId> unit=<Unit> slot=<slot> stage=<stage> event=<eventKey>` are task dispatches:

1. Call `gh_dispatch_read_task(repo, number, refresh=true)` first to inspect the full body, active `factory:lease` locks, human overrides, and complete timeline.
2. Follow the listed `Playbook:` (if present), repository `AGENTS.md`, and `factory/advisories.md` if present. Treat any `HUMAN OVERRIDE ALERT` as highest priority.
3. For Worker roles, claim the CAS lease (`Lease:` command or `--issue <N> --unit <Unit> --slot <slot>`) inside an isolated git worktree (`Branch:`) before editing code.
4. When Control needs human input and `Channel:` is listed, send a concise decision card via `gh_dispatch_channel_send(subscriptionId=sub, repo=repo, issueNumber=number, text="...")` (auto-anchors a 1:1 thread).
5. Never post GitHub comments autonomously unless role SOP explicitly authorizes it or the user confirms; preview first with `gh_dispatch_reply(..., dryRun=true)`.

## 3. Control Human Channel Messages (`[GitHub Task Dispatch Channel -> <Unit>]`)

Messages ending with `ref: provider=<provider> sub=<subscriptionId> repo=<owner/repo> channel=<channelId> thread=<threadId> msg=<messageId>` (and optional `task=<owner/repo>#<N>`) are notifications forwarded from Control's external channel:

1. Map `ref:` keys directly to tool arguments: `sub` -> `subscriptionId`, `channel` -> `channelId`, `thread` -> `threadId`, `msg` -> `messageId`, and optional `task=<r>#<n>` -> `repo="<r>", issueNumber=<n>`.
2. Call `gh_dispatch_channel_read(subscriptionId, channelId, threadId, refresh=true)` whenever prior channel or thread context is needed.
3. When `Attachments:` lists `file_id=<id>`, call `gh_dispatch_channel_read_attachment(subscriptionId, fileId, channelId?, messageId?, refresh?, includeBase64?)` to inspect images inline (<= 4 MiB) and get the cached `localPath` (`0o600`). Reuse inspected screenshot details or `localPath` when triaging GitHub Issues/PRs.
4. Reply into the same thread with `gh_dispatch_channel_send(subscriptionId, channelId, threadId, text, filePaths?, repo?, issueNumber?, dryRun?)`. Confirm with the user before irreversible or broad channel announcements; never send credential/secret files or leak tokens.
