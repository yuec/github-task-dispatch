import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { parseControlChannelRef as parseSharedControlChannelRef } from '../src/shared/channels/control-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DSH_CLIENT_PATH = path.join(PROJECT_ROOT, 'dsh', 'client.js');

/**
 * Load and execute the real `dsh/client.js` module inside a `vm` sandbox via
 * `window.__ModuleLoader__.load`, capturing the actual `parseControlChannelRef`
 * closure function without copying or re-implementing its logic.
 */
function loadDshClientParseControlChannelRef() {
  const source = fs.readFileSync(DSH_CLIENT_PATH, 'utf8');
  const sourceFile = ts.createSourceFile(DSH_CLIENT_PATH, source, ts.ScriptTarget.Latest, true);

  let factoryNode = null;
  function visit(node) {
    if (factoryNode) return;
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sourceFile);
      if (exprText === 'window.__ModuleLoader__.load' && node.arguments.length === 1) {
        const arg = node.arguments[0];
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (ts.isMethodDeclaration(prop) && prop.name.getText(sourceFile) === 'factory') {
              factoryNode = prop;
              return;
            }
            if (
              ts.isPropertyAssignment(prop)
              && prop.name.getText(sourceFile) === 'factory'
              && (ts.isFunctionExpression(prop.initializer) || ts.isArrowFunction(prop.initializer))
            ) {
              factoryNode = prop.initializer;
              return;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);

  assert.ok(factoryNode?.body && ts.isBlock(factoryNode.body), 'dsh/client.js must define factory(require) { ... }');
  const returnStmt = factoryNode.body.statements.find((stmt) => ts.isReturnStatement(stmt));
  assert.ok(returnStmt, 'dsh/client.js factory(require) must end with a return statement');

  // Verify unmodified dsh/client.js loads cleanly first.
  let rawModuleDefinition = null;
  const rawContext = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition) {
          rawModuleDefinition = definition;
        },
      },
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  vm.runInContext(source, rawContext, { filename: 'dsh/client.js' });
  assert.equal(rawModuleDefinition?.id, 'github-task-dispatch');
  assert.equal(typeof rawModuleDefinition?.factory, 'function');

  // Capture the real `parseControlChannelRef` closure function right before factory returns.
  const insertAt = returnStmt.getStart(sourceFile);
  const instrumentedSource = `${source.slice(0, insertAt)}globalThis.__captureControlRefParser(parseControlChannelRef);\n    ${source.slice(insertAt)}`;

  let instrumentedDefinition = null;
  let capturedFn = null;
  const instrumentedContext = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition) {
          instrumentedDefinition = definition;
        },
      },
      addEventListener() {},
      removeEventListener() {},
    },
    __captureControlRefParser(fn) {
      capturedFn = fn;
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  vm.runInContext(instrumentedSource, instrumentedContext, { filename: 'dsh/client.js' });
  assert.equal(typeof instrumentedDefinition?.factory, 'function');

  const ReactStub = {
    createElement: () => null,
    useRef: (initialValue) => ({ current: initialValue }),
    useState: (initialValue) => [initialValue, () => {}],
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    useEffect: () => {},
  };
  instrumentedDefinition.factory((name) => {
    assert.equal(name, 'react');
    return ReactStub;
  });

  assert.equal(typeof capturedFn, 'function', 'dsh/client.js must define parseControlChannelRef');
  return (prompt) => {
    const result = capturedFn(prompt);
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      return result;
    }
    // Normalize cross-realm vm plain object prototype into the test realm without altering keys or values.
    return { ...result };
  };
}

const parseDshControlChannelRef = loadDshClientParseControlChannelRef();

const STANDARD_ENVELOPE = [
  '[GitHub Task Dispatch Channel -> Control] (Slack / #ctrl-acme-app) | Alice',
  'Message: please inspect PR checks',
  '',
  'ref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1700000001.000100 msg=1700000001.000200',
].join('\n');

