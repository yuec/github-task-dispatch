import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCoalescedControlChannelPrompt,
  buildControlChannelPrompt,
} from '../src/shared/channels/channel-engine.mjs';
import { CONTROL_CHANNEL_REPLY_CONTRACT } from '../src/shared/channels/control-contract.mjs';
import { slackAdapter } from '../src/shared/channels/adapters/slack-adapter.mjs';
import { buildDispatchPrompt } from '../src/shared/prompt-builder.mjs';
import { CLI_COMMANDS } from '../src/cli/run-cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseSkillFrontmatter(raw) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, 'SKILL.md must start with YAML frontmatter');
  const meta = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    meta[key] = val;
  }
  return meta;
}

function collectRegisteredToolNames() {
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'mcp-server.mjs'), 'utf8');
  const names = new Set();
  for (const match of mcpSrc.matchAll(/server\.registerTool\(\s*'([^']+)'/g)) {
    names.add(match[1]);
  }
  return names;
}

test('buildControlChannelPrompt and buildCoalescedControlChannelPrompt stay slim without session-rule boilerplate', () => {
  const sub = {
    id: 'sub:acme__app:control',
    repo: 'acme/app',
    unit: 'Control',
    role: 'control',
    humanChannel: {
      enabled: true,
      provider: 'slack',
      channelId: 'C_CTRL_1',
      channelName: 'ctrl-app',
    },
  };

  const single = buildControlChannelPrompt({
    subscription: sub,
    provider: slackAdapter,
    msg: {
      channelId: 'C_CTRL_1',
      messageId: '1700000100.000100',
      threadId: '',
      senderName: 'Alice',
      text: 'Hello Control',
    },
  });

  const singleLines = single.split('\n');
  assert.ok(singleLines.length <= 5, `Expected <= 5 lines for plain Slack wakeup, got ${singleLines.length}`);
  assert.equal(single.includes('Instructions:'), false);
  assert.equal(single.includes('Repo: '), false);
  assert.equal(single.includes('\u00b7'), false);
  assert.equal(single.includes(CONTROL_CHANNEL_REPLY_CONTRACT), false);
  assert.match(single, /^\[GitHub Task Dispatch Channel -> Control\] \(Slack \/ #ctrl-app\) \| Alice/);
  assert.match(single, /\nMessage: Hello Control\n/);
  assert.match(
    single,
    /\nref: provider=slack sub=sub:acme__app:control repo=acme\/app channel=C_CTRL_1 thread=1700000100\.000100 msg=1700000100\.000100$/
  );

  const coalesced = buildCoalescedControlChannelPrompt({
    subscription: sub,
    provider: slackAdapter,
    items: [
      {
        channel_id: 'C_CTRL_1',
        message_id: '1700000200.000100',
        thread_id: '1700000200.000050',
        sender_name: 'Bob',
        text_preview: 'First note',
        attachments: [{ id: 'F1', name: 'log.txt', mimeType: 'text/plain', size: 12, isImage: false }],
      },
      {
        channel_id: 'C_CTRL_1',
        message_id: '1700000201.000200',
        thread_id: '1700000200.000050',
        sender_name: 'Carol',
        text_preview: 'Second note',
        attachments: [{ id: 'F1', name: 'log.txt', mimeType: 'text/plain', size: 12, isImage: false }],
      },
    ],
    anchoredTask: {
      repo: 'acme/app',
      number: 42,
      title: 'Fix retry loop',
      stage: 'stage:blocked',
      threadId: '1700000200.000050',
    },
  });

  assert.equal(coalesced.includes('Instructions:'), false);
  assert.equal(coalesced.includes('Repo: '), false);
  assert.equal(coalesced.includes('\u00b7'), false);
  assert.ok(coalesced.includes('2 messages (coalesced)'));
  assert.match(coalesced, /\[1\] Bob \(msg=1700000200\.000100\): First note/);
  assert.match(coalesced, /\[2\] Carol \(msg=1700000201\.000200\): Second note/);
  assert.equal(coalesced.match(/file_id=F1/g)?.length, 1);
  assert.match(coalesced, /Anchored Task: acme\/app #42 \[stage:blocked\] - Fix retry loop/);
  assert.match(coalesced, /task=acme\/app#42$/);
});

test('buildDispatchPrompt omits Instructions for Worker and Control while preserving promptTemplate override', () => {
  const item = {
    repo: 'acme/app',
    number: 19,
    kind: 'issue',
    title: 'Normalize config parser',
    html_url: 'https://github.com/acme/app/issues/19',
  };

  const workerWithLease = buildDispatchPrompt({
    subscription: {
      id: 'sub:worker',
      unit: 'Worker',
      role: 'worker',
      rules: { respectLeases: true },
    },
    item,
    signals: { stage: 'stage:work', priority: 'P1', track: 'track:fast' },
    slot: 'slot-a',
    unit: 'Worker-A',
    eventKey: 'evt-1',
  });
  assert.equal(workerWithLease.includes('Instructions:'), false);
  assert.equal(workerWithLease.includes('\u00b7'), false);
  assert.match(workerWithLease, /^Branch: work\/issue-19-slot-a \(isolated worktree\)$/m);
  assert.match(workerWithLease, /^Lease: node factory\/runner\/lease\.mjs acquire --issue 19 --unit Worker-A --slot slot-a$/m);

  const workerNoLease = buildDispatchPrompt({
    subscription: {
      id: 'sub:worker',
      unit: 'Worker',
      role: 'worker',
      rules: { respectLeases: false },
    },
    item,
    signals: { stage: 'stage:work' },
    eventKey: 'evt-2',
  });
  assert.equal(workerNoLease.includes('Lease:'), false);
  assert.equal(workerNoLease.includes('Instructions:'), false);

  const controlWithChannel = buildDispatchPrompt({
    subscription: {
      id: 'sub:control',
      unit: 'Control',
      role: 'control',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        channelId: 'C_CTRL_9',
        channelName: 'ctrl-app',
        notifyOnEscalation: true,
      },
    },
    item,
    signals: { stage: 'stage:human-gate' },
    eventKey: 'evt-3',
  });
  assert.equal(controlWithChannel.includes('Instructions:'), false);
  assert.match(controlWithChannel, /^Channel: slack \/ #ctrl-app \(escalation enabled\)$/m);

  const controlNoChannel = buildDispatchPrompt({
    subscription: {
      id: 'sub:control',
      unit: 'Control',
      role: 'control',
    },
    item,
    signals: { stage: 'stage:human-gate' },
    eventKey: 'evt-4',
  });
  assert.equal(controlNoChannel.includes('Channel:'), false);

  const customPrompt = buildDispatchPrompt({
    subscription: {
      id: 'sub:custom',
      unit: 'Custom',
      role: 'worker',
      promptTemplate: 'CUSTOM {{repo}} #{{number}} {{unit}}',
    },
    item,
    signals: { stage: 'stage:work' },
    eventKey: 'evt-5',
  });
  assert.match(customPrompt, /^CUSTOM acme\/app #19 Custom/);
  assert.match(customPrompt, /ref: repo=acme\/app number=19 kind=issue sub=sub:custom/);
});

test('plugin splits into 5 valid scenario skills and rules/AGENTS.md covers all 4 protocol headers', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'skills', 'github-task-dispatch')), false);

  const expectedSkills = [
    'dispatch-channel',
    'dispatch-tasks',
    'dispatch-setup',
    'dispatch-roles',
    'dispatch-diagnostics',
  ];
  const actualDirs = fs
    .readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(actualDirs, [...expectedSkills].sort());

  const registeredTools = collectRegisteredToolNames();
  assert.deepEqual(
    [...registeredTools].sort(),
    ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
  );

  const skillContents = [];
  for (const skillName of expectedSkills) {
    const filePath = path.join(ROOT, 'skills', skillName, 'SKILL.md');
    assert.equal(fs.existsSync(filePath), true, `Missing ${filePath}`);
    const content = fs.readFileSync(filePath, 'utf8');
    skillContents.push({ skillName, content });
    assert.equal(content.includes('\u00b7'), false, `Unexpected middle dot in ${skillName}/SKILL.md`);
    const legacyToolPrefix = ['gh', 'dispatch'].join('_') + '_';
    assert.equal(
      content.includes(legacyToolPrefix),
      false,
      `Skill ${skillName} must not reference legacy dispatcher tools`
    );

    const meta = parseSkillFrontmatter(content);
    assert.equal(meta.name, skillName);
    assert.ok(meta.description && meta.description.length > 20, `Missing description in ${skillName}`);

    for (const match of content.matchAll(/`(open_task_dispatch|window_handshake|ui_[a-z0-9_]+)`/g)) {
      const toolName = match[1];
      assert.equal(
        registeredTools.has(toolName),
        true,
        `Skill ${skillName} references unregistered MCP tool ${toolName}`
      );
    }

    for (const uiOnlyTool of ['ui_get_state', 'ui_action', 'ui_channel_action']) {
      assert.equal(
        content.includes(`\`${uiOnlyTool}`),
        false,
        `Skill ${skillName} must not expose UI-only tool ${uiOnlyTool}`
      );
    }
  }

  const setupSkill = skillContents.find((s) => s.skillName === 'dispatch-setup')?.content || '';
  const rolesSkill = skillContents.find((s) => s.skillName === 'dispatch-roles')?.content || '';
  for (const needle of ['`open_task_dispatch`', '`repo connect`', '`factory init`']) {
    assert.equal(setupSkill.includes(needle), true, `dispatch-setup missing ${needle}`);
    assert.equal(rolesSkill.includes(needle), false, `dispatch-roles should not duplicate ${needle}`);
  }
  for (const needle of ['`role upsert`', '`window bind`', '`config update`']) {
    assert.equal(rolesSkill.includes(needle), true, `dispatch-roles missing ${needle}`);
    assert.equal(setupSkill.includes(needle), false, `dispatch-setup should not duplicate ${needle}`);
  }

  for (const toolName of registeredTools) {
    if (toolName.startsWith('ui_')) continue;
    const covered = skillContents.some(({ content }) => content.includes(`\`${toolName}`));
    assert.equal(covered, true, `Model-facing MCP tool ${toolName} is missing from all skills`);
  }

  for (const cmd of CLI_COMMANDS) {
    const covered = skillContents.some(({ content }) => content.includes(`\`${cmd}\``));
    assert.equal(covered, true, `CLI command "${cmd}" is missing from all skills`);
  }

  const pluginMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const mcpMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8'));
  const pluginName = pluginMeta.name;
  const serverKeys = Object.keys(mcpMeta.mcpServers || {});
  assert.ok(serverKeys.length > 0, 'mcp_config.json must define at least one server');
  for (const serverKey of serverKeys) {
    for (const toolName of registeredTools) {
      const full = `mcp_${pluginName}_${serverKey}_${toolName}`;
      assert.ok(
        full.length <= 64,
        `Full MCP tool identifier "${full}" (${full.length} chars) exceeds 64-char host limit`
      );
    }
  }

  const rulesContent = fs.readFileSync(path.join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  assert.equal(rulesContent.includes('\u00b7'), false);
  assert.equal(
    rulesContent.includes(['gh', 'dispatch'].join('_') + '_'),
    false,
    'rules/AGENTS.md must not reference legacy dispatcher tools'
  );
  for (const header of [
    '[GitHub Task Dispatch Bind]',
    '[GitHub Task Dispatch Identify]',
    '[GitHub Task Dispatch -> <Unit>]',
    '[GitHub Task Dispatch Channel -> <Unit>]',
  ]) {
    assert.equal(rulesContent.includes(header), true, `rules/AGENTS.md missing ${header}`);
  }
  assert.equal(rulesContent.includes('$GTD status --repo <owner/repo>'), true);
  assert.equal(rulesContent.includes('$GTD repo list --repo <owner/repo>'), true);
  assert.equal(rulesContent.includes('$GTD channel list --repo <owner/repo>'), true);
  assert.equal(rulesContent.includes('.gemini/config/plugins/github-task-dispatch'), false);
  assert.equal(rulesContent.includes('canonical rules are session-scoped'), true);
  for (const host of ['codex', 'deepseek-harness', 'opencode']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'adapters', host, 'adapter.json'), 'utf8'));
    assert.equal(manifest.includeItems.includes('rules'), true, `${host} must bundle canonical Agent Rules`);
  }
  const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'server', 'mcp-server.mjs'), 'utf8');
  assert.equal(mcpSource.includes('readAgentRules(PLUGIN_ROOT)'), true);
  assert.equal(mcpSource.includes('CONTROL_CHANNEL_REPLY_CONTRACT'), false);
  const contractDoc = fs.readFileSync(path.join(ROOT, 'docs', 'control-channel-contract.md'), 'utf8');
  const channelSkill = skillContents.find((s) => s.skillName === 'dispatch-channel')?.content || '';
  for (const phrase of [
    'Control thread',
    'host-only reply is incomplete',
    'ref.thread',
  ]) {
    assert.equal(rulesContent.includes(phrase), true, `rules/AGENTS.md missing shared contract phrase ${phrase}`);
    assert.equal(channelSkill.includes(phrase), true, `dispatch-channel skill missing shared contract phrase ${phrase}`);
    assert.equal(contractDoc.includes(phrase), true, `contract doc missing shared contract phrase ${phrase}`);
  }

  const diagSkill = skillContents.find((s) => s.skillName === 'dispatch-diagnostics')?.content || '';
  const tasksSkill = skillContents.find((s) => s.skillName === 'dispatch-tasks')?.content || '';
  assert.equal(diagSkill.includes('--repo <owner/repo>'), true);
  assert.equal(channelSkill.includes('--repo <owner/repo>'), true);
  assert.equal(tasksSkill.includes('--repo <owner/repo>'), true);
});
