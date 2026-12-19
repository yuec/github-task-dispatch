import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

async function loadMarkdownUiBundle(harness) {
  return harness.loadBundle({
    exports: [
      `export { MarkdownContent, sanitizeMarkdownUrl, stripHtmlCommentsOutsideCode } from '@/components/MarkdownContent';`,
      `export { TaskSheet } from '@/components/TaskSheet';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
    ],
  });
}

function makeTask(overrides = {}) {
  return {
    repo: 'acme/app',
    number: 37,
    kind: 'issue',
    title: 'Render Markdown Safely',
    body: '',
    state: 'open',
    is_draft: false,
    is_merged: false,
    author_login: 'alice',
    html_url: 'https://github.com/acme/app/issues/37',
    labels: ['stage:work', 'P1'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    track: 'track:fast',
    is_best_of_2: false,
    has_winner: false,
    has_human_override: false,
    active_leases: {},
    updated_at_iso: '2026-12-19T00:00:00Z',
    updated_at_ms: Date.now() - 1000,
    ...overrides,
  };
}

function makeTaskSheetProps(overrides = {}) {
  return {
    task: makeTask(),
    events: [],
    taskLogs: [],
    subscriptions: [],
    triggerSubId: '',
    triggerSlot: '',
    dryRunResult: null,
    busy: false,
    onChangeTriggerSubId: () => {},
    onChangeTriggerSlot: () => {},
    onClose: () => {},
    onRefreshTask: () => {},
    onTriggerDispatch: async () => false,
    onPostComment: async () => true,
    ...overrides,
  };
}

test('MarkdownContent renders headings, inline styles, soft/hard breaks, lists, task checkboxes, blockquotes, Separator, tables, and code copy', async (t) => {
  const copiedTexts = [];
  const harness = createUiTestHarness(t, {
    prefix: 'gtd-md-render-',
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copiedTexts.push(txt);
        },
        readText: async () => '',
      },
    },
  });
  const ui = await loadMarkdownUiBundle(harness);

  const openedUrls = [];
  const md = [
    '# H1 Title',
    '## H2 Title',
    '### H3 Title',
    '#### H4 Title',
    '##### H5 Title',
    '###### H6 Title',
    '',
    'Paragraph with **bold**, __also bold__, *italic*, _also italic_, ~~strike~~, and `inline_code`.',
    'Soft break line1',
    'line2  ',
    'hard break\\',
    'backslash break and FRESH_TASK_20_COMMENT identifier.',
    '',
    'Link [GitHub Issue](https://github.com/acme/app/issues/37), [Mail](mailto:dev@example.com), bare https://example.com/path_(1).',
    '',
    '- Unordered A',
    '  - Nested B',
    '1. Ordered One',
    '2. Ordered Two',
    '',
    '- [x] Done task item',
    '- [ ] Open task item',
    '',
    '> Quote line with **emphasis**',
    '>',
    '> Second quote paragraph',
    '',
    '---',
    '',
    '```ts',
    'const x = "hello";',
    'console.log(x);',
    '```',
    '',
    '| Name | Status | Code |',
    '| :--- | :---: | ---: |',
    '| Alpha | OK | `a|b` |',
    '| Beta \\| 2 | Wait | 42 |',
  ].join('\n');

  const mounted = await harness.mount(ui.MarkdownContent, {
    content: md,
    onOpenExternalUrl: async (url) => {
      openedUrls.push(url);
      return true;
    },
  });

  // Headings 1..6
  for (let level = 1; level <= 6; level++) {
    const h = mounted.findAll((el) => el.tag === `h${level}`);
    assert.equal(h.length, 1, `Expected 1 <h${level}> element`);
    assert.ok(mounted.textOf(h[0]).includes(`H${level} Title`));
  }

  // Inline styles
  const strongs = mounted.findAll((el) => el.tag === 'strong').map((el) => mounted.textOf(el));
  assert.ok(strongs.includes('bold'));
  assert.ok(strongs.includes('also bold'));

  const ems = mounted.findAll((el) => el.tag === 'em').map((el) => mounted.textOf(el));
  assert.ok(ems.includes('italic'));
  assert.ok(ems.includes('also italic'));
  assert.ok(mounted.textOf().includes('FRESH_TASK_20_COMMENT'), 'Snake-case identifier must not be italicized');

  const dels = mounted.findAll((el) => el.tag === 'del').map((el) => mounted.textOf(el));
  assert.ok(dels.includes('strike'));

  const brs = mounted.findAll((el) => el.tag === 'br');
  assert.ok(brs.length >= 3, 'Expected <br> for soft and hard line breaks');

  // Lists & nested list
  assert.ok(mounted.findAll((el) => el.tag === 'ul').length >= 2);
  assert.equal(mounted.findAll((el) => el.tag === 'ol').length, 1);

  // Task checkboxes (shadcn/ui Checkbox -> role="checkbox", disabled=true)
  const checkboxes = mounted.findAll((el) => el.tag === 'button' && el.props?.role === 'checkbox');
  assert.equal(checkboxes.length, 2);
  assert.equal(checkboxes[0].props['aria-checked'], true);
  assert.equal(checkboxes[0].props.disabled, true);
  assert.equal(checkboxes[1].props['aria-checked'], false);
  assert.equal(checkboxes[1].props.disabled, true);

  // Blockquote styling
  const blockquotes = mounted.findAll((el) => el.tag === 'blockquote');
  assert.equal(blockquotes.length, 1);
  assert.ok(String(blockquotes[0].props?.className || '').includes('border-l-2'));
  assert.ok(String(blockquotes[0].props?.className || '').includes('bg-muted/40'));

  // Separator (shadcn/ui Separator uses @radix-ui/react-separator Root -> stubbed as data-stub-root with bg-border h-px w-full)
  const separators = mounted.findAll(
    (el) =>
      (el.tag === 'hr' || el.props?.['data-stub-root'] === '1') &&
      String(el.props?.className || '').includes('bg-border') &&
      String(el.props?.className || '').includes('h-px')
  );
  assert.equal(separators.length, 1);

  // Fenced code block: Badge + overflow-x-auto <pre> + copy Button
  const pres = mounted.findAll((el) => el.tag === 'pre');
  assert.equal(pres.length, 1);
  assert.ok(String(pres[0].props?.className || '').includes('overflow-x-auto'));
  assert.ok(mounted.textOf(pres[0]).includes('const x = "hello";'));
  const langBadges = mounted.findAll((el) => el.tag === 'span' && mounted.textOf(el) === 'ts');
  assert.equal(langBadges.length, 1);

  const copyBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '复制代码'
  )[0];
  assert.ok(copyBtn, 'Copy code button must be rendered');
  mounted.clickElement(copyBtn);
  await new Promise((r) => setTimeout(r, 10));
  mounted.settle();
  assert.deepEqual(copiedTexts, ['const x = "hello";\nconsole.log(x);']);
  assert.ok(mounted.textOf().includes('已复制'), 'Copy button should show 已复制 feedback');

  // Table with overflow-x-auto container, escaped pipe, and inline code pipe
  const tables = mounted.findAll((el) => el.tag === 'table');
  assert.equal(tables.length, 1);
  assert.ok(String(tables[0].parent?.props?.className || '').includes('overflow-x-auto'));
  const tds = mounted.findAll((el) => el.tag === 'td').map((el) => mounted.textOf(el));
  assert.ok(tds.includes('a|b'));
  assert.ok(tds.includes('Beta | 2'));

  // External links + e.preventDefault()
  const links = mounted.findAll((el) => el.tag === 'a');
  assert.equal(links.length, 3);
  assert.equal(links[0].props.href, 'https://github.com/acme/app/issues/37');
  assert.equal(links[1].props.href, 'mailto:dev@example.com');
  assert.equal(links[2].props.href, 'https://example.com/path_(1)');

  let defaultPrevented = false;
  links[0].props.onClick({
    preventDefault() {
      defaultPrevented = true;
    },
  });
  assert.equal(defaultPrevented, true, 'Clicking external link must call e.preventDefault()');
  assert.deepEqual(openedUrls, ['https://github.com/acme/app/issues/37']);
});

