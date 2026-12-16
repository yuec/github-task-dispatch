import { loadConfig } from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { runTickOnce } from '../shared/orchestrator.mjs';

let stopping = false;
let timer = null;

async function loop() {
  const db = getSharedDb();
  let nextDelayMs = 30_000;

  try {
    const cfg = loadConfig();
    nextDelayMs = Math.max(10, Number(cfg.pollIntervalSec || 30)) * 1000;
    await runTickOnce(db, cfg);
  } catch (err) {
    try {
      const nowMs = Date.now();
      db.setKv(
        'sidecar_heartbeat',
        {
          pid: process.pid,
          running: true,
          status: 'error',
          lastTickAt: nowMs,
          lastError: String(err?.message || err || 'Unknown daemon error'),
          updatedAt: nowMs,
        },
        nowMs
      );
    } catch {
      // ignore logging error
    }
  }

  if (!stopping) {
    timer = setTimeout(loop, nextDelayMs);
  }
}

function shutdown(signal) {
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    const db = getSharedDb();
    const nowMs = Date.now();
    const prev = db.getKv('sidecar_heartbeat', {});
    db.setKv(
      'sidecar_heartbeat',
      {
        ...prev,
        running: false,
        status: 'stopped',
        stoppedReason: signal,
        updatedAt: nowMs,
      },
      nowMs
    );
    closeSharedDb();
  } catch {
    // ignore shutdown cleanup errors
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const bootDb = getSharedDb();
bootDb.setKv(
  'sidecar_heartbeat',
  {
    pid: process.pid,
    running: true,
    status: 'starting',
    lastTickAt: 0,
    lastError: '',
    updatedAt: Date.now(),
  },
  Date.now()
);

void loop();
