#!/usr/bin/env node
import { closeSharedDb } from '../src/shared/db.mjs';
import { redactGithubSecrets } from '../src/shared/github-accounts.mjs';
import { pickRoleGuardErrorFields } from '../src/shared/role-bind-guard.mjs';
import { runCli } from '../src/cli/run-cli.mjs';

try {
  const res = await runCli(process.argv.slice(2));
  if (res.rawPassthrough) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  } else if (res.text) {
    process.stdout.write(`${res.text}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  }
  if (Number.isInteger(res.exitCode) && res.exitCode !== 0) {
    process.exitCode = res.exitCode;
  }
} catch (err) {
  const safeMessage = redactGithubSecrets(err?.message || String(err));
  const code =
    typeof err?.code === 'string' && err.code.trim() ? redactGithubSecrets(err.code.trim()) : '';
  const safeGuardFields = {};
  for (const [k, v] of Object.entries(pickRoleGuardErrorFields(err))) {
    safeGuardFields[k] = redactGithubSecrets(v);
  }
  process.stderr.write(
    `${JSON.stringify({ ok: false, ...(code ? { code } : {}), ...safeGuardFields, error: safeMessage }, null, 2)}\n`
  );
  process.exitCode = 1;
} finally {
  closeSharedDb();
}
