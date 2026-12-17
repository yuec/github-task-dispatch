#!/usr/bin/env node
import { closeSharedDb } from '../src/shared/db.mjs';
import { runCli } from '../src/cli/run-cli.mjs';

try {
  const res = await runCli(process.argv.slice(2));
  if (res.text) {
    process.stdout.write(`${res.text}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  }
} catch (err) {
  process.stderr.write(
    `${JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2)}\n`
  );
  process.exitCode = 1;
} finally {
  closeSharedDb();
}