const VALID_AND_EDGE_CASES = [
  {
    name: 'standard Control message envelope without task (defaults task to empty string)',
    input: STANDARD_ENVELOPE,
    expected: {
      provider: 'slack',
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      channelId: 'C_CTRL',
      threadId: '1700000001.000100',
      messageId: '1700000001.000200',
      task: '',
    },
  },
  {
    name: 'envelope including task=owner/repo#N and alternate unit/provider',
    input: [
      '[GitHub Task Dispatch Channel -> Worker-A] (Slack / #ctrl-acme-app) | Bob',
      'Message: check build failure',
      '',
      'ref: provider=slack sub=sub:acme__app:worker-pool repo=acme/app channel=C_OPS thread=1700000002.000100 msg=1700000002.000200 task=acme/app#42',
    ].join('\n'),
    expected: {
      provider: 'slack',
      subscriptionId: 'sub:acme__app:worker-pool',
      repo: 'acme/app',
      channelId: 'C_OPS',
      threadId: '1700000002.000100',
      messageId: '1700000002.000200',
      task: 'acme/app#42',
    },
  },
  {
    name: 'envelope with empty task= value normalizes task to empty string',
    input: [
      '[GitHub Task Dispatch Channel -> Control]',
      'ref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1700000003.000100 msg=1700000003.000200 task=',
    ].join('\n'),
    expected: {
      provider: 'slack',
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      channelId: 'C_CTRL',
      threadId: '1700000003.000100',
      messageId: '1700000003.000200',
      task: '',
    },
  },
  {
    name: 'extra whitespace, tabs, CRLF line endings, and extra/malformed tokens on ref line',
    input: [
      '',
      '  leading commentary before header',
      '[GitHub Task Dispatch Channel -> Control] (Slack / #ctrl-acme-app) | Alice',
      'Body line with fake   ref: provider=wrong sub=wrong',
      '    indented ref: provider=wrong sub=wrong',
      'ref:   provider=slack\t  sub=sub:acme__app:control   bare_token =bad  repo=acme/app   channel=C_CTRL   thread=1700000004.000100   msg=1700000004.000200   task=acme/app#99   extra=ignored   ',
      'Trailing body line',
      'ref: provider=later sub=later repo=other/repo channel=C_OTHER thread=9.1 msg=9.2',
    ].join('\r\n'),
    expected: {
      provider: 'slack',
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      channelId: 'C_CTRL',
      threadId: '1700000004.000100',
      messageId: '1700000004.000200',
      task: 'acme/app#99',
    },
  },
  {
    name: 'value containing embedded equals sign preserves full value after first equals',
    input: [
      '[GitHub Task Dispatch Channel -> Control]',
      'ref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1700.1 msg=msg=with=equals task=acme/app#7',
    ].join('\n'),
    expected: {
      provider: 'slack',
      subscriptionId: 'sub:acme__app:control',
      repo: 'acme/app',
      channelId: 'C_CTRL',
      threadId: '1700.1',
      messageId: 'msg=with=equals',
      task: 'acme/app#7',
    },
  },
];

const REJECTION_CASES = [
  {
    name: 'missing required field: provider',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'missing required field: sub',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'missing required field: repo',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub=sub:acme__app:control channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'missing required field: channel',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub=sub:acme__app:control repo=acme/app thread=1.1 msg=1.2',
  },
  {
    name: 'missing required field: thread',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL msg=1.2',
  },
  {
    name: 'missing required field: msg',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1',
  },
  {
    name: 'empty value for required field (sub=)',
    input: '[GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub= repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'missing ref line completely',
    input: '[GitHub Task Dispatch Channel -> Control] (Slack / #ctrl-acme-app)\nMessage: hello',
  },
  {
    name: 'blank ref line',
    input: '[GitHub Task Dispatch Channel -> Control]\nref:    ',
  },
  {
    name: 'indented ref line only (not at start of line)',
    input: '[GitHub Task Dispatch Channel -> Control]\n  ref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: GitHub task dispatch prompt',
    input: '[GitHub Task Dispatch -> Worker-A] acme/app #52 (Issue)\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: window handshake prompt',
    input: '[GitHub Task Dispatch Bind]\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: plain user prompt with ref line',
    input: 'Please review this text\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: header indented with leading space',
    input: ' [GitHub Task Dispatch Channel -> Control]\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: empty unit inside brackets',
    input: '[GitHub Task Dispatch Channel -> ]\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'non-Control header: unclosed bracket',
    input: '[GitHub Task Dispatch Channel -> Control\nref: provider=slack sub=sub:acme__app:control repo=acme/app channel=C_CTRL thread=1.1 msg=1.2',
  },
  {
    name: 'empty string',
    input: '',
  },
  {
    name: 'whitespace-only string',
    input: '   \n\t  \r\n ',
  },
  {
    name: 'non-string: null',
    input: null,
  },
  {
    name: 'non-string: undefined',
    input: undefined,
  },
  {
    name: 'non-string: number zero',
    input: 0,
  },
  {
    name: 'non-string: positive number',
    input: 42,
  },
  {
    name: 'non-string: boolean false',
    input: false,
  },
  {
    name: 'non-string: plain object',
    input: { prompt: STANDARD_ENVELOPE },
  },
  {
    name: 'non-string: empty array',
    input: [],
  },
  {
    name: 'non-string: non-envelope array',
    input: ['plain text'],
  },
  {
    name: 'non-string: symbol',
    input: Symbol('control'),
  },
];

test('dsh/client.js and control-contract.mjs parseControlChannelRef agree on all valid and edge envelopes', () => {
  for (const fixture of VALID_AND_EDGE_CASES) {
    const sharedResult = parseSharedControlChannelRef(fixture.input);
    const dshResult = parseDshControlChannelRef(fixture.input);
    assert.deepStrictEqual(sharedResult, fixture.expected, `shared parser mismatch for: ${fixture.name}`);
    assert.deepStrictEqual(dshResult, sharedResult, `dsh/client.js parser drifted for: ${fixture.name}`);
  }
});

test('dsh/client.js and control-contract.mjs parseControlChannelRef agree on all rejection cases', () => {
  for (const fixture of REJECTION_CASES) {
    const sharedResult = parseSharedControlChannelRef(fixture.input);
    const dshResult = parseDshControlChannelRef(fixture.input);
    assert.strictEqual(sharedResult, null, `shared parser should reject: ${fixture.name}`);
    assert.deepStrictEqual(dshResult, sharedResult, `dsh/client.js parser drifted on rejection case: ${fixture.name}`);
  }
});
