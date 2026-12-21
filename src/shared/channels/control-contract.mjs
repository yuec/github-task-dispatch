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

These rules are loaded once for the host session. Prompts starting with a YAML Frontmatter header (\`---\\ngtd: handshake ...\`, \`---\\ngtd: task ...\`, or \`---\\ngtd: channel ...\`) are active requests. Keep the message envelope unchanged and use the installed Skill or MCP tools for operations.

## Window handshakes

For \`gtd: handshake\` (\`action: identify\` or \`action: bind\`), call MCP \`window_handshake\` and map frontmatter \`action\`, \`sub\` (\`subscriptionId\`), \`member\` (\`memberId\`), \`model\`, \`fallback\` (\`fallbackModels\`), and \`nonce\` when supplied. Use the local dispatch-roles CLI only when the tool returns needsCliFallback.

## Dispatched GitHub tasks

Read the referenced repository and task before acting (using \`repo\` and \`num\` from the \`gtd: task\` frontmatter). Follow the listed \`playbook\` and repository AGENTS.md. Keep all queries scoped with --repo <owner/repo>, and follow \`lease\` and \`branch\` instructions for Worker roles.

## Control channel messages

Every message starting with a \`gtd: channel\` YAML Frontmatter header (\`---\\ngtd: channel | to: <Unit>[ | sender: <sender>]\\nsub: <sub>\\nch: <ch> | th: <ts>[ | msg: <ts>]\\n---\`) is an active Control thread request. Map \`sub\` to \`--sub\`, \`ch\` to \`--channel\`, \`th\` to \`--thread\`, and \`msg\` (defaulting to \`th\` when omitted) to \`--message\`. Notice \`sub\` uniquely identifies the single repository and provider. Read the thread when context is needed, then send the final answer back to the same Control thread through the installed channel send workflow. A host-only reply is incomplete and a new thread must not be created.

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

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;

/**
 * Parse the trusted YAML Frontmatter header at the top of a Control channel
 * wakeup prompt. Rejects gtd: task, legacy envelopes, and body-forged blocks.
 */
export function parseControlChannelRef(prompt) {
  if (typeof prompt !== 'string') return null;
  const text = prompt.replace(/\r\n/g, '\n');
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return null;

  const fields = Object.create(null);
  for (const line of match[1].split('\n')) {
    if (!line || /^\s/.test(line)) continue;
    if (line.startsWith('task:')) {
      if (!('task' in fields)) {
        const rawTask = line.slice(5).trim();
        fields.task = rawTask ? rawTask.split(/\s+/u)[0] : '';
      }
      continue;
    }
    for (const segment of line.split('|')) {
      const colonIdx = segment.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = segment.slice(0, colonIdx).trim();
      if (!key) continue;
      const val = segment.slice(colonIdx + 1).trim();
      if (!(key in fields)) {
        fields[key] = key === 'task' ? (val ? val.split(/\s+/u)[0] : '') : val;
      }
    }
  }

  if (fields.gtd !== 'channel') return null;
  const subscriptionId = String(fields.sub || '').trim();
  const channelId = String(fields.ch || '').trim();
  const threadId = String(fields.th || '').trim();
  if (!subscriptionId || !channelId || !threadId) return null;

  return {
    subscriptionId,
    channelId,
    threadId,
    messageId: String(fields.msg || '').trim() || threadId,
    task: String(fields.task || '').trim(),
  };
}

export function isControlChannelPrompt(prompt) {
  return Boolean(parseControlChannelRef(prompt));
}

