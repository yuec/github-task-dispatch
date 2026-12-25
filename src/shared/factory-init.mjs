import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeConfig,
  normalizeRepoSlug,
  saveConfig,
  upsertRepo,
  upsertSubscription,
} from './config.mjs';
import {
  collectDesiredLabelsForRepo,
  parseFactoryConfigToSubscriptions,
  STANDARD_FACTORY_LABELS,
} from './factory-protocol.mjs';
import {
  buildDefaultFactoryConfigJson,
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
  renderWorkerPlaybook,
} from './factory-scaffold.mjs';
import {
  ensureRepoGithubProject,
  importRepoItemsToProject,
  MISSING_PROJECT_SCOPE_HINT,
  redactSensitiveText,
} from './github-projects.mjs';
import { resolveScopedGithubAccountStrict } from './github-accounts.mjs';
import { listRepoLabels, runGh } from './github-sync.mjs';
import {
  buildScopeId,
  parseScopeKey,
  resolveSubscriptionScopeKey,
  resolveTargetScopeFilter,
} from './scope-key.mjs';
import { importFactoryConfig } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export {
  buildDefaultFactoryConfigJson,
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
  renderWorkerPlaybook,
  STANDARD_FACTORY_LABELS,
};

function resolveInitScopeTarget(cfg, repo, scopeKey = '') {
  const explicitScopeKey = resolveTargetScopeFilter({ repo, scopeKey });
  const parsedExplicit = explicitScopeKey ? parseScopeKey(explicitScopeKey) : null;
  const slug = normalizeRepoSlug(parsedExplicit ? parsedExplicit.repo : repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  let existingRepo = null;
  if (explicitScopeKey) {
    existingRepo = (cfg.repos || []).find((r) => r.scopeKey === explicitScopeKey) || null;
  } else {
    const matches = (cfg.repos || []).filter((r) => r.repo.toLowerCase() === slug.toLowerCase());
    if (matches.length >= 2) {
      throw new Error(
        `Ambiguous repository "${slug}" matches ${matches.length} scopes; specify scopeKey, id, or githubAccountId`
      );
    }
    existingRepo = matches[0] || null;
  }
  const effectiveScopeKey = explicitScopeKey || existingRepo?.scopeKey || '';
  const parsedEffective = effectiveScopeKey ? parseScopeKey(effectiveScopeKey) : null;
  const repoScopedPatch = parsedEffective
    ? {
        scopeKey: parsedEffective.scopeKey,
        gitHost: parsedEffective.gitHost,
        ...(existingRepo?.githubAccountId
          ? { githubAccountId: existingRepo.githubAccountId }
          : !parsedEffective.isDefaultAccount
            ? { githubAccountId: parsedEffective.accountId }
            : {}),
      }
    : {};
  return {
    slug,
    existingRepo,
    effectiveScopeKey,
    parsedEffective,
    repoScopedPatch,
  };
}

export function buildPresetSubscriptions(
  repo,
  preset,
  { scopeKey = '', localPath = '', authLogin = '', existingSubscriptions = [] } = {}
) {
  const resolvedScopeKey = resolveTargetScopeFilter({ repo, scopeKey });
  const parsedScope = resolvedScopeKey ? parseScopeKey(resolvedScopeKey) : null;
  const slug = normalizeRepoSlug(parsedScope ? parsedScope.repo : repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const useScopedId = Boolean(
    parsedScope && (parsedScope.gitHost !== 'github.com' || !parsedScope.isDefaultAccount)
  );
  const repoSlugKey = useScopedId ? buildScopeId(parsedScope.scopeKey) : slug.replace('/', '__');
  const existingForRepo = (Array.isArray(existingSubscriptions) ? existingSubscriptions : []).filter(
    (s) => (parsedScope ? resolveSubscriptionScopeKey(s) === parsedScope.scopeKey : s.repo === slug)
  );
  const scopedFields = parsedScope
    ? {
        scopeKey: parsedScope.scopeKey,
        gitHost: parsedScope.gitHost,
        ...(!parsedScope.isDefaultAccount ? { githubAccountId: parsedScope.accountId } : {}),
      }
    : {};

  if (preset === 'simple') {
    const canonicalCoderId = `sub:${repoSlugKey}:coder`;
    const prevCoder =
      existingForRepo.find((s) => s.id === canonicalCoderId) ||
      existingForRepo.find((s) => s.unit === 'Coder') ||
      null;
    const coderId = prevCoder?.id || canonicalCoderId;

    const canonicalReviewerId = `sub:${repoSlugKey}:reviewer`;
    const prevReviewer =
      existingForRepo.find((s) => s.id === canonicalReviewerId) ||
      existingForRepo.find((s) => s.unit === 'Reviewer') ||
      null;
    const reviewerId = prevReviewer?.id || canonicalReviewerId;

    return [
      {
        id: coderId,
        repo: slug,
        ...scopedFields,
        name: 'Coder',
        description:
          '研发编码助手：自动承接仓库中所有开放 Issue，无需贴标签，来活自动新开独立窗口编码并提 PR。',
        unit: 'Coder',
        role: 'worker',
        enabled: true,
        routeMode: prevCoder?.conversationId ? prevCoder.routeMode || 'per-role' : 'ephemeral',
        conversationId: prevCoder?.conversationId || '',
        maxConcurrent: prevCoder?.maxConcurrent || 1,
        model: prevCoder?.model || 'inherit',
        fallbackModels: prevCoder?.fallbackModels?.length ? prevCoder.fallbackModels : ['flash'],
        playbookPath: '',
        promptTemplate: prevCoder?.promptTemplate || '',
        cooldownSec: 20,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: true,
          allLabels: [],
          anyLabels: [],
          excludeLabels: ['blocked', 'wontfix', '叫停'],
          wakeAgentIds: ['coder', 'worker'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: ['candidate-a', 'candidate-b'],
        },
        poolMembers: [],
      },
      {
        id: reviewerId,
        repo: slug,
        ...scopedFields,
        name: 'Reviewer',
        description:
          '代码审查助手：自动审查仓库中所有开放 PR，核验变更逻辑、边界与测试，来活自动新开窗口输出评审结论。',
        unit: 'Reviewer',
        role: 'judge',
        enabled: true,
        routeMode: prevReviewer?.conversationId ? prevReviewer.routeMode || 'per-role' : 'ephemeral',
        conversationId: prevReviewer?.conversationId || '',
        maxConcurrent: prevReviewer?.maxConcurrent || 1,
        model: prevReviewer?.model || 'pro',
        fallbackModels: prevReviewer?.fallbackModels?.length ? prevReviewer.fallbackModels : ['flash'],
        playbookPath: '',
        promptTemplate: prevReviewer?.promptTemplate || '',
        cooldownSec: 20,
        rules: {
          itemKinds: ['pr'],
          matchAllOpen: true,
          allLabels: [],
          anyLabels: [],
          excludeLabels: ['blocked', 'wip', '叫停'],
          wakeAgentIds: ['reviewer', 'judge'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: ['candidate-a', 'candidate-b'],
        },
        poolMembers: [],
      },
    ];
  }

  if (preset === 'factory-v3') {
    const factoryJson = buildDefaultFactoryConfigJson(slug, { authLogin });
    return parseFactoryConfigToSubscriptions(factoryJson, {
      repo: slug,
      scopeKey: resolvedScopeKey,
      localPath,
      existingSubscriptions,
    }).subscriptions.map((sub) => ({
      ...sub,
      ...scopedFields,
    }));
  }

  throw new Error(`Unknown preset "${preset}". Valid presets: simple, factory-v3`);
}

export function applyRepoPreset(
  cfg,
  {
    repo,
    scopeKey = '',
    preset = 'simple',
    localPath = '',
    authLogin = '',
    replaceExisting = false,
    configPath,
  } = {}
) {
  let nextCfg = normalizeConfig(cfg);
  const { slug, existingRepo, effectiveScopeKey, repoScopedPatch } = resolveInitScopeTarget(
    nextCfg,
    repo,
    scopeKey
  );
  const resolvedLocalPath = String(localPath || existingRepo?.localPath || '').trim();

  nextCfg = upsertRepo(nextCfg, {
    repo: slug,
    ...repoScopedPatch,
    localPath: resolvedLocalPath,
    ...(existingRepo ? {} : { enabled: true }),
  }).config;

  const targetScope =
    effectiveScopeKey ||
    nextCfg.repos.find((r) => r.repo.toLowerCase() === slug.toLowerCase())?.scopeKey ||
    '';

  if (replaceExisting) {
    nextCfg = {
      ...nextCfg,
      subscriptions: nextCfg.subscriptions.filter((s) =>
        targetScope ? resolveSubscriptionScopeKey(s) !== targetScope : s.repo !== slug
      ),
    };
  }

  const subscriptions = buildPresetSubscriptions(slug, preset, {
    scopeKey: targetScope,
    localPath: resolvedLocalPath,
    authLogin,
    existingSubscriptions: nextCfg.subscriptions,
  });

  for (const sub of subscriptions) {
    nextCfg = upsertSubscription(nextCfg, { ...sub, ...repoScopedPatch }).config;
  }

  const savedCfg = saveConfig(nextCfg, configPath);
  const savedRepo = targetScope
    ? savedCfg.repos.find((r) => r.scopeKey === targetScope)
    : savedCfg.repos.find((r) => r.repo === slug);
  return {
    preset,
    repo: savedRepo,
    subscriptions,
    config: savedCfg,
  };
}

export async function syncFactoryLabels(
  repo,
  { labels = STANDARD_FACTORY_LABELS, execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const list = Array.isArray(labels) ? labels : STANDARD_FACTORY_LABELS;
  const results = new Array(list.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < list.length) {
      const idx = nextIdx++;
      const label = list[idx];
      const args = [
        'label',
        'create',
        label.name,
        '--repo',
        slug,
        '--color',
        label.color,
        '--description',
        label.description,
        '--force',
      ];
      try {
        await runGh(args, { execFn, timeout: 15_000, ...ghOpts });
        results[idx] = { name: label.name, ok: true };
      } catch (err) {
        const msg = String(err?.stderr || err?.message || err || 'gh label create failed').trim();
        results[idx] = {
          name: label.name,
          ok: false,
          error: msg,
          ...(err?.code ? { code: err.code } : {}),
        };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(6, Math.max(1, list.length)) }, () => worker())
  );

  const syncedCount = results.filter((r) => r?.ok).length;
  const failedCount = results.length - syncedCount;
  return {
    total: results.length,
    syncedCount,
    failedCount,
    results,
  };
}

/**
 * Strictly additive GitHub label sync: fetches existing labels first and creates ONLY missing ones
 * without `--force`, preserving manual colors/descriptions and never deleting existing labels.
 */
export async function syncMissingRepoLabels(
  repo,
  { labels = [], dryRun = false, execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const desired = collectDesiredLabelsForRepo({ extraLabels: labels });
  if (desired.length === 0) {
    return {
      repo: slug,
      dryRun: Boolean(dryRun),
      existingCount: 0,
      desiredCount: 0,
      skippedExisting: [],
      missingLabels: [],
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const existing = await listRepoLabels(slug, { execFn, ...ghOpts });
  const existingSet = new Set(existing.map((l) => l.name.toLowerCase()));
  const skippedExisting = [];
  const missingLabels = [];

  for (const label of desired) {
    if (existingSet.has(label.name.toLowerCase())) {
      skippedExisting.push(label.name);
    } else {
      missingLabels.push(label);
    }
  }

  if (dryRun || missingLabels.length === 0) {
    return {
      repo: slug,
      dryRun: Boolean(dryRun),
      existingCount: existing.length,
      desiredCount: desired.length,
      skippedExisting,
      missingLabels,
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const results = new Array(missingLabels.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < missingLabels.length) {
      const idx = nextIdx++;
      const label = missingLabels[idx];
      const args = [
        'label',
        'create',
        label.name,
        '--repo',
        slug,
        '--color',
        label.color,
        '--description',
        label.description,
      ];
      try {
        await runGh(args, { execFn, timeout: 15_000, ...ghOpts });
        results[idx] = { name: label.name, ok: true, status: 'created' };
      } catch (err) {
        if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
          throw err;
        }
        const msg = String(err?.stderr || err?.message || err || 'gh label create failed').trim();
        if (/already exists/i.test(msg)) {
          results[idx] = { name: label.name, ok: true, status: 'skipped_existing' };
        } else {
          results[idx] = { name: label.name, ok: false, status: 'failed', error: msg };
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(6, Math.max(1, missingLabels.length)) }, () => worker())
  );

  const created = [];
  const failed = [];
  for (const r of results) {
    if (!r) continue;
    if (r.status === 'created') {
      created.push(r.name);
    } else if (r.status === 'skipped_existing') {
      skippedExisting.push(r.name);
    } else if (!r.ok) {
      failed.push({ name: r.name, error: r.error || 'gh label create failed' });
    }
  }

  return {
    repo: slug,
    dryRun: false,
    existingCount: existing.length,
    desiredCount: desired.length,
    skippedExisting,
    missingLabels,
    created,
    failed,
    syncedCount: created.length,
    failedCount: failed.length,
    results,
  };
}

/**
 * Render an optional additive GitHub Actions workflow template for syncing Factory labels on push.
 */
export function renderFactoryLabelsSyncWorkflowYaml({
  factoryConfigPath = 'factory/config.json',
} = {}) {
  const cleanPath = String(factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  return `name: Sync Factory Workflow Labels

on:
  push:
    branches:
      - main
    paths:
      - '${cleanPath}'
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  sync-labels:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Create missing Factory labels (additive only)
        env:
          GH_TOKEN: \${{ github.token }}
          FACTORY_CONFIG_PATH: ${cleanPath}
        run: |
          node -e '
          const fs = require("node:fs");
          const { execFileSync } = require("node:child_process");
          const repo = process.env.GITHUB_REPOSITORY;
          const cfgPath = process.env.FACTORY_CONFIG_PATH || "factory/config.json";
          if (!fs.existsSync(cfgPath)) process.exit(0);
          const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
          const desired = new Map();
          const add = (entry) => {
            const isObj = entry && typeof entry === "object";
            const name = String(isObj ? entry.name : entry || "").trim();
            if (!name) return;
            const key = name.toLowerCase();
            if (!desired.has(key)) {
              const color = isObj && entry.color ? String(entry.color).replace(/^#/, "") : (key.startsWith("stage:") ? "0EA5E9" : "6366F1");
              const desc = isObj && entry.description ? String(entry.description) : "Factory workflow label";
              desired.set(key, { name, color: /^[0-9a-fA-F]{6}$/.test(color) ? color : "6366F1", desc: desc.slice(0, 100) });
            }
          };
          for (const l of Array.isArray(cfg.labels) ? cfg.labels : []) add(l);
          for (const s of Array.isArray(cfg.stages) ? cfg.stages : []) add(s);
          const customRoles = Array.isArray(cfg.customRoles) ? cfg.customRoles : (Array.isArray(cfg.units?.customRoles) ? cfg.units.customRoles : []);
          for (const cr of customRoles) {
            const r = cr?.rules || cr || {};
            for (const arr of [r.allLabels, r.anyLabels, r.excludeLabels]) {
              for (const l of Array.isArray(arr) ? arr : []) add(l);
            }
          }
          const existing = new Set();
          for (let page = 1; page <= 5; page++) {
            const raw = execFileSync("gh", ["api", "/repos/" + repo + "/labels?per_page=100&page=" + page], { encoding: "utf8" });
            const list = JSON.parse(raw);
            if (!Array.isArray(list) || list.length === 0) break;
            for (const item of list) existing.add(String(item.name || "").toLowerCase());
            if (list.length < 100) break;
          }
          for (const [key, spec] of desired.entries()) {
            if (existing.has(key)) continue;
            try {
              execFileSync("gh", ["label", "create", spec.name, "--repo", repo, "--color", spec.color, "--description", spec.desc], { stdio: "inherit" });
            } catch (err) {
              console.warn("Skipped existing or failed label:", spec.name, err.message);
            }
          }
          '
`;
}

export async function initFactoryRepository(
  cfg,
  {
    repo,
    scopeKey = '',
    localPath = '',
    authLogin = '',
    syncLabels = true,
    writeScaffold = true,
    overwrite = false,
    applySubscriptions = true,
    replaceExisting = false,
    createGithubProject = false,
    githubProjectTitle = '',
    projectItems = [],
    includeClosedProjectItems = false,
    dryRun = false,
    cliCommand = '',
    configPath,
    execFn = execFileAsync,
  } = {}
) {
  const baseCfg = normalizeConfig(cfg);
  const { slug, existingRepo, effectiveScopeKey, repoScopedPatch } = resolveInitScopeTarget(
    baseCfg,
    repo,
    scopeKey
  );
  const resolvedLocalInput = String(localPath || existingRepo?.localPath || '').trim();
  const absLocalPath = resolvedLocalInput ? path.resolve(resolvedLocalInput) : '';
  const localPathValid = Boolean(
    absLocalPath && fs.existsSync(absLocalPath) && fs.statSync(absLocalPath).isDirectory()
  );

  let localPathHint = '';
  if (!resolvedLocalInput) {
    localPathHint =
      '请填写仓库在本地磁盘的绝对路径（如 /Users/.../repo），或取消勾选本地脚手架仅同步 GitHub 标签。';
  } else if (!localPathValid) {
    localPathHint = `目录不存在或不可访问: ${absLocalPath}`;
  }

  if (!dryRun && writeScaffold && !localPathValid) {
    throw new Error(localPathHint || '写入 factory/ 脚手架需要有效的本地仓库目录路径');
  }

  const scaffoldFiles = buildFactoryScaffoldFiles(slug, { authLogin, cliCommand });
  const filesPlan = scaffoldFiles.map((f) => {
    let exists = false;
    let absTarget = '';
    if (localPathValid) {
      absTarget = path.resolve(absLocalPath, f.relPath);
      if (!absTarget.startsWith(`${absLocalPath}${path.sep}`)) {
        throw new Error(`Unsafe scaffold path: ${f.relPath}`);
      }
      exists = fs.existsSync(absTarget);
    }
    return {
      relPath: f.relPath,
      executable: Boolean(f.executable),
      exists,
      action: exists ? (overwrite ? 'overwrite' : 'skip_exists') : 'create',
    };
  });

  if (dryRun) {
    return {
      dryRun: true,
      applied: false,
      repo: slug,
      ...(effectiveScopeKey ? { scopeKey: effectiveScopeKey } : {}),
      localPath: absLocalPath || resolvedLocalInput,
      localPathValid,
      localPathHint,
      syncLabels: Boolean(syncLabels),
      writeScaffold: Boolean(writeScaffold),
      applySubscriptions: Boolean(applySubscriptions),
      createGithubProject: Boolean(createGithubProject),
      labelsPlan: syncLabels ? STANDARD_FACTORY_LABELS : [],
      filesPlan: writeScaffold ? filesPlan : [],
      willImportRoles: applySubscriptions ? 5 : 0,
      gitPush: false,
    };
  }

  let labelResult = null;
  const warnings = [];
  if (syncLabels) {
    const repoObj =
      (effectiveScopeKey
        ? (baseCfg.repos || []).find((r) => r.scopeKey === effectiveScopeKey)
        : (baseCfg.repos || []).find((r) => r.repo === slug)) ||
      existingRepo ||
      (effectiveScopeKey || slug);
    const scoped = resolveScopedGithubAccountStrict(baseCfg, { repo: repoObj });
    labelResult = await syncFactoryLabels(slug, {
      execFn,
      ...(scoped?.id ? { accountId: scoped.id, cfg: baseCfg } : {}),
    });
    if (labelResult.syncedCount === 0 && labelResult.failedCount > 0) {
      const firstFailed = labelResult.results.find((r) => !r?.ok) || null;
      const firstErr = firstFailed?.error || 'gh label create failed';
      const err = new Error(`同步 GitHub 标签失败（${labelResult.failedCount}/${labelResult.total}）: ${firstErr}`);
      if (firstFailed?.code) err.code = firstFailed.code;
      throw err;
    }
    if (labelResult.failedCount > 0) {
      const firstErr = labelResult.results.find((r) => !r?.ok)?.error || 'gh label create failed';
      warnings.push(
        `部分 GitHub 标签同步失败（${labelResult.failedCount}/${labelResult.total}）: ${firstErr}`
      );
    }
  }

  const fileResults = [];
  if (writeScaffold) {
    for (let i = 0; i < scaffoldFiles.length; i++) {
      const f = scaffoldFiles[i];
      const plan = filesPlan[i];
      const absTarget = path.resolve(absLocalPath, f.relPath);
      if (plan.action === 'skip_exists') {
        fileResults.push({ relPath: f.relPath, action: 'skipped_exists' });
        continue;
      }
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, f.content, { encoding: 'utf8' });
      if (f.executable) {
        try {
          fs.chmodSync(absTarget, 0o755);
        } catch {
          // ignore on filesystems that don't support chmod
        }
      }
      fileResults.push({
        relPath: f.relPath,
        action: plan.action === 'overwrite' ? 'overwritten' : 'created',
      });
    }
  }

  let nextCfg = baseCfg;
  if (replaceExisting) {
    nextCfg = {
      ...nextCfg,
      subscriptions: nextCfg.subscriptions.filter((s) =>
        effectiveScopeKey ? resolveSubscriptionScopeKey(s) !== effectiveScopeKey : s.repo !== slug
      ),
    };
  }

  let importedSubscriptions = [];
  const effectiveLocalPath = localPathValid ? absLocalPath : existingRepo?.localPath || '';

  if (applySubscriptions) {
    const localFactoryCfgPath = effectiveLocalPath
      ? path.join(effectiveLocalPath, 'factory', 'config.json')
      : '';
    if (localFactoryCfgPath && fs.existsSync(localFactoryCfgPath)) {
      const imported = await importFactoryConfig(nextCfg, {
        repo: slug,
        ...(effectiveScopeKey ? { scopeKey: effectiveScopeKey } : {}),
        localPath: effectiveLocalPath,
        dryRun: false,
        configPath,
        execFn,
      });
      nextCfg = imported.config;
      importedSubscriptions = imported.subscriptions;
    } else {
      const presetRes = applyRepoPreset(nextCfg, {
        repo: slug,
        ...(effectiveScopeKey ? { scopeKey: effectiveScopeKey } : {}),
        preset: 'factory-v3',
        localPath: effectiveLocalPath,
        authLogin,
        replaceExisting: false,
        configPath,
      });
      nextCfg = presetRes.config;
      importedSubscriptions = presetRes.subscriptions;
    }
  } else {
    nextCfg = upsertRepo(nextCfg, {
      repo: slug,
      ...repoScopedPatch,
      localPath: effectiveLocalPath,
      ...(existingRepo ? {} : { enabled: true }),
    }).config;
    nextCfg = saveConfig(nextCfg, configPath);
  }

  let githubProjectResult = null;
  if (createGithubProject) {
    try {
      const currentRepo =
        (effectiveScopeKey
          ? (nextCfg.repos || []).find((r) => r.scopeKey === effectiveScopeKey)
          : (nextCfg.repos || []).find((r) => r.repo === slug)) ||
        existingRepo ||
        null;
      const projectRes = await ensureRepoGithubProject({
        repo: slug,
        mode: 'factory-v3',
        title: githubProjectTitle,
        existingProject: currentRepo?.githubProject || null,
        execFn,
        cfg: nextCfg,
        ...(currentRepo?.githubAccountId ? { accountId: currentRepo.githubAccountId } : {}),
      });
      if (projectRes?.ok && projectRes.project) {
        nextCfg = upsertRepo(nextCfg, {
          repo: slug,
          ...repoScopedPatch,
          githubProject: projectRes.project,
        }).config;
        nextCfg = saveConfig(nextCfg, configPath);

        let importResult = null;
        if (Array.isArray(projectItems) && projectItems.length > 0) {
          importResult = await importRepoItemsToProject({
            repo: slug,
            project: projectRes.project,
            items: projectItems,
            mode: 'factory-v3',
            includeClosed: Boolean(includeClosedProjectItems),
            execFn,
            cfg: nextCfg,
            ...(currentRepo?.githubAccountId ? { accountId: currentRepo.githubAccountId } : {}),
          });
          if (Array.isArray(importResult?.warnings) && importResult.warnings.length > 0) {
            warnings.push(`部分任务同步到 GitHub 看板失败: ${importResult.warnings.slice(0, 3).join('; ')}`);
          }
        }
        githubProjectResult = { ...projectRes, importResult };
      } else {
        const hint = projectRes?.hint || MISSING_PROJECT_SCOPE_HINT;
        const reasonText = projectRes?.error || '未获得 project 权限或看板创建失败';
        warnings.push(`已跳过 GitHub Projects 看板创建（${reasonText}；可执行 ${hint}）`);
        githubProjectResult = projectRes || {
          ok: false,
          skipped: true,
          reason: 'github_project_error',
          hint,
        };
      }
    } catch (err) {
      const msg = redactSensitiveText(
        String(err?.stderr || err?.message || err || 'GitHub Project setup failed')
      ).trim();
      warnings.push(`已跳过 GitHub Projects 看板创建（${msg}；可执行 ${MISSING_PROJECT_SCOPE_HINT}）`);
      githubProjectResult = {
        ok: false,
        skipped: true,
        reason: 'github_project_error',
        hint: MISSING_PROJECT_SCOPE_HINT,
        error: msg,
      };
    }
  }

  return {
    dryRun: false,
    applied: true,
    repo: slug,
    ...(effectiveScopeKey ? { scopeKey: effectiveScopeKey } : {}),
    localPath: effectiveLocalPath,
    labelResult,
    warnings,
    fileResults,
    importedSubscriptions,
    githubProjectResult,
    config: nextCfg,
    gitPush: false,
  };
}
