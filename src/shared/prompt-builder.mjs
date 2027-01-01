import { isValidApprovalMode } from './approval-mode.mjs';
import { normalizeGithubAccountId, resolveScopedGithubAccount } from './config.mjs';

function sanitizeHeaderValue(value, { stripPipes = false } = {}) {
  let clean = String(value ?? '')
    .replace(/[\r\n\v\f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripPipes) {
    clean = clean.replace(/\|/g, '/').trim();
  }
  return clean;
}

function suggestBranch({ role, number, slot }) {
  if (role === 'sensor') return `sensor/issue-${number}`;
  if (role === 'worker') {
    if (slot && slot !== 'default') {
      return `work/issue-${number}-${slot}`;
    }
    return `work/issue-${number}`;
  }
  return '';
}

function isBoilerplateTriggerSummary(summary, triggerReason = '') {
  const clean = String(summary || '').trim();
  if (!clean) return true;
  if (/^(?:stage:[a-z0-9_-]+|rule|none)\s+matched\s+\((?:stage_enter|stage_reentry|stage_rule)\)$/i.test(clean)) {
    return true;
  }
  if (
    (triggerReason === 'stage_enter' || triggerReason === 'stage_reentry' || triggerReason === 'stage_rule') &&
    /^[a-z0-9:_-]+\s+matched\s+\((?:stage_enter|stage_reentry|stage_rule)\)$/i.test(clean)
  ) {
    return true;
  }
  return false;
}

function formatHumanOverrideBlock(humanOverrides = []) {
  if (!Array.isArray(humanOverrides) || humanOverrides.length === 0) return '';
  const latest = humanOverrides[humanOverrides.length - 1];
  return [
    '!!! HUMAN OVERRIDE ALERT (必须优先服从) !!!',
    `Author: ${latest.authorLogin} (${latest.createdAtIso || 'recent'})`,
    latest.excerpt || '(See latest human-override comment on GitHub)',
    '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
  ].join('\n');
}

function resolvePromptGithubAccountId({ cfg = null, subscription = null, item = null, unit = '', githubAccountId = '' } = {}) {
  const explicit = normalizeGithubAccountId(githubAccountId);
  if (explicit) return explicit;
  if (cfg) {
    try {
      const scoped = resolveScopedGithubAccount(cfg, {
        repo: item?.repo || null,
        subscription,
        member: unit || null,
      });
      if (scoped?.id) return normalizeGithubAccountId(scoped.id);
    } catch {
      // Callers enforce fail-closed before dispatch; avoid throwing inside pure prompt formatter
    }
  }
  const unitLower = String(unit || '').trim().toLowerCase();
  const matchedMember =
    unitLower && Array.isArray(subscription?.poolMembers)
      ? subscription.poolMembers.find(
          (m) =>
            m &&
            (String(m.memberId || '').trim().toLowerCase() === unitLower ||
              String(m.unit || '').trim().toLowerCase() === unitLower)
        ) || null
      : null;
  return (
    normalizeGithubAccountId(matchedMember?.githubAccountId) ||
    normalizeGithubAccountId(subscription?.githubAccountId) ||
    ''
  );
}

function buildTaskFrontmatter({
  effectiveUnit,
  subscription,
  item,
  rawKind,
  stage,
  priority,
  track,
  slot,
  ghAccountId,
  branchHint,
  playbookPath,
  eventKey,
}) {
  const role = subscription?.role || 'custom';
  const cleanUnit = sanitizeHeaderValue(effectiveUnit || 'Agent', { stripPipes: true }) || 'Agent';
  const cleanSub = sanitizeHeaderValue(subscription?.id || '', { stripPipes: true });
  const cleanRepo = sanitizeHeaderValue(item.repo || '', { stripPipes: true });
  const num = Number(item.number) || 0;
  const cleanKind = sanitizeHeaderValue(rawKind || 'issue', { stripPipes: true }) || 'issue';
  const cleanStage = sanitizeHeaderValue(stage || 'none', { stripPipes: true }) || 'none';
  const cleanPriority = sanitizeHeaderValue(priority || 'unranked', { stripPipes: true }) || 'unranked';
  const cleanTrack = sanitizeHeaderValue(track || 'default', { stripPipes: true }) || 'default';
  const cleanSlot = sanitizeHeaderValue(slot || 'default', { stripPipes: true }) || 'default';
  const cleanGhAccount = sanitizeHeaderValue(ghAccountId || '', { stripPipes: true });
  const cleanBranch = sanitizeHeaderValue(branchHint || '');
  const cleanPlaybook = sanitizeHeaderValue(playbookPath || '');
  const cleanEvent = sanitizeHeaderValue(eventKey || '');

  const lines = [
    '---',
    `gtd: task | to: ${cleanUnit}`,
    ...(cleanSub ? [`sub: ${cleanSub}`] : []),
    `repo: ${cleanRepo} | num: ${num} | kind: ${cleanKind} | stage: ${cleanStage} | priority: ${cleanPriority} | track: ${cleanTrack} | slot: ${cleanSlot}`,
  ];

  if (cleanGhAccount) {
    lines.push(`gh_account: ${cleanGhAccount}`);
  }
  if (cleanBranch) {
    lines.push(`branch: ${cleanBranch} (isolated worktree)`);
  }
  if (role === 'worker' && subscription?.rules?.respectLeases !== false) {
    lines.push(
      `lease: node factory/runner/lease.mjs acquire --issue ${num} --unit ${cleanUnit} --slot ${cleanSlot}`
    );
  }
  if (cleanPlaybook) {
    lines.push(`playbook: ${cleanPlaybook}`);
  }
  if (cleanEvent) {
    lines.push(`event: ${cleanEvent}`);
  }
  lines.push('---');
  return lines;
}

function formatApprovalModeHint(approvalMode) {
  if (!isValidApprovalMode(approvalMode)) return '';
  if (approvalMode === 'strict') {
    return '审批模式 (strict)：合并门禁硬校验未撤销 <!-- gtd:approved --> 留痕，非高危需求仍走人工审批。';
  }
  return `审批模式 (${approvalMode})：定稿纯 UI、文档或测试切片不打 stage:human-gate。`;
}

export function buildDispatchPrompt({
  subscription,
  item,
  signals = {},
  slot = 'default',
  unit = '',
  triggerReason = 'stage_rule',
  eventKey = '',
  summary = '',
  cfg = null,
  githubAccountId = '',
  forRemote = false,
  approvalMode = '',
}) {
  const effectiveUnit = unit || subscription?.unit || 'Agent';
  const role = subscription?.role || 'custom';
  const rawKind = item.kind === 'pr' ? 'pr' : 'issue';
  const kind = item.kind === 'pr' ? 'PR' : 'Issue';
  const branchHint = suggestBranch({ role, number: item.number, slot });
  const stage = signals.stage || 'none';
  const priority = signals.priority || 'unranked';
  const track = signals.track || 'default';
  const playbookPath = String(subscription?.playbookPath || '').trim();
  const humanOverrideBlock = formatHumanOverrideBlock(signals.humanOverrides);
  const cleanSummary = isBoilerplateTriggerSummary(summary, triggerReason) ? '' : String(summary || '').trim();
  const approvalModeHint = formatApprovalModeHint(approvalMode);
  const ghAccountId = forRemote
    ? ''
    : resolvePromptGithubAccountId({
        cfg,
        subscription,
        item,
        unit: effectiveUnit,
        githubAccountId,
      });

  const headerLines = buildTaskFrontmatter({
    effectiveUnit,
    subscription,
    item,
    rawKind,
    stage,
    priority,
    track,
    slot,
    ghAccountId,
    branchHint,
    playbookPath,
    eventKey,
  });

  const vars = {
    repo: item.repo,
    number: String(item.number),
    kind,
    title: item.title || '',
    url: item.html_url || '',
    unit: effectiveUnit,
    role,
    slot,
    stage,
    priority,
    track,
    ghAccount: ghAccountId,
    branch: branchHint || 'N/A',
    playbookPath: playbookPath || 'N/A',
    summary: cleanSummary,
    eventKey,
    humanOverrideBlock,
    approvalModeHint,
  };

  if (subscription?.promptTemplate && subscription.promptTemplate.trim()) {
    const rawNormalized = String(subscription.promptTemplate).replace(/\r\n/g, '\n').trim();
    const interpolate = (tpl, sanitize = false) =>
      tpl.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) => {
        if (!Object.prototype.hasOwnProperty.call(vars, key)) return match;
        const val = String(vars[key]);
        return sanitize ? sanitizeHeaderValue(val, { stripPipes: true }) : val;
      });

    const fmMatch = rawNormalized.startsWith('---\n')
      ? /^(---\n[\s\S]*?\n---(?:\n|$))([\s\S]*)$/.exec(rawNormalized)
      : null;
    if (fmMatch) {
      const renderedHead = interpolate(fmMatch[1], true);
      const renderedTail = interpolate(fmMatch[2], false);
      return `${renderedHead}${renderedTail}`.trim();
    }

    const renderedBody = interpolate(rawNormalized, false).trim();
    return renderedBody ? [...headerLines, renderedBody].join('\n') : headerLines.join('\n');
  }

  const bodyLines = [];
  if (humanOverrideBlock) {
    bodyLines.push(humanOverrideBlock);
  }
  if (cleanSummary) {
    bodyLines.push(cleanSummary);
  }
  if (approvalModeHint) {
    bodyLines.push(approvalModeHint);
  }
  const cleanTitle = sanitizeHeaderValue(item.title || '');
  if (cleanTitle) {
    bodyLines.push(cleanTitle);
  }

  return [...headerLines, ...bodyLines].join('\n');
}