test('MarkdownContent blocks XSS payloads, unsafe URL schemes, and raw HTML comments outside code', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-md-sec-' });
  const ui = await loadMarkdownUiBundle(harness);

  // Unit checks for sanitizeMarkdownUrl
  assert.equal(ui.sanitizeMarkdownUrl('https://github.com/yuec'), 'https://github.com/yuec');
  assert.equal(ui.sanitizeMarkdownUrl('http://localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(ui.sanitizeMarkdownUrl('mailto:sec@example.com'), 'mailto:sec@example.com');
  assert.equal(ui.sanitizeMarkdownUrl('javascript:alert(1)'), null);
  assert.equal(ui.sanitizeMarkdownUrl('JAVASCRIPT:alert(1)'), null);
  assert.equal(ui.sanitizeMarkdownUrl('java\tscript:alert(1)'), null);
  assert.equal(ui.sanitizeMarkdownUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(ui.sanitizeMarkdownUrl('vbscript:msgbox(1)'), null);
  assert.equal(ui.sanitizeMarkdownUrl('//evil.example/payload'), null);
  assert.equal(ui.sanitizeMarkdownUrl('/relative/path'), null);

  const hostileMd = [
    '<!-- factory:lease {"issue":37,"unit":"Worker-A","nonce":"secret"} -->',
    '<!-- wake:control',
    '  multi-line internal marker',
    '-->',
    'Visible text after comments.',
    '',
    'Bad links: [JS](javascript:alert(1)) | [Data](data:text/html,evil) | [VB](vbscript:msgbox(1))',
    'Bad image: ![xss](javascript:alert(2))',
    'Raw HTML: <script>alert("xss")</script> and <img src=x onerror=alert(1)> and <iframe src="javascript:alert(3)"></iframe>',
    '',
    'Keep comment literal in inline code: `<!-- inline-code-comment -->`',
    '',
    '```html',
    '<!-- fenced-code-comment -->',
    '```',
  ].join('\n');

  const mounted = await harness.mount(ui.MarkdownContent, { content: hostileMd });
  const text = mounted.textOf();

  // Comments stripped outside code, kept inside code
  assert.equal(text.includes('factory:lease'), false, 'HTML lease comment must not leak');
  assert.equal(text.includes('wake:control'), false, 'Multi-line wake comment must not leak');
  assert.ok(text.includes('Visible text after comments.'));
  assert.ok(text.includes('<!-- inline-code-comment -->'));
  assert.ok(text.includes('<!-- fenced-code-comment -->'));

  // Zero dangerous DOM tags or unsafe <a> links
  assert.equal(mounted.findAll((el) => el.tag === 'script').length, 0);
  assert.equal(mounted.findAll((el) => el.tag === 'img').length, 0);
  assert.equal(mounted.findAll((el) => el.tag === 'iframe').length, 0);
  assert.equal(mounted.findAll((el) => el.tag === 'a').length, 0, 'Unsafe schemes must not create <a> tags');

  // Escaped raw HTML remains safely visible as text
  assert.ok(text.includes('<script>alert("xss")</script>'));
  assert.ok(text.includes('<img src=x onerror=alert(1)>'));
});

test('MarkdownContent copy button shows error state if clipboard write rejects', async (t) => {
  const harness = createUiTestHarness(t, {
    prefix: 'gtd-md-copy-err-',
    navigator: {
      clipboard: {
        writeText: async () => {
          throw new Error('denied');
        },
        readText: async () => '',
      },
    },
    document: {
      execCommand: () => false,
    },
  });
  const ui = await loadMarkdownUiBundle(harness);

  const mounted = await harness.mount(ui.MarkdownContent, {
    content: '```bash\necho hi\n```',
  });

  const copyBtn = mounted.findAll(
    (el) => el.tag === 'button' && el.props?.['aria-label'] === '复制代码'
  )[0];
  mounted.clickElement(copyBtn);
  await new Promise((r) => setTimeout(r, 10));
  mounted.settle();

  assert.equal(mounted.textOf().includes('已复制'), false);
  assert.ok(mounted.textOf().includes('复制失败'));
});

test('TaskSheet renders Markdown in Details and Timeline, preserves empty fallback, comment-only hint, and <pre> dispatch logs', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-ts-md-' });
  const ui = await loadMarkdownUiBundle(harness);
  const openedUrls = [];

  const events = [
    {
      event_uid: 'ev-1',
      event_type: 'comment',
      author_login: 'bob',
      is_bot: false,
      review_state: '',
      body: '<!-- wake:worker -->\n## 评审意见\n请检查 [PR 链接](https://github.com/acme/app/pull/88) 与 `status`。',
      created_at_iso: '2026-12-19T01:00:00Z',
      created_at_ms: 1,
    },
    {
      event_uid: 'ev-2',
      event_type: 'comment',
      author_login: 'bot',
      is_bot: true,
      review_state: '',
      body: '<!-- factory:lease {"issue":37,"slot":"default","unit":"Worker-A","status":"active"} -->',
      created_at_iso: '2026-12-19T02:00:00Z',
      created_at_ms: 2,
    },
  ];

  const taskLogs = [
    {
      id: 101,
      event_key: 'ev-log-1',
      subscription_id: 'sub:worker',
      repo: 'acme/app',
      number: 37,
      unit: 'Worker-A',
      slot: 'default',
      route_mode: 'pool',
      target_conversation_id: 'conv-1',
      model_requested: 'inherit',
      model_used: 'pro',
      rule_reason: 'stage_enter',
      status: 'sent',
      detail: '{"raw":"json_detail_payload"}',
      prompt_preview: '# Raw Prompt\nDo not parse as rich markdown',
      retry_count: 0,
      next_retry_at: 0,
      created_at: Date.now() - 5000,
      updated_at: Date.now() - 5000,
    },
  ];

  const props = makeTaskSheetProps({
    task: makeTask({
      body: '<!-- factory:lease {"issue":37} -->\n# 任务目标\n- [x] 已完成步骤\n- [ ] 待完成步骤\n\n查看 [规范](https://example.com/spec)',
    }),
    events,
    taskLogs,
    onOpenExternalUrl: async (url) => {
      openedUrls.push(url);
      return true;
    },
  });

  const mounted = await harness.mount(
    (p) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.TaskSheet, p)),
    props
  );

  // Details tab renders Markdown
  assert.equal(mounted.findAll((el) => el.tag === 'h1' && mounted.textOf(el) === '任务目标').length, 1);
  assert.equal(mounted.findAll((el) => el.tag === 'button' && el.props?.role === 'checkbox').length, 2);
  assert.equal(mounted.textOf().includes('factory:lease'), false);

  const specLink = mounted.findAll(
    (el) => el.tag === 'a' && el.props?.href === 'https://example.com/spec'
  )[0];
  assert.ok(specLink);
  let prevented = false;
  specLink.props.onClick({
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.deepEqual(openedUrls, ['https://example.com/spec']);

  // Empty body fallback
  mounted.update({
    ...props,
    task: makeTask({ body: '' }),
  });
  assert.ok(mounted.textOf().includes('(无正文描述)'));

  // Switch to Timeline tab
  const timelineTab = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('动态')
  )[0];
  assert.ok(timelineTab);
  mounted.clickElement(timelineTab);

  assert.equal(mounted.findAll((el) => el.tag === 'h2' && mounted.textOf(el) === '评审意见').length, 1);
  assert.ok(mounted.textOf().includes('系统状态标记'), 'Comment with only HTML comment should render lightweight marker');
  assert.equal(mounted.textOf().includes('wake:worker'), false);
  assert.equal(mounted.textOf().includes('factory:lease'), false);

  const prLink = mounted.findAll(
    (el) => el.tag === 'a' && el.props?.href === 'https://github.com/acme/app/pull/88'
  )[0];
  assert.ok(prLink);
  mounted.clickElement(prLink, { preventDefault() {} });
  assert.deepEqual(openedUrls, ['https://example.com/spec', 'https://github.com/acme/app/pull/88']);

  // Expand dispatch log -> still rendered inside <pre className="... font-mono ...">
  const logTrigger = mounted.findAll(
    (el) => el.tag === 'button' && mounted.textOf(el).includes('Worker-A')
  )[0];
  assert.ok(logTrigger);
  mounted.clickElement(logTrigger);

  const logPres = mounted.findAll(
    (el) =>
      el.tag === 'pre' &&
      String(el.props?.className || '').includes('font-mono') &&
      (mounted.textOf(el).includes('json_detail_payload') ||
        mounted.textOf(el).includes('Raw Prompt'))
  );
  assert.equal(logPres.length, 2, 'Dispatch log detail and prompt_preview must stay raw <pre>');
});

test('Static hygiene & dependencies: zero dangerouslySetInnerHTML, zero U+00B7, zero navigator.clipboard, 3 prod deps', () => {
  const files = [
    'src/ui/components/MarkdownContent.tsx',
    'src/ui/components/TaskSheet.tsx',
    'test/markdown-content.test.mjs',
  ];

  for (const rel of files) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
    if (rel.startsWith('src/ui/components/')) {
      assert.equal(
        content.includes('dangerouslySetInnerHTML'),
        false,
        `${rel} must not use dangerouslySetInnerHTML`
      );
      assert.equal(
        content.includes('navigator.clipboard'),
        false,
        `${rel} must reuse copyTextToClipboard instead of navigator.clipboard`
      );
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);
});
