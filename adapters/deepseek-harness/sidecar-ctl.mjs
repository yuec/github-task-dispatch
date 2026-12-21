#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSidecarCtlCli } from '../../src/shared/hosts/sidecar-ctl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.resolve(__dirname, '../../src/sidecar/daemon.mjs');

runSidecarCtlCli({
  hostId: 'deepseek-harness',
  daemonScript: DAEMON_SCRIPT,
}).catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
