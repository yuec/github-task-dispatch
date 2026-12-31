import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexAdapter } from '../src/shared/hosts/adapters/codex-adapter.mjs';

const NAME = 'github-task-dispatch';
const SERVER = 'src/server/mcp-server.mjs';
const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0';
const SKILLS = ['dispatch-setup', 'dispatch-roles', 'dispatch-tasks', 'dispatch-channel', 'dispatch-diagnostics'];
const EMPTY_CATALOG = { name: 'gtd-local', interface: { displayName: 'GitHub Task Dispatch' }, plugins: [] };

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

function buildCodexBundle(dir, { targetRoot, dataDir, native }) {
  const file = path.join(dir, 'plugin.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  const description = 'Dispatch GitHub issues and pull requests to Codex sessions, manage Worker pools and coordinate through Slack.';
  writeJson(file, {
    $schema: SCHEMA + '/plugin.schema.json',
    name: NAME,
    version: meta.version,
    description,
    author: { name: meta.author },
    homepage: meta.homepage,
    repository: meta.repository,
    license: 'MIT',
    extensions: {
      'com.openai': {
        onboardingSkill: './skills/dispatch-setup/SKILL.md',
        interface: {
          displayName: meta.displayName,
          developerName: meta.author,
          shortDescription: 'Manage GitHub tasks, AI roles and Slack threads',
          longDescription: description,
          category: 'Productivity',
          capabilities: ['Read', 'Write'],
          defaultPrompt: meta.suggestedPrompts,
          composerIcon: './assets/logo.svg',
          logo: './assets/logo.svg',
        },
      },
    },
  });
  writeJson(path.join(dir, 'mcp.json'), {
    $schema: SCHEMA + '/mcp.schema.json',
    mcpServers: {
      [NAME]: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_ROOT}/' + SERVER],
        env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: dataDir },
      },
    },
  });

  // Skill shell commands do not inherit a plugin server's environment. Expand each
  // example to a runnable command, including on zsh where $GTD is not word-split.
  const env = native ? {} : { GITHUB_TASK_DISPATCH_INSTALL_DIR: targetRoot };
  let cli = codexAdapter.getCliCommand({ env });
  if (dataDir !== codexAdapter.resolveDataDir()) {
    cli = "GITHUB_TASK_DISPATCH_DATA_DIR='" + dataDir.replaceAll("'", "'\\''") + "' " + cli;
  }
  for (const name of SKILLS) {
    const skill = path.join(dir, 'skills', name, 'SKILL.md');
    const text = fs.readFileSync(skill, 'utf8')
      .replace(/(?:GTD=")?node ~\/\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs"?/g, () => cli)
      .replace(' (`GTD`)', '')
      .replaceAll('$GTD ', () => cli + ' ')
      .replace('unreachable `agentapi`', 'missing local Codex CLI (`GITHUB_TASK_DISPATCH_CODEX_BIN`) or an unsupported thread queue')
      .replace("hooks auto-fill the current conversation ID and workspace directory", "pass the current workspacePath and CODEX_THREAD_ID as conversationId when available");
    if (!text.includes(cli) || text.includes('.gemini/') || text.includes('$GTD ')) {
      throw new Error(`Invalid Codex CLI reference in ${name}`);
    }
    fs.writeFileSync(skill, text);
  }
}

