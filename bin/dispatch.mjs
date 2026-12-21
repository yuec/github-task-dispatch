#!/usr/bin/env node
import { closeSharedDb } from '../src/shared/db.mjs';
import { redactGithubSecrets } from '../src/shared/github-accounts.mjs';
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
  process.stderr.write(
    `${JSON.stringify({ ok: false, error: safeMessage }, null, 2)}\n`
  );
  process.exitCode = 1;
} finally {
  closeSharedDb();
}
