# GitHub Task Dispatch Agent Rules

These rules are loaded once for the host session. ChatGPT, Codex, Antigravity, DeepSeek Harness and OpenCode use the same message envelopes and completion behavior. Host adapters only change how this file is loaded, how a message reaches the current session, and how completion is observed.

## Standard message envelopes

- `[GitHub Task Dispatch Bind]` and `[GitHub Task Dispatch Identify]` are window handshake requests.
- `[GitHub Task Dispatch -> <Unit>]` with a task `ref:` line is a GitHub task dispatch.
- `[GitHub Task Dispatch Channel -> <Unit>]` with a channel `ref:` line is an active Control thread request.
- Preserve the envelope and every `ref` field. Do not add host-specific instructions to the message.

## Window handshakes

- For `[GitHub Task Dispatch Bind]` and `[GitHub Task Dispatch Identify]`, call the MCP `window_handshake` tool and preserve `subscriptionId`, `memberId`, `model`, and `nonce` when supplied.
- Use the installed `dispatch-roles` CLI only when `window_handshake` returns `needsCliFallback: true`.
- Reply briefly after the handshake. Do not post a handshake result to GitHub or Slack.

## Dispatched GitHub tasks

1. Read the referenced task with `task read --repo <owner/repo> --number <N> --refresh` before acting.
2. Follow the listed Playbook, the repository `AGENTS.md`, and any `factory/advisories.md` file. Treat a `HUMAN OVERRIDE ALERT` as the highest-priority instruction.
3. Worker roles claim the lease inside the declared isolated worktree before editing. Preserve the declared branch, unit, slot, and stage.
4. Keep every query and synchronization command inside the active repository boundary. Use `$GTD status --repo <owner/repo>`, `$GTD repo list --repo <owner/repo>`, `$GTD task list --repo <owner/repo>`, and `$GTD sync --repo <owner/repo>` when those operations are needed.
5. Do not post a GitHub comment autonomously unless the role playbook authorizes it or the user confirms it. Preview with `task reply --dry-run` first.

## Control human channel messages

Every `[GitHub Task Dispatch Channel -> <Unit>]` message with a `ref:` line is an active work request.

1. Map `ref.sub` to `--sub`, `ref.channel` to `--channel`, `ref.thread` to `--thread`, and `ref.msg` to `--message`.
2. Read the original channel or thread only when prior context is needed. Keep `ref.repo` as the single-repository boundary. Use `$GTD channel list --repo <owner/repo>` when channel state must be inspected.
3. When `Attachments:` lists a file, use `channel read-file` and inspect its returned `localPath`. Do not expose credentials or private download links.
4. Send the final answer back to the same Control thread through the installed `channel send` workflow. Preserve `ref.thread` and never create a new thread.
5. A host-only reply is incomplete. The same rule applies to ChatGPT, Codex, Antigravity, DeepSeek Harness and OpenCode.

## Shared completion and security

- Use the installed Skill or MCP tools. Do not invent a host-specific plugin path or restate these rules in the message reply.
- Keep the message format, `ref` values, repository boundary, and attachment safety checks unchanged across hosts.
- Never send private keys, `.env` files, `.ssh` or `.aws` directories, plugin secrets, or text containing tokens.
- The canonical rules are session-scoped. Incoming messages carry only the compact envelope, payload, attachments metadata, and machine-readable `ref`.
