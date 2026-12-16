# GitHub Task Dispatch Rules

## Window Binding Handshake (`[GitHub Task Dispatch Bind]`)

When you receive a local handshake message starting with `[GitHub Task Dispatch Bind]` containing `subscriptionId` and optional `memberId`:
1. Read `ANTIGRAVITY_CONVERSATION_ID` from your runtime environment (run a fast read-only command such as `printenv ANTIGRAVITY_CONVERSATION_ID` if needed).
2. Call `gh_dispatch_bind_conversation(subscriptionId, memberId?, conversationId="<value>")` once so this window is registered as the target conversation for that role.
3. Reply briefly to the user confirming the window is bound. Do NOT post anything to GitHub.

## Dispatched Task Execution (`[GitHub Task Dispatch -> <Unit>]`)

Messages starting with `[GitHub Task Dispatch -> <Unit>]` and ending with `ref: repo=<owner/repo> number=<N> kind=<issue|pr> sub=<subscriptionId> unit=<Unit> slot=<slot> stage=<stage> event=<eventKey>` are local dispatch tasks routed to this Antigravity conversation by the GitHub Task Dispatch plugin:

1. Always read the full GitHub Issue or PR body, active `factory:lease` locks, human overrides, and complete timeline first by calling `gh_dispatch_read_task(repo, number, refresh=true)`.
2. Follow your role playbook and repository rules (`AGENTS.md`, `factory/playbooks/*.md`, and `factory/advisories.md` if present).
3. If the task contains a `HUMAN OVERRIDE ALERT`, treat that instruction as highest priority.
4. For Worker roles, claim the CAS lease for your assigned slot (`--issue <N> --unit <Unit> --slot <slot>`) inside an isolated git worktree before modifying code.
5. Never post GitHub comments autonomously unless your role SOP explicitly authorizes it or the user confirms; use `gh_dispatch_reply(..., dryRun=true)` when previewing.
