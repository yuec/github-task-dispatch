import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './paths.mjs';

export const HANDSHAKE_SIGNAL_FILENAME = '.handshake.seq';
export const HANDSHAKE_EVENT_NAME = 'handshake';
export const DEFAULT_HANDSHAKE_POLL_INTERVAL_MS = 150;
const MAX_SEQ_SIGNATURE_BYTES = 256;
// Use non-blocking read-only open on POSIX so non-regular files (e.g. writerless FIFOs)
// never block the event loop before fstatSync checks st.isFile().
const READ_OPEN_FLAGS =
  typeof fs.constants?.O_RDONLY === 'number' && typeof fs.constants?.O_NONBLOCK === 'number'
    ? fs.constants.O_RDONLY |
      fs.constants.O_NONBLOCK |
      (typeof fs.constants?.O_NOCTTY === 'number' ? fs.constants.O_NOCTTY : 0)
    : 'r';

export const handshakeEmitter = new EventEmitter();
handshakeEmitter.setMaxListeners(50);

let seqCounter = 0;
const activeWatchers = new Set();
const activePollers = new Set();

function debugHandshakeFallback(context, err) {
  if (process.env.GTD_DEBUG === '1') {
    console.error(`[handshake-events] ${context}:`, err?.message || err);
  }
}

/**
 * Resolve the directory holding `.handshake.seq` for a given `dataDir` or `DispatchDb` instance.
 */
export function resolveHandshakeDataDir({ dataDir = '', db = null, env = process.env } = {}) {
  if (dataDir) {
    return path.resolve(String(dataDir));
  }
  const dbPath = typeof db?.dbPath === 'string' ? db.dbPath.trim() : '';
  if (dbPath && dbPath !== ':memory:') {
    return path.dirname(path.resolve(dbPath));
  }
  try {
    return getDataDir({ env });
  } catch (err) {
    // Allow :memory: DB unit tests without GITHUB_TASK_DISPATCH_DATA_DIR to use in-process EventEmitter only.
    debugHandshakeFallback('resolveHandshakeDataDir', err);
    return '';
  }
}

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return true;
  } catch (err) {
    debugHandshakeFallback('safeUnlink', err);
    return false;
  }
}

/**
 * Atomically update `.handshake.seq` in `dataDir` and emit an in-process handshake signal.
 */
