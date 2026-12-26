import type { ChannelMessageItem } from '@/types';
import {
  MAX_QUICK_REPLIES,
  MAX_QUICK_REPLY_LENGTH,
  PLACEHOLDER_OPTION_RE,
} from '../../../shared/channels/engine/decision-options.mjs';

export { MAX_QUICK_REPLIES, MAX_QUICK_REPLY_LENGTH };

export interface QuickReplyTaskContext {
  number?: number;
  stage?: string;
  category?: string;
  statusLabel?: string;
}

export interface DeriveThreadQuickRepliesInput {
  messages: ChannelMessageItem[];
  taskContext?: QuickReplyTaskContext | null;
  targetIssueNumber?: number | null;
}

const NO_DECISION_RE =
  /(?:无需(?:人工)?(?:决策|介入|拍板|审批|处理|操作)|已合入|已完结)/;

const QUOTED_SEGMENT_PATTERN =
  '(?:「([^「」\\n]{1,80})」|『([^『』\\n]{1,80})』|“([^“”\\n]{1,80})”|"([^"\\n]{1,80})")';

const REPLY_COMMAND_CLAUSE_RE = new RegExp(
  `(?<![已未曾没])(?:请|可以|直接|明确|只需|确认后)?回复(?:\\s*(?:我|以下|如下|指令|内容))?\\s*[:：]?\\s*(${QUOTED_SEGMENT_PATTERN}(?:\\s*(?:或|或者|还是|\\/|、|，|,)\\s*(?:(?:请|可以|直接|明确|只需)?回复\\s*[:：]?\\s*)?${QUOTED_SEGMENT_PATTERN})*)`,
  'g'
);

const SINGLE_QUOTED_RE = new RegExp(QUOTED_SEGMENT_PATTERN, 'g');

const LABELED_LINE_OPTION_RE =
  /(?:^|\n|[;；|])\s*(?:[-*•>]\s*)?(?:\*{1,2})?(?:(选项|方案)\s*([A-Za-z0-9一二三四])|(\d+[A-Da-d]))(?:\*{1,2})?\s*[:：.、)\]]\s*([^\n;；|]+)/g;

const INLINE_CODE_PAIR_RE =
  /\b(\d+[A-Da-d])\b(?:\s*(?:\/|或|或者|还是|、|,|，)\s*\b\d+[A-Da-d]\b){1,3}/g;

const INLINE_NAMED_PAIR_RE =
  /((?:选项|方案)\s*[A-Za-z0-9一二三四])(?:\s*(?:\/|或|或者|还是|、|,|，)\s*(?:选项|方案)\s*[A-Za-z0-9一二三四]){1,3}/g;

function cleanOptionText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function normalizeQuickReplyOptions(
  options: unknown,
  {
    maxCount = MAX_QUICK_REPLIES,
    maxLength = MAX_QUICK_REPLY_LENGTH,
  }: { maxCount?: number; maxLength?: number } = {}
): string[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of options) {
    const clean = cleanOptionText(item);
    if (!clean || PLACEHOLDER_OPTION_RE.test(clean)) continue;
    const chars = Array.from(clean);
    const clipped = (chars.length > maxLength ? chars.slice(0, maxLength).join('') : clean).trim();
    if (!clipped || PLACEHOLDER_OPTION_RE.test(clipped) || seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= maxCount) break;
  }
  return out;
}

function hasNoDecisionFlag(msg: ChannelMessageItem | null | undefined): boolean {
  return Boolean(msg?.noDecision || msg?.raw?.noDecision);
}

function isValidThreadMessage(msg: ChannelMessageItem | null | undefined): msg is ChannelMessageItem {
  if (!msg || typeof msg !== 'object') return false;
  if (hasNoDecisionFlag(msg)) return true;
  if (String(msg.text || '').trim()) return true;
  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) return true;
  if (Array.isArray(msg.quickReplies) && msg.quickReplies.length > 0) return true;
  if (Array.isArray(msg.raw?.quickReplies) && msg.raw.quickReplies.length > 0) return true;
  return false;
}

function toPositiveIssueNum(val: unknown): number {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function getBotMessageIssueNumber(msg: ChannelMessageItem): number {
  return (
    toPositiveIssueNum(msg.targetIssueNumber) ||
    toPositiveIssueNum(msg.issueNumber) ||
    toPositiveIssueNum(msg.raw?.targetIssueNumber) ||
    toPositiveIssueNum(msg.raw?.issueNumber) ||
    toPositiveIssueNum(msg.linkedTask?.number)
  );
}

function getHumanExplicitIssueNumber(msg: ChannelMessageItem): number {
  return (
    toPositiveIssueNum(msg.targetIssueNumber) ||
    toPositiveIssueNum(msg.issueNumber) ||
    toPositiveIssueNum(msg.raw?.targetIssueNumber) ||
    toPositiveIssueNum(msg.raw?.issueNumber)
  );
}

function getSortedValidMessages(messages: ChannelMessageItem[]): ChannelMessageItem[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const indexed = messages
    .filter(isValidThreadMessage)
    .map((msg, idx) => ({ msg, idx, ts: Number(msg.created_at_ms || 0) || 0 }));
  indexed.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));
  return indexed.map((entry) => entry.msg);
}

function getStructuredQuickReplies(msg: ChannelMessageItem): string[] {
  const structured = Array.isArray(msg.quickReplies)
    ? msg.quickReplies
    : Array.isArray(msg.raw?.quickReplies)
      ? msg.raw.quickReplies
      : [];
  return normalizeQuickReplyOptions(structured);
}