function codex(args, { homeDir = os.homedir() } = {}) {
  const { bin } = codexAdapter.getRuntimeStatus();
  // Do not let a project-level config shadow the user's registration, or print
  // server configuration (which may contain other services' secrets) on failure.
  const output = execFileSync(bin, args, {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return args.includes('--json') ? JSON.parse(output) : output;
}

function saveCatalog(file, previous, next) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (current !== previous) throw new Error('Personal plugin marketplace changed during install. Retry installation.');
  if (next === null) return fs.unlinkSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function openCatalog(targetRoot, homeDir = os.homedir()) {
  const file = path.join(homeDir, '.agents/plugins/marketplace.json');
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const catalog = raw === null ? structuredClone(EMPTY_CATALOG) : JSON.parse(raw);
  if (!catalog?.name || !Array.isArray(catalog.plugins)) throw new Error(`Invalid marketplace: ${file}`);
  const matches = catalog.plugins.filter(p => p.name === NAME);
  const entry = matches[0];
  const source = typeof entry?.source === 'string' ? entry.source :
    entry?.source?.source === 'local' ? entry.source.path : null;
  if (matches.length > 1 || (entry && (!source || path.resolve(homeDir, source) !== targetRoot))) {
    throw new Error(`Conflicting ${NAME} entry in ${file}. Existing plugin left untouched.`);
  }
  const id = NAME + '@' + catalog.name;
  return { file, raw, catalog, entry, id };
}

function getServer(targetRoot, homeDir = os.homedir()) {
  const servers = codex(['mcp', 'list', '--json'], { homeDir });
  const script = path.join(targetRoot, SERVER);
  const matches = servers.filter(s => s.name === NAME || s.transport?.args?.includes(script));
  if (matches.length > 1 || (matches[0] && matches[0].name !== NAME)) {
    throw new Error('Another MCP registration points to GitHub Task Dispatch. No registrations were removed.');
  }
  const server = matches[0];
  // `mcp list` omits per-tool allowlists and denylists. Inspect those before
  // deciding whether a standalone entry can be safely migrated.
  if (server && !server.transport?.env?.PLUGIN_ROOT) return codex(['mcp', 'get', NAME, '--json'], { homeDir });
  return server;
}

function isLegacyServer(server, targetRoot, dataDir) {
  const t = server?.transport;
  if (!server || t?.env?.PLUGIN_ROOT) return false;
  // Only migrate the unmodified standalone registration made by the old installer.
  if (!server.enabled || t?.type !== 'stdio' || t.command !== 'node' ||
      t.args?.length !== 1 || t.args[0] !== path.join(targetRoot, SERVER) ||
      t.env?.GTD_HOST_ID !== 'codex' || t.env.GITHUB_TASK_DISPATCH_DATA_DIR !== dataDir ||
      Object.keys(t.env).length !== 2 || t.cwd || t.env_vars?.length ||
      server.enabled_tools != null || server.disabled_tools != null ||
      server.startup_timeout_sec != null || server.tool_timeout_sec != null) {
    throw new Error(`Existing MCP server "${NAME}" has custom settings. Refusing to overwrite it.`);
  }
  return true;
}

function registerCodexPlugin(targetRoot, dataDir, { homeDir = os.homedir(), quiet = false } = {}) {
  const { file, raw, catalog, entry, id } = openCatalog(targetRoot, homeDir);
  const before = getServer(targetRoot, homeDir);
  const migrate = isLegacyServer(before, targetRoot, dataDir);
  if (before && !migrate && !entry) throw new Error(`Another plugin already provides ${NAME}.`);
  let updated = raw;
  if (!entry) {
    catalog.plugins.push({
      name: NAME,
      source: { source: 'local', path: './' + path.relative(homeDir, targetRoot).split(path.sep).join('/') },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    });
    updated = JSON.stringify(catalog, null, 2) + '\n';
    saveCatalog(file, raw, updated);
  }
  let removed = false;
  let installed = false;
  try {
    const result = codex(['plugin', 'add', id, '--json'], { homeDir });
    installed = true;
    if (result.pluginId !== id || !result.installedPath) throw new Error('Unexpected Codex plugin install result.');
    const cache = result.installedPath;
    for (const rel of [
      'plugin.json', 'mcp.json', 'assets/logo.svg', SERVER, 'bin/dispatch.mjs', 'dist/app.html',
      'src/shared/hosts/adapters/codex-adapter.mjs', 'src/shared/hosts/adapters/codex-stdio.mjs',
      'src/shared/host-delivery.mjs', 'src/shared/dispatcher.mjs',
      'src/shared/handshake-events.mjs', 'src/server/actions/handshake-wait.mjs',
      'src/shared/factory-spec-contract.mjs', 'src/shared/spec-rev.mjs', 'src/shared/merge-queue-gates.mjs',
      'src/cli/spec-sync.mjs', 'src/cli/playbook-sync.mjs',
      'src/control/server.mjs', 'src/control/scopes-check.mjs', 'src/control/tls-pin.mjs', 'src/control/events.mjs',
      'src/control/daemon.mjs', 'src/client/control-client.mjs', 'src/server/client-state.mjs',
      'src/server/actions/control.mjs',
      'src/client/remote-dispatch-worker.mjs', 'src/client/remote-delivery-probe.mjs',
      ...SKILLS.map(s => 'skills/' + s + '/SKILL.md'),
    ]) {
      if (!fs.readFileSync(path.join(cache, rel)).equals(fs.readFileSync(path.join(targetRoot, rel)))) {
        throw new Error(`Codex did not refresh ${rel}`);
      }
    }
    if (migrate && isLegacyServer(getServer(targetRoot, homeDir), targetRoot, dataDir)) {
      codex(['mcp', 'remove', NAME], { homeDir });
      removed = true;
    }
    const server = getServer(targetRoot, homeDir);
    const t = server?.transport;
    if (!server?.enabled || t?.env?.PLUGIN_ROOT !== cache || t?.args?.[0] !== path.join(cache, SERVER) ||
        t.env?.GTD_HOST_ID !== 'codex' || t.env.GITHUB_TASK_DISPATCH_DATA_DIR !== dataDir) {
      throw new Error('Codex did not resolve the bundled MCP server from the installed plugin.');
    }
    if (!quiet) {
      console.log(`Installed ${id} with ${SKILLS.length} skills and one MCP server at ${cache}`);
      if (removed) console.log('Migrated the standalone GitHub Task Dispatch MCP registration.');
    }
    return cache;
  } catch (err) {
    if (removed) {
      codex(['mcp', 'add', NAME, '--env', 'GTD_HOST_ID=codex', '--env',
        'GITHUB_TASK_DISPATCH_DATA_DIR=' + dataDir, '--', 'node', path.join(targetRoot, SERVER)], { homeDir });
    }
    if (installed && !entry) codex(['plugin', 'remove', id, '--json'], { homeDir });
    if (!entry) saveCatalog(file, updated, raw);
    throw err;
  }
}

export function installCodexPlugin({ manifest, targetRoot, dataDir, native, installBundle, homeDir = os.homedir(), quiet = false }) {
  if (!native) {
    installBundle(manifest, targetRoot);
    buildCodexBundle(targetRoot, { targetRoot, dataDir, native });
    return { cachePath: null };
  }

  // Codex copies the whole source directory. Stage only the declared files, and
  // keep the old bundle usable if npm, the marketplace or registration fails.
  const parent = path.dirname(targetRoot);
  fs.mkdirSync(parent, { recursive: true });
  if (fs.existsSync(targetRoot)) {
    const allowed = new Set(['node_modules', 'mcp.json', '.DS_Store', ...manifest.includeItems.map(p => p.split('/')[0])]);
    if (fs.lstatSync(targetRoot).isSymbolicLink() || fs.readdirSync(targetRoot).some(f => !allowed.has(f))) {
      throw new Error(`Unmanaged files in ${targetRoot}. Existing installation left untouched.`);
    }
  }
  const temp = fs.mkdtempSync(path.join(parent, '.codex-install-'));
  const next = path.join(temp, 'new');
  const previous = path.join(temp, 'previous');
  let cachePath = null;
  try {
    installBundle(manifest, next);
    buildCodexBundle(next, { targetRoot, dataDir, native });
    if (fs.existsSync(targetRoot)) fs.renameSync(targetRoot, previous);
    try {
      fs.renameSync(next, targetRoot);
      cachePath = registerCodexPlugin(targetRoot, dataDir, { homeDir, quiet });
    } catch (err) {
      if (!fs.existsSync(next)) fs.renameSync(targetRoot, next);
      if (fs.existsSync(previous)) fs.renameSync(previous, targetRoot);
      throw err;
    }
    fs.rmSync(previous, { recursive: true, force: true });
    return { cachePath };
  } finally {
    if (!fs.existsSync(previous)) fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function unregisterCodexPlugin(targetRoot, { homeDir = os.homedir() } = {}) {
  const { file, raw, catalog, entry, id } = openCatalog(targetRoot, homeDir);
  if (!entry) return;
  codex(['plugin', 'remove', id, '--json'], { homeDir });
  catalog.plugins = catalog.plugins.filter(p => p !== entry);
  const empty = JSON.stringify(catalog) === JSON.stringify(EMPTY_CATALOG);
  saveCatalog(file, raw, empty ? null : JSON.stringify(catalog, null, 2) + '\n');
}
