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
    lines.push(`Suggested Branch: ${branchHint} (use isolated git worktree)`);
  }

  if (humanOverrideBlock) {
    lines.push('');
    lines.push(humanOverrideBlock);
  }

  lines.push('');
  lines.push('Instructions:');
  lines.push(
    `1. Read full task details and latest comments first: call gh_dispatch_read_task(repo="${item.repo}", number=${item.number}, refresh=true).`
  );

  let step = 2;
  if (playbookPath) {
    lines.push(
      `${step}. Follow your role playbook at \`${playbookPath}\` and check \`factory/advisories.md\` if present.`
    );
    step++;
  } else {
    lines.push(`${step}. Check repository AGENTS.md and \`factory/advisories.md\` if present.`);
    step++;
  }

  if (role === 'worker') {
    if (subscription?.rules?.respectLeases !== false) {
      lines.push(
        `${step}. Claim CAS lease before editing code: \`node factory/runner/lease.mjs acquire --issue ${item.number} --unit ${effectiveUnit} --slot ${slot}\`.`
      );
      step++;
    }
    lines.push(
      `${step}. Do work inside an isolated git worktree for branch \`${branchHint}\`, run relevant tests, and open/update the PR when verified${playbookPath ? ' (respect Sensor tests and release checklist)' : ''}.`
    );
  } else if (role === 'sensor') {
    lines.push(
      `${step}. Write regression/acceptance tests strictly in branch \`${branchHint}\`, verify baseline red light, commit & advance stage.`
    );
  } else if (role === 'judge') {
    if (playbookPath) {
      lines.push(
        `${step}. Independently verify CI, code diff, acceptance cases, and UI evidence; post structured Judge review verdict.`
      );
    } else {
      lines.push(
        `${step}. Review the PR diff, edge cases, and test coverage, and prepare structured review feedback before commenting or approving.`
      );
    }
  } else if (role === 'planner') {
    lines.push(
      `${step}. Decompose into bounded slices with P0-P3 + track labels + concrete positive/negative acceptance cases, then advance stage.`
    );
  } else if (role === 'control') {
    const ch = subscription?.humanChannel;
    if (ch?.enabled && ch.notifyOnEscalation !== false && ch.channelId) {
      const label = ch.channelName ? `#${ch.channelName}` : ch.channelId;
      lines.push(
        `${step}. Triage blockers / human gates / merge queue; if human input is needed, send a concise decision card via gh_dispatch_channel_send(subscriptionId="${subscription.id}", repo="${item.repo}", issueNumber=${item.number}, text="...") (${ch.provider} / ${label}).`
      );
    } else {
      lines.push(
        `${step}. Triage blockers / human gates / merge queue; resolve or escalate a concise decision summary to the user.`
      );
    }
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
