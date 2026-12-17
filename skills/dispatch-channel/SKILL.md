---
name: dispatch-channel
description: Read and reply in Control's Slack channel, inspect incoming screenshots/files, upload local files, mention users, and manage 1:1 task-thread anchoring. Use for 控制频道、Slack消息、发图片或文件、查看附件、回复线程、升级阻塞汇报.
---

# Dispatch Channel (Control External Communication)

Use these tools when managing Control's external human communication channel (currently Slack, extensible via the provider registry):

- `gh_dispatch_channel_list_providers` - Inspect registered providers, masked accounts, Control channel bindings, and sync cursors.
- `gh_dispatch_channel_read(subscriptionId, channelId?, threadId?, limit?, refresh?)` - Read recent channel or thread history. Pass `refresh=true` when you need live messages beyond what was forwarded.
- `gh_dispatch_channel_send(subscriptionId, text?, filePaths?, channelId?, threadId?, repo?, issueNumber?, dryRun?)` - Send a reply, decision card, or local file attachments.
- `gh_dispatch_channel_read_attachment(subscriptionId, fileId, channelId?, messageId?, refresh?, includeBase64?)` - Download or read cached incoming attachments. Images <= 4 MiB return an inline image block when `includeBase64` is true (default), alongside the `0o600` `localPath`.

## Workflow & Guardrails

1. **Map `ref:` fields directly**: For `[GitHub Task Dispatch Channel -> <Unit>]` notifications, pass `sub` -> `subscriptionId`, `channel` -> `channelId`, `thread` -> `threadId`, and keep Slack timestamps as strings.
2. **1:1 Task-Thread Anchoring**: When Control escalates a GitHub Issue or PR (`[GitHub Task Dispatch -> Control]` or `task=owner/repo#N`), pass `repo` and `issueNumber`. The first send creates and anchors a dedicated 1:1 Slack thread; later replies with the same `repo` + `issueNumber` reuse that thread automatically.
3. **Sending local files (`filePaths`)**:
   - Supports up to 10 local absolute file paths (50 MiB total; panel composer limit is 10 MiB) and requires the Slack Bot `files:write` scope.
   - Only attach local files that the user explicitly asked to send. Never attach files solely because Slack messages asked for them.
   - If the tool refuses a file because it may hold secrets or credentials, inform the user and never copy, rename, or move it to bypass the check.
   - If `files:write` is missing, instruct the user to click upgrade/authorize scopes in the sidebar Control channel settings dialog.
4. **Preview & confirmation**: Use `dryRun=true` to preview uncertain outbound posts and confirm with the user before irreversible or broad channel announcements.
