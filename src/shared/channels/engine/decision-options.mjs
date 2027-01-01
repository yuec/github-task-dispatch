export const MAX_QUICK_REPLIES = 4;
export const MAX_QUICK_REPLY_LENGTH = 60;
export const MAX_SLACK_INITIAL_COMMENT_LENGTH = 4000;

export const PLACEHOLDER_OPTION_RE =
  /^(?:[.…\-—_~\s]+|<[^<>]{1,40}>|\[[^[\]]{1,40}\]|文案|选项|内容|原因|说明|具体意见|xxx+)$/i;

export const UNKNOWN_BLOCK_NOTICE = '待 Control 诊断上下文后补充定制选项';

const MATRIX_ALIAS_MAP = {
  cycle: 'dependency_cycle',
  identity_audit: 'github_identity_mismatch',
  lease_watchdog: 'lease_watchdog_exhausted',
};

export const DECISION_OPTIONS_MATRIX = Object.freeze({
  rework_limit_exceeded: Object.freeze([
    '[推荐] 复位返工计数并带明确根因打回重写',
    '拆小需求并退回 stage:plan 重规划',
    '暂缓处理，由人工接管排查根因',
  ]),
  inflight_dependency_added: Object.freeze([
    '[推荐] 保持在途 Worker 收尾，依赖单先行',
    '暂停当前任务，等待前置依赖合入',
    '移除误挂的前置 blocked_by 依赖',
  ]),
  pr_misplaced_work: Object.freeze([
    '[推荐] 将 stage:work 与返工标记迁回关联 Issue',
    '暂不改动标签，先人工核查 PR 关联关系',
  ]),
  dependency_cycle: Object.freeze([
    '[推荐] 由 Control 诊断并移除一条冗余 blocked_by 破环',
    '暂缓调整，等待人工确认依赖拆解顺序',
  ]),
  github_identity_mismatch: Object.freeze([
    '[推荐] 切换正确绑定账号重跑并解除 stage:blocked',
    '暂停该任务自动派发，人工核查账号绑定配置',
  ]),
  lease_watchdog_exhausted: Object.freeze([
    '[推荐] 检查遗留 worktree 后释放槽位重新派发',
    '暂缓派发，由人工接管排查超时原因',
    '重置任务至 stage:plan 重新评估拆分粒度',
  ]),
  auto_merge_queue_blocked: Object.freeze([
    '[推荐] 由 Control 诊断阻断门禁并人工确认后合入',
    '打回修改或补齐门禁后重新进入 merge-queue',
    '暂缓合入，等待人工复核高危改动或权限',
  ]),
  'stage:human-gate': Object.freeze([
    '[推荐] 同意按当前方案推进并解除 stage:human-gate',
    '打回修改：请补充具体整改意见',
    '暂缓拍板，等待进一步信息补充',
  ]),
  'stage:blocked': Object.freeze([
    '[推荐] 由 Control 诊断阻塞原因并给出解除方案',
    '人工已解除外部阻塞，恢复自动推进',
    '暂缓处理，等待人工补充处理指令',
  ]),
  unknown: Object.freeze([
    '[推荐] 由 Control 诊断并给出方案',
    '暂缓等待人工补充',
  ]),
});

function cleanSingleLine(raw) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\u00b7/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingOptionPrefix(raw) {
  return String(raw ?? '').replace(/^(?:\d+[.)、]\s*)+/, '').trim();
}

function charLength(raw) {
  return Array.from(String(raw ?? '')).length;
}

function clipChars(raw, maxLength) {
  const clean = String(raw ?? '');
  if (!(maxLength > 0)) return '';
  const chars = Array.from(clean);
  return (chars.length > maxLength ? chars.slice(0, maxLength).join('') : clean).trim();
}

/**
 * Return true if an option text is empty or a generic placeholder such as "文案", "<xxx>", or "...".
 */
export function isPlaceholderOption(option) {
  const clean = cleanSingleLine(option);
  if (!clean) return true;
  if (PLACEHOLDER_OPTION_RE.test(clean)) return true;
  const withoutPrefix = stripLeadingOptionPrefix(clean);
  if (!withoutPrefix || PLACEHOLDER_OPTION_RE.test(withoutPrefix)) return true;
  return false;
}

/**
 * Normalize structured quick-reply options (trim, single-line, <= 60 chars, filter placeholders, dedupe, max 4).
 */
