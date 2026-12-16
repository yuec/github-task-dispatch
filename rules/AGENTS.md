# GitHub Task Dispatch Rules

## Window Binding Handshake (`[GitHub Task Dispatch Bind]`)

When you receive a local handshake message starting with `[GitHub Task Dispatch Bind]` containing `subscriptionId` and optional `memberId`:
1. Read `ANTIGRAVITY_CONVERSATION_ID` from your runtime environment (run a fast read-only command such as `printenv ANTIGRAVITY_CONVERSATION_ID` if needed).
2. Call `gh_dispatch_bind_conversation(subscriptionId, memberId?, conversationId="<value>")` once so this window is registered as the target conversation for that role.
3. Reply briefly to the user confirming the window is bound. Do NOT post anything to GitHub.

## Window Identify Handshake (`[GitHub Task Dispatch Identify]`)

When you receive a local handshake message starting with `[GitHub Task Dispatch Identify]`:
1. Read `ANTIGRAVITY_CONVERSATION_ID` from your runtime environment (run a fast read-only command such as `printenv ANTIGRAVITY_CONVERSATION_ID` if needed).
2. Call `gh_dispatch_identify_window(conversationId="<value>")` once so the task dispatch panel knows which conversation window is active.
3. Reply briefly to the user confirming the window is identified. Do NOT post anything to GitHub.

## Dispatched Task Execution (`[GitHub Task Dispatch -> <Unit>]`)

Messages starting with `[GitHub Task Dispatch -> <Unit>]` and ending with `ref: repo=<owner/repo> number=<N> kind=<issue|pr> sub=<subscriptionId> unit=<Unit> slot=<slot> stage=<stage> event=<eventKey>` are local dispatch tasks routed to this Antigravity conversation by the GitHub Task Dispatch plugin:

1. Always read the full GitHub Issue or PR body, active `factory:lease` locks, human overrides, and complete timeline first by calling `gh_dispatch_read_task(repo, number, refresh=true)`.
2. Follow your role playbook and repository rules (`AGENTS.md`, `factory/playbooks/*.md`, and `factory/advisories.md` if present).
3. If the task contains a `HUMAN OVERRIDE ALERT`, treat that instruction as highest priority.
4. For Worker roles, claim the CAS lease for your assigned slot (`--issue <N> --unit <Unit> --slot <slot>`) inside an isolated git worktree before modifying code.
5. Never post GitHub comments autonomously unless your role SOP explicitly authorizes it or the user confirms; use `gh_dispatch_reply(..., dryRun=true)` when previewing.

## Control Human Channel Messages (`[GitHub Task Dispatch Channel -> <Unit>]`)

Messages starting with `[GitHub Task Dispatch Channel -> <Unit>]` and ending with `ref: provider=<provider> sub=<subscriptionId> repo=<owner/repo> channel=<channelId> thread=<threadId> msg=<messageId>` are notifications forwarded from a human communication channel linked to Control:

1. Call `gh_dispatch_channel_read(subscriptionId, channelId, threadId, refresh=true)` when full channel or thread context is needed.
2. When the message lists `Attachments:` with `file_id=<id>`, call `gh_dispatch_channel_read_attachment(subscriptionId, fileId, channelId?, messageId?, refresh?, includeBase64?)` to inspect images inline (returned as an image content block when within the 4 MiB limit) and retrieve the cached `localPath` (`0o600` local storage). Reuse the inspected screenshot details or `localPath` when creating, triaging, or updating GitHub Issues/PRs.
3. Decide whether and what to respond based on the repository context; confirm with the user before posting irreversible or broad announcements.
4. Reply using `gh_dispatch_channel_send(subscriptionId, channelId, threadId, text)` (supports `dryRun=true` for previewing). Never invent tokens or leak credentials.
