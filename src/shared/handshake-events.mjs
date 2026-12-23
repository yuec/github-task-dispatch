import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './paths.mjs';

export const HANDSHAKE_SIGNAL_FILENAME = '.handshake.seq';
export const HANDSHAKE_EVENT_NAME = 'handshake';

export const handshakeEmitter = new EventEmitter();
handshakeEmitter.setMaxListeners(50);

let seqCounter = 0;
const activeWatchers = new Set();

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
    return err ? '' : '';
  }
}

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return true;
  } catch (err) {
    return !err;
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
      void err;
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

/**
 * Subscribe to both in-process `EventEmitter` events and data-directory `.handshake.seq` changes.
 */
export function watchHandshakeSignals({
  dataDir = '',
  db = null,
  env = process.env,
  onSignal,
  fsWatchFn = fs.watch,
} = {}) {
  const dir = resolveHandshakeDataDir({ dataDir, db, env });
  let closed = false;
  let watcher = null;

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
    if (!watcher) return;
    const target = watcher;
    watcher = null;
    activeWatchers.delete(target);
    try {
      target.close();
    } catch (err) {
      return Boolean(err);
    }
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
      void err;
    }
  }

  const close = () => {
    if (closed) return;
    closed = true;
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