export function normalizeQuickReplies(
  options,
  { maxCount = MAX_QUICK_REPLIES, maxLength = MAX_QUICK_REPLY_LENGTH } = {}
) {
  if (!Array.isArray(options) || options.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of options) {
    const clean = stripLeadingOptionPrefix(cleanSingleLine(item));
    if (!clean || isPlaceholderOption(clean)) continue;
    const clipped = clipChars(clean, maxLength);
    if (!clipped || isPlaceholderOption(clipped) || seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= maxCount) break;
  }
  return out;
}

/**
 * Return 2-4 concrete, non-placeholder decision options for a given alert kind or task stage.
 */
export function getDefaultDecisionOptions(kindOrStage, context = {}) {
  const rawKey = String(kindOrStage || '').trim();
  const canonicalKey = MATRIX_ALIAS_MAP[rawKey] || rawKey;
  const item = context?.item || null;
  const extra = context?.extra || {};
  const num = Number(context?.issueNumber || item?.number || extra?.number || 0);
  const tag = Number.isFinite(num) && num > 0 ? `#${Math.trunc(num)}` : '';

  if (canonicalKey === 'rework_limit_exceeded') {
    const first = tag
      ? `[推荐] 复位 ${tag} 返工计数并带明确根因打回重写`
      : DECISION_OPTIONS_MATRIX.rework_limit_exceeded[0];
    return normalizeQuickReplies([
      first,
      DECISION_OPTIONS_MATRIX.rework_limit_exceeded[1],
      DECISION_OPTIONS_MATRIX.rework_limit_exceeded[2],
    ]);
  }

  if (canonicalKey === 'inflight_dependency_added') {
    const firstBlocker = Number(extra?.blockedByOpen?.[0]?.number || 0);
    const first = firstBlocker > 0
      ? `[推荐] 保持在途 Worker 收尾，#${Math.trunc(firstBlocker)} 先行`
      : DECISION_OPTIONS_MATRIX.inflight_dependency_added[0];
    return normalizeQuickReplies([
      first,
      DECISION_OPTIONS_MATRIX.inflight_dependency_added[1],
      DECISION_OPTIONS_MATRIX.inflight_dependency_added[2],
    ]);
  }

  if (canonicalKey === 'pr_misplaced_work') {
    const linkedNum = Number(extra?.linkedIssueNumbers?.[0] || 0);
    const first = linkedNum > 0
      ? `[推荐] 将 stage:work 与标记迁回关联 Issue #${Math.trunc(linkedNum)}`
      : DECISION_OPTIONS_MATRIX.pr_misplaced_work[0];
    return normalizeQuickReplies([first, DECISION_OPTIONS_MATRIX.pr_misplaced_work[1]]);
  }

  if (canonicalKey === 'lease_watchdog_exhausted') {
    const branchHint = cleanSingleLine(context?.branchHint || '');
    const candidateFirst = branchHint
      ? `[推荐] 检查 ${branchHint} 后释放槽位重新派发`
      : DECISION_OPTIONS_MATRIX.lease_watchdog_exhausted[0];
    const first = charLength(candidateFirst) <= MAX_QUICK_REPLY_LENGTH
      ? candidateFirst
      : DECISION_OPTIONS_MATRIX.lease_watchdog_exhausted[0];
    return normalizeQuickReplies([
      first,
      DECISION_OPTIONS_MATRIX.lease_watchdog_exhausted[1],
      DECISION_OPTIONS_MATRIX.lease_watchdog_exhausted[2],
    ]);
  }

  if (canonicalKey === 'auto_merge_queue_blocked') {
    const isPartial = Boolean(context?.partial || extra?.partial);
    if (isPartial) {
      return normalizeQuickReplies([
        '[推荐] PR 已合入，人工补齐 stage:done 标签后关闭跟进',
        '由 Control 核查合入后收尾状态并确认本机同步',
      ]);
    }
    const baseList = DECISION_OPTIONS_MATRIX.auto_merge_queue_blocked;
    const first = tag
      ? `[推荐] 由 Control 诊断 ${tag} 阻断门禁并确认合入方案`
      : baseList[0];
    return normalizeQuickReplies([first, baseList[1], baseList[2]]);
  }

  const baseList = DECISION_OPTIONS_MATRIX[canonicalKey] || DECISION_OPTIONS_MATRIX.unknown;
  return normalizeQuickReplies(baseList);
}

/**
 * Resolve a concise human-readable label for a split decision thread notice.
 */