export function emitHandshakeSignal({
  dataDir = '',
  db = null,
  env = process.env,
  kind = '',
  action = '',
  conversationId = '',
  nonce = '',
  subscriptionId = '',
  memberId = '',
} = {}) {
  const dir = resolveHandshakeDataDir({ dataDir, db, env });
  seqCounter += 1;
  const seq = seqCounter;
  const emittedAt = Date.now();
  let fileWritten = false;

  if (dir) {
    const seqPath = path.join(dir, HANDSHAKE_SIGNAL_FILENAME);
    const tmpPath = path.join(
      dir,
      `${HANDSHAKE_SIGNAL_FILENAME}.tmp.${process.pid}.${seq}.${Math.random().toString(36).slice(2, 8)}`
    );
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      fs.writeFileSync(tmpPath, `${emittedAt}:${process.pid}:${seq}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, seqPath);
      fileWritten = true;
    } catch (err) {
      fileWritten = false;
      safeUnlink(tmpPath);
      debugHandshakeFallback('emitHandshakeSignal', err);
    }
  }

  handshakeEmitter.emit(HANDSHAKE_EVENT_NAME, {
    dataDir: dir,
    kind: String(kind || action || '').trim(),
    action: String(action || kind || '').trim(),
    conversationId: String(conversationId || '').trim(),
    nonce: String(nonce || '').trim(),
    subscriptionId: String(subscriptionId || '').trim(),
    memberId: String(memberId || '').trim(),
    emittedAt,
    seq,
  });

  return { emitted: true, dataDir: dir, seq, fileWritten };
}

function normalizePollIntervalMs(pollIntervalMs) {
  if (pollIntervalMs === undefined) {
    return DEFAULT_HANDSHAKE_POLL_INTERVAL_MS;
  }
  if (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    return 0;
  }
  return Math.floor(pollIntervalMs);
}

function readSeqSignature(seqPath) {
  let fd = null;
  try {
    fd = fs.openSync(seqPath, READ_OPEN_FLAGS);
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.isFile() && st.size <= BigInt(MAX_SEQ_SIGNATURE_BYTES)) {
      const byteLen = Number(st.size);
      let content = '';
      if (byteLen > 0) {
        const buf = Buffer.allocUnsafe(byteLen);
        let offset = 0;
        while (offset < byteLen) {
          const n = fs.readSync(fd, buf, offset, byteLen - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        content = buf.subarray(0, offset).toString('utf8');
      }
      return { ok: true, sig: `${st.ino}:${st.mtimeNs}:${st.size}:${content}` };
    }
    return { ok: true, sig: `${st.ino}:${st.mtimeNs}:${st.size}` };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, sig: null };
    }
    debugHandshakeFallback('pollHandshakeSignals', err);
    return { ok: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        debugHandshakeFallback('readSeqSignature.close', closeErr);
      }
    }
  }
}

function safeReadSignalSignature(readFn, seqPath) {
  try {
    const res = readFn(seqPath);
    if (!res || typeof res !== 'object' || res.ok === false) {
      return { ok: false };
    }
    return {
      ok: true,
      sig: res.sig === undefined ? null : res.sig,
    };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, sig: null };
    }
    debugHandshakeFallback('pollHandshakeSignals', err);
    return { ok: false };
  }
}

/**
 * Subscribe to both in-process `EventEmitter` events and data-directory `.handshake.seq` changes.
 */
export function watchHandshakeSignals({
  dataDir = '',
  db = null,
  env = process.env,
  onSignal,
  fsWatchFn = fs.watch,
  pollIntervalMs = DEFAULT_HANDSHAKE_POLL_INTERVAL_MS,
  readSignalSignatureFn = readSeqSignature,
} = {}) {
  const dir = resolveHandshakeDataDir({ dataDir, db, env });
  const resolvedPollMs = normalizePollIntervalMs(pollIntervalMs);
  const readSignatureFn = typeof readSignalSignatureFn === 'function' ? readSignalSignatureFn : readSeqSignature;
  let closed = false;
  let watcher = null;
  let pollTimer = null;
  let lastSeqSignature = null;

  const notify = (info) => {
    if (closed || typeof onSignal !== 'function') return;
    onSignal(info);
  };

  const onEmitter = (payload = {}) => {
    if (closed) return;
    if (dir && payload.dataDir && path.resolve(payload.dataDir) !== dir) {
      return;
    }
    notify({ source: 'emitter', ...payload });
  };

  handshakeEmitter.on(HANDSHAKE_EVENT_NAME, onEmitter);

  const closeWatcher = () => {
    if (!watcher) return false;
    const target = watcher;
    watcher = null;
    activeWatchers.delete(target);
    try {
      target.close();
      return true;
    } catch (err) {
      debugHandshakeFallback('watcher.close', err);
      return false;
    }
  };

  const closePoller = () => {
    if (!pollTimer) return false;
    const target = pollTimer;
    pollTimer = null;
    clearInterval(target);
    activePollers.delete(target);
    return true;
  };

  if (dir && typeof fsWatchFn === 'function') {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      watcher = fsWatchFn(dir, { persistent: false }, (eventType, filename) => {
        if (closed) return;
        const name = filename ? String(filename) : '';
        if (!name || name === HANDSHAKE_SIGNAL_FILENAME) {
          notify({ source: 'fs', eventType, filename: name, dataDir: dir });
        }
      });
      if (watcher) {
        activeWatchers.add(watcher);
        if (typeof watcher.on === 'function') {
          watcher.on('error', () => {
            closeWatcher();
          });
        }
      }
    } catch (err) {
      closeWatcher();
      debugHandshakeFallback('watchHandshakeSignals', err);
    }
  }

  // Start synchronous `.handshake.seq` polling outside the `fs.watch` try-block so macOS FSEvents
  // delays/drops or watcher failures never block cross-process wakeups.
  if (!closed && dir && typeof fsWatchFn === 'function' && resolvedPollMs > 0) {
    const seqPath = path.join(dir, HANDSHAKE_SIGNAL_FILENAME);
    const baseline = safeReadSignalSignature(readSignatureFn, seqPath);
    lastSeqSignature = baseline.ok ? baseline.sig : null;
    pollTimer = setInterval(() => {
      if (closed) return;
      const next = safeReadSignalSignature(readSignatureFn, seqPath);
      if (closed || !next.ok) return;
      if (next.sig === null) {
        lastSeqSignature = null;
        return;
      }
      if (next.sig !== lastSeqSignature) {
        lastSeqSignature = next.sig;
        notify({ source: 'poll', dataDir: dir, filename: HANDSHAKE_SIGNAL_FILENAME });
      }
    }, resolvedPollMs);
    pollTimer.unref?.();
    activePollers.add(pollTimer);
  }

  const close = () => {
    if (closed) return;
    closed = true;
    closePoller();
    handshakeEmitter.off(HANDSHAKE_EVENT_NAME, onEmitter);
    closeWatcher();
  };

  return {
    dataDir: dir,
    close,
    isClosed: () => closed,
  };
}

/**
 * Return current in-process listener and directory watcher counts for leak verification.
 */
export function getHandshakeWatcherStats() {
  return {
    listeners: handshakeEmitter.listenerCount(HANDSHAKE_EVENT_NAME),
    watchers: activeWatchers.size,
  };
}

/**
 * Return active `.handshake.seq` polling timer count for leak verification.
 */
export function getHandshakePollerCount() {
  return activePollers.size;
}
