import { stopPreThinClientSidecarSafely } from './thin-client-sidecar-stop.mjs';

function sendAndExit(payload, exitCode = 0) {
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send(payload, undefined, undefined, () => {
        try {
          if (process.connected) process.disconnect();
        } catch (discErr) {
          if (discErr?.code !== 'ERR_IPC_CHANNEL_CLOSED') {
            console.error('[sidecar-stop-worker] failed disconnecting IPC channel:', discErr?.message || discErr);
          }
        }
        process.exit(exitCode);
      });
      const fallbackTimer = setTimeout(() => process.exit(exitCode), 250);
      fallbackTimer.unref();
      return;
    } catch (sendErr) {
      if (sendErr?.code !== 'ERR_IPC_CHANNEL_CLOSED' && sendErr?.code !== 'EPIPE') {
        console.error('[sidecar-stop-worker] failed sending stop result:', sendErr?.message || sendErr);
      }
    }
  }
  process.exit(exitCode);
}

process.once('message', async (msg) => {
  try {
    const result = await stopPreThinClientSidecarSafely({
      dataDir: msg?.dataDir,
      expectedPairing: msg?.expectedPairing ?? null,
      preSnapshot: msg?.preSnapshot ?? null,
      ...(msg?.timeoutMs !== undefined ? { timeoutMs: msg.timeoutMs } : {}),
    });
    sendAndExit({ ok: true, result }, 0);
  } catch (err) {
    sendAndExit(
      {
        ok: false,
        error: {
          message: String(err?.message || err || 'stop_failed'),
          code: String(err?.code || 'stop_failed'),
        },
      },
      1
    );
  }
});