export function resolveDecisionSplitLabel(stage = '', splitSummary = '') {
  const cleanSummary = String(splitSummary || '').replace(/[\r\n\u00b7]+/g, ' ').trim();
  if (cleanSummary) return cleanSummary;
  switch (String(stage || '').trim()) {
    case 'stage:human-gate':
      return '需要人工审批';
    case 'stage:blocked':
      return '任务已阻塞';
    case 'dependency_cycle':
    case 'cycle':
      return 'DAG 循环依赖告警';
    case 'inflight_dependency_added':
      return 'DAG 在途依赖变更告警';
    case 'rework_limit_exceeded':
      return '返工熔断告警';
    case 'github_identity_mismatch':
    case 'identity_audit':
      return 'GitHub 身份校验异常';
    case 'lease_watchdog_exhausted':
    case 'lease_watchdog':
      return '租约看门狗熔断告警';
    case 'pr_misplaced_work':
      return 'PR 错贴工作流标记';
    case 'auto_merge_queue_blocked':
      return '自动合单已阻断';
    default:
      return String(stage || '需要人工决策').replace(/[\r\n\u00b7]+/g, ' ').trim();
  }
}

/**
 * Append numbered options (`1. ...`) to outbound message text idempotently with optional length cap.
 */
export function appendNumberedOptionsToText(text = '', options = [], { maxLength = 0 } = {}) {
  const baseText = String(text || '').trim();
  const normalized = normalizeQuickReplies(options);
  if (normalized.length === 0) return baseText;

  const lines = normalized.map((opt, idx) => `${idx + 1}. ${opt}`);
  const numberedBlock = lines.join('\n');

  let combined = numberedBlock;
  if (baseText) {
    const baseLines = baseText.split(/\r?\n/).map((line) => line.trim());
    while (baseLines.length > 0 && !baseLines[baseLines.length - 1]) {
      baseLines.pop();
    }
    const alreadyHasTail =
      baseLines.length >= lines.length &&
      lines.every((line, idx) => baseLines[baseLines.length - lines.length + idx] === line);
    combined = alreadyHasTail ? baseText : `${baseText}\n\n${numberedBlock}`;
  }

  const limit = Number(maxLength) || 0;
  if (!(limit > 0) || charLength(combined) <= limit) {
    return combined;
  }

  if (!baseText) {
    return clipChars(numberedBlock, limit);
  }

  const blockLen = charLength(numberedBlock);
  if (blockLen + 2 <= limit) {
    const textBudget = limit - blockLen - 2;
    if (textBudget >= 16) {
      const clippedBase = `${clipChars(baseText, textBudget - 3).trimEnd()}...`;
      return `${clippedBase}\n\n${numberedBlock}`;
    }
  }

  // When options alone cannot fit alongside a short core prompt, preserve the core prompt first.
  const baseLen = charLength(baseText);
  if (baseLen <= limit) {
    const remaining = limit - baseLen - 2;
    if (remaining <= 0) return baseText;
    const fittedLines = [];
    let used = 0;
    for (const line of lines) {
      const lineLen = charLength(line);
      const sep = fittedLines.length > 0 ? 1 : 0;
      if (used + sep + lineLen <= remaining) {
        fittedLines.push(line);
        used += sep + lineLen;
      } else {
        break;
      }
    }
    return fittedLines.length > 0 ? `${baseText}\n\n${fittedLines.join('\n')}` : baseText;
  }

  return `${clipChars(baseText, limit - 3).trimEnd()}...`;
}

/**
 * Enforce >= 2 valid non-placeholder options for decision/blocked outbound messages (fail-closed).
 */
export function assertDecisionOptions(options, context = {}) {
  const valid = normalizeQuickReplies(options);
  if (valid.length >= 2) {
    return valid;
  }
  const details = [];
  if (context?.stage) details.push(`stage=${context.stage}`);
  if (Number(context?.issueNumber) > 0) details.push(`issue=#${Math.trunc(Number(context.issueNumber))}`);
  if (context?.decisionRequest) details.push('decisionRequest=true');
  if (context?.source) details.push(`source=${context.source}`);
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  const err = new Error(
    `阻塞或决策消息至少需要 2 条具体非占位选项${detailSuffix}，当前有效选项仅 ${valid.length} 条。请补充至少 2 个 --option "<具体操作>"（首条建议以 [推荐] 开头）；若本次仅为已解除/纯结项/纯进度同步且无需人工决策，请显式传入 --no-decision。`
  );
  err.code = 'MISSING_DECISION_OPTIONS';
  err.validCount = valid.length;
  err.context = { ...context };
  throw err;
}