function getLatestValidMessage(messages: ChannelMessageItem[]): ChannelMessageItem | null {
  const sorted = getSortedValidMessages(messages);
  return sorted.length > 0 ? sorted[sorted.length - 1] : null;
}

function isHumanSentMessage(msg: ChannelMessageItem): boolean {
  const source = String(msg.source || msg.raw?.source || '').trim();
  if (source === 'ui_sent') return true;
  if (source === 'agent_sent' || source === 'assistant_relay') return false;
  if (msg.is_bot || msg.isSelfBot || msg.direction === 'outbound') return false;
  return true;
}

function extractQuotedReplyCommands(text: string): string[] {
  const found: string[] = [];
  for (const clauseMatch of text.matchAll(REPLY_COMMAND_CLAUSE_RE)) {
    const clause = clauseMatch[1] || '';
    for (const qm of clause.matchAll(SINGLE_QUOTED_RE)) {
      const inner = qm[1] ?? qm[2] ?? qm[3] ?? qm[4] ?? '';
      if (inner) found.push(inner);
    }
  }
  return normalizeQuickReplyOptions(found);
}

function extractPairedEnumeratedOptions(text: string): string[] {
  const labeled: string[] = [];
  for (const m of text.matchAll(LABELED_LINE_OPTION_RE)) {
    const kind = m[1] ? cleanOptionText(m[1]) : '';
    const numOrLetter = m[2] ? cleanOptionText(m[2]).toUpperCase() : '';
    const code = m[3] ? cleanOptionText(m[3]).toUpperCase() : '';
    const desc = stripInlineMarkdown(cleanOptionText(m[4] || ''));
    if (!desc) continue;
    if (kind && numOrLetter) {
      labeled.push(`${kind} ${numOrLetter}：${desc}`);
    } else if (code) {
      labeled.push(`${code}：${desc}`);
    }
  }
  const normalizedLabeled = normalizeQuickReplyOptions(labeled);
  if (normalizedLabeled.length >= 2) {
    return normalizedLabeled;
  }

  for (const m of text.matchAll(INLINE_CODE_PAIR_RE)) {
    const tokens = m[0].match(/\b\d+[A-Da-d]\b/g) || [];
    const normalized = normalizeQuickReplyOptions(tokens.map((t) => t.toUpperCase()));
    if (normalized.length >= 2) return normalized;
  }

  for (const m of text.matchAll(INLINE_NAMED_PAIR_RE)) {
    const tokens = m[0].match(/(?:选项|方案)\s*[A-Za-z0-9一二三四]/g) || [];
    const normalized = normalizeQuickReplyOptions(
      tokens.map((t) => t.replace(/\s+/g, ' ').trim())
    );
    if (normalized.length >= 2) return normalized;
  }

  return [];
}

/**
 * Derive contextual quick-reply chips for a Control thread sheet without extra LLM calls.
 */
export function deriveThreadQuickReplies({
  messages,
  taskContext = null,
  targetIssueNumber = null,
}: DeriveThreadQuickRepliesInput): string[] {
  const effectiveTargetNum =
    toPositiveIssueNum(targetIssueNumber) || toPositiveIssueNum(taskContext?.number);

  let scopedMessages = getSortedValidMessages(messages);
  if (effectiveTargetNum > 0 && scopedMessages.length > 0) {
    const hasTargetBotMsg = scopedMessages.some(
      (m) => !isHumanSentMessage(m) && getBotMessageIssueNumber(m) === effectiveTargetNum
    );
    scopedMessages = scopedMessages.filter((m) => {
      if (isHumanSentMessage(m)) {
        const humanTarget = getHumanExplicitIssueNumber(m);
        return humanTarget === 0 || humanTarget === effectiveTargetNum;
      }
      const botIssue = getBotMessageIssueNumber(m);
      return hasTargetBotMsg ? botIssue === effectiveTargetNum : botIssue === 0;
    });
  }

  const latest = scopedMessages.length > 0 ? scopedMessages[scopedMessages.length - 1] : null;

  if (latest) {
    if (isHumanSentMessage(latest) || hasNoDecisionFlag(latest)) {
      return [];
    }

    const normalizedStructured = getStructuredQuickReplies(latest);
    if (normalizedStructured.length > 0) {
      return normalizedStructured;
    }

    const text = String(latest.text || '').trim();
    if (text) {
      const quoted = extractQuotedReplyCommands(text);
      if (quoted.length > 0) {
        return quoted;
      }

      const enumerated = extractPairedEnumeratedOptions(text);
      if (enumerated.length > 0) {
        return enumerated;
      }

      if (NO_DECISION_RE.test(text)) {
        return [];
      }
    }

    if (effectiveTargetNum > 0) {
      for (let i = scopedMessages.length - 2; i >= 0; i -= 1) {
        const prev = scopedMessages[i];
        if (isHumanSentMessage(prev) || hasNoDecisionFlag(prev)) break;
        const prevText = String(prev.text || '').trim();
        if (prevText && NO_DECISION_RE.test(prevText)) break;
        if (getBotMessageIssueNumber(prev) === effectiveTargetNum) {
          const prevStructured = getStructuredQuickReplies(prev);
          if (prevStructured.length > 0) {
            return prevStructured;
          }
        }
      }
    }
  }

  const isHumanGateContext =
    taskContext?.stage === 'stage:human-gate' || taskContext?.statusLabel === '需人工审批';
  if (isHumanGateContext) {
    return ['按当前建议推进', '补充说明：'];
  }

  const isBlockedContext =
    taskContext?.category === 'blocked' || taskContext?.stage === 'stage:blocked';
  if (isBlockedContext) {
    return ['补充说明：'];
  }

  return [];
}
