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

export function buildDispatchPrompt({
  subscription,
  item,
  signals = {},
  slot = 'default',
  unit = '',
  triggerReason = 'stage_rule',
  eventKey = '',
  summary = '',
}) {
  const effectiveUnit = unit || subscription?.unit || 'Agent';
  const role = subscription?.role || 'custom';
  const kind = item.kind === 'pr' ? 'PR' : 'Issue';
  const branchHint = suggestBranch({ role, number: item.number, slot });
  const stage = signals.stage || 'none';
  const priority = signals.priority || 'unranked';
  const track = signals.track || 'default';
  const playbookPath = String(subscription?.playbookPath || '').trim();
  const humanOverrideBlock = formatHumanOverrideBlock(signals.humanOverrides);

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
    branch: branchHint || 'N/A',
    playbookPath: playbookPath || 'N/A',
    summary: summary || '',
    eventKey,
    humanOverrideBlock,
  };

  if (subscription?.promptTemplate && subscription.promptTemplate.trim()) {
    let rendered = subscription.promptTemplate;
    for (const [k, v] of Object.entries(vars)) {
      rendered = rendered.replaceAll(`{{${k}}}`, String(v));
    }
    if (!rendered.includes('ref: ')) {
      rendered += `\n\nref: repo=${item.repo} number=${item.number} kind=${item.kind} sub=${subscription.id} unit=${effectiveUnit} slot=${slot} stage=${stage} event=${eventKey}`;
    }
    return rendered.trim();
  }

  const lines = [
    `[GitHub Task Dispatch -> ${effectiveUnit}] ${item.repo} #${item.number} (${kind})`,
    `Title: ${item.title}`,
    `URL: ${item.html_url}`,
    `Context: Stage=${stage} | Priority=${priority} | Track=${track} | Slot=${slot} | Trigger=${triggerReason}`,
  ];

  if (branchHint) {
    lines.push(`Branch: ${branchHint} (isolated worktree)`);
  }

  if (playbookPath) {
    lines.push(`Playbook: ${playbookPath}`);
  }

  if (role === 'worker' && subscription?.rules?.respectLeases !== false) {
    lines.push(
      `Lease: node factory/runner/lease.mjs acquire --issue ${item.number} --unit ${effectiveUnit} --slot ${slot}`
    );
  }

  if (role === 'control') {
    const ch = subscription?.humanChannel;
    if (ch?.enabled && ch.notifyOnEscalation !== false && ch.channelId) {
      const label = ch.channelName ? `#${ch.channelName}` : ch.channelId;
      lines.push(`Channel: ${ch.provider} / ${label} (escalation enabled)`);
    }
  }

  if (humanOverrideBlock) {
    lines.push('');
    lines.push(humanOverrideBlock);
  }

  if (summary) {
    lines.push('');
    lines.push(`Trigger Summary: ${summary}`);
  }

  lines.push('');
  lines.push(
    `ref: repo=${item.repo} number=${item.number} kind=${item.kind} sub=${subscription.id} unit=${effectiveUnit} slot=${slot} stage=${stage} event=${eventKey}`
  );

  return lines.join('\n');
}
