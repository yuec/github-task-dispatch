import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Shared contract for messages delivered from a configured Control channel.
 * Every host adapter receives the same message envelope. Host-specific
 * adapters only decide how the canonical Agent Rules are loaded, how the
 * envelope is injected, and how a completed answer is observed.
 */

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const AGENT_RULES_PATH = path.join('rules', 'AGENTS.md');

const FALLBACK_AGENT_RULES = `# GitHub Task Dispatch Agent Rules

These rules are loaded once for the host session. A prompt with a GitHub Task Dispatch header and a ref line is an active request. Keep the message envelope unchanged and use the installed Skill or MCP tools for operations.

## Window handshakes

Use MCP window_handshake for [GitHub Task Dispatch Bind] and [GitHub Task Dispatch Identify]. Preserve the supplied subscriptionId, memberId, model, and nonce. Use the local dispatch-roles CLI only when the tool returns needsCliFallback.

## Dispatched GitHub tasks

Read the referenced repository and task before acting. Follow the listed playbook and repository AGENTS.md. Keep all queries scoped with --repo <owner/repo>, and follow lease and worktree instructions for Worker roles.

## Control channel messages

Every [GitHub Task Dispatch Channel -> <Unit>] message with ref: is an active Control thread request. Preserve ref.sub, ref.repo, ref.channel, ref.thread, and ref.msg. Read the thread when context is needed, then send the final answer back to the same Control thread through the installed channel send workflow. A host-only reply is incomplete and a new thread must not be created.

## Shared completion contract

Use the installed Skill or MCP tools instead of inventing host-specific paths. When shell access is needed, use the host-installed dispatch CLI. Keep status --repo <owner/repo>, repo list --repo <owner/repo>, and channel list --repo <owner/repo> within the active repository boundary.`;

/**
 * Load the canonical rules bundled with the plugin. The fallback keeps MCP
 * instructions useful during development or when a host bundle is incomplete.
 */
export function readAgentRules(root = SOURCE_ROOT) {
  const cleanRoot = String(root || '').trim() || SOURCE_ROOT;
  const filePath = path.join(cleanRoot, AGENT_RULES_PATH);
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    return content || FALLBACK_AGENT_RULES;
  } catch {
    return FALLBACK_AGENT_RULES;
  }
}

/**
 * Kept for callers that imported the old constant. Message builders no longer
 * insert this text into every prompt because Agent Rules are session-scoped.
 */
export const CONTROL_CHANNEL_REPLY_CONTRACT = [
  '[GitHub Task Dispatch Control Channel Contract] Treat this as an active work request. After handling it, send the final answer to the same Control thread through the installed channel send workflow using ref.sub, ref.channel, ref.thread, and ref.msg. A host-only reply is incomplete. Preserve ref.repo and never create a new thread.',
].join('\n');

const CONTROL_CHANNEL_HEADER_RE = /^\[GitHub Task Dispatch Channel -> [^\]]+\]/m;
const REF_LINE_RE = /^ref:\s+(.+)$/m;

function parseKeyValueLine(line) {
  const result = {};
  for (const token of String(line || '').trim().split(/\s+/u)) {
    const split = token.indexOf('=');
    if (split <= 0) continue;
    const key = token.slice(0, split).trim();
    const value = token.slice(split + 1).trim();
    if (key && value) result[key] = value;
  }
  return result;
}

/**
 * Parse the machine-readable ref attached to a Control channel prompt.
 * Returns null for ordinary host prompts.
 */
export function parseControlChannelRef(prompt) {
  const text = String(prompt || '');
  if (!CONTROL_CHANNEL_HEADER_RE.test(text)) return null;
  const match = REF_LINE_RE.exec(text);
  if (!match) return null;
  const values = parseKeyValueLine(match[1]);
  const required = ['provider', 'sub', 'repo', 'channel', 'thread', 'msg'];
  if (required.some((key) => !String(values[key] || '').trim())) return null;
  return {
    provider: String(values.provider).trim(),
    subscriptionId: String(values.sub).trim(),
    repo: String(values.repo).trim(),
    channelId: String(values.channel).trim(),
    threadId: String(values.thread).trim(),
    messageId: String(values.msg).trim(),
    task: String(values.task || '').trim(),
  };
}

export function isControlChannelPrompt(prompt) {
  return Boolean(parseControlChannelRef(prompt));
}

