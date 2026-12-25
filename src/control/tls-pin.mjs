import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { buildCanonicalPath } from '../shared/cluster/envelope.mjs';

export const CONTROL_ENVELOPE_HEADER = 'x-gtd-envelope';
export const DEFAULT_PINNED_REQUEST_TIMEOUT_MS = 15_000;

function normalizePubKeyFp(fp) {
  const norm = String(fp || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(norm)) {
    throw new Error('expectedPubKeyFp must be a 64-character lowercase hex SHA-256 fingerprint');
  }
  return norm;
}

function stripIpv6Brackets(host) {
  const clean = String(host || '').trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    return clean.slice(1, -1);
  }
  return clean;
}

/**
 * Async callback-style TLS connector that disables TLS session caching and
 * verifies the peer X.509 Ed25519 SPKI SHA-256 fingerprint inside `secureConnect`
 * before handing the socket back to `cb(err, socket)`.
 * Guarantees 0 application-layer bytes are sent to an unpinned/rogue server.
 */
export function createConnection(opts, cb) {
  if (typeof cb !== 'function') {
    throw new TypeError('createConnection(opts, cb) requires a callback function');
  }

  let expectedFpHex;
  try {
    expectedFpHex = normalizePubKeyFp(opts?.expectedPubKeyFp);
  } catch (err) {
    queueMicrotask(() => cb(err));
    return undefined;
  }

  const signal = opts?.signal;
  if (signal?.aborted) {
    const reason =
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'TLS connection aborted'));
    queueMicrotask(() => cb(reason));
    return undefined;
  }

  const tlsOpts = { ...(opts || {}) };
  delete tlsOpts.expectedPubKeyFp;
  delete tlsOpts.signal;
  tlsOpts.rejectUnauthorized = false;
  tlsOpts.maxCachedSessions = 0;

  const cleanHost = stripIpv6Brackets(tlsOpts.host);
  if (cleanHost) {
    tlsOpts.host = cleanHost;
  }
  if (!tlsOpts.servername || net.isIP(cleanHost) !== 0) {
    delete tlsOpts.servername;
  }

  const socket = tls.connect(tlsOpts);
  let settled = false;
  const swallowLateError = () => {};

  const cleanup = () => {
    socket.removeListener('secureConnect', onSecureConnect);
    socket.removeListener('error', onError);
    socket.removeListener('close', onClose);
    socket.removeListener('timeout', onTimeout);
    signal?.removeEventListener('abort', onAbort);
  };

  const fail = (err) => {
    if (settled) return;
    settled = true;
    cleanup();
    // Keep a no-op error listener so destroying an unhanded socket never raises an uncaught error event.
    socket.on('error', swallowLateError);
    if (!socket.destroyed) {
      socket.destroy(err);
    }
    cb(err);
  };

  function onSecureConnect() {
    let verifiedOk = false;
    try {
      // Read raw DER via getPeerCertificate(true) first because getPeerX509Certificate()
      // can consume the cached peer cert handle in Node 24 on the first call.
      const peer = typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate(true) : null;
      const cert = peer?.raw
        ? new crypto.X509Certificate(peer.raw)
        : typeof socket.getPeerX509Certificate === 'function'
          ? socket.getPeerX509Certificate()
          : null;
      if (!cert || !cert.publicKey) {
        throw new Error('TLS pin failed: peer did not present an X.509 certificate');
      }
      if (cert.publicKey.asymmetricKeyType !== 'ed25519') {
        throw new Error(
          `TLS pin failed: unsupported key type "${cert.publicKey.asymmetricKeyType || 'unknown'}", expected ed25519`
        );
      }

      const spkiDer = cert.publicKey.export({ type: 'spki', format: 'der' });
      const actualFpBuf = crypto.createHash('sha256').update(spkiDer).digest();
      const expectedFpBuf = Buffer.from(expectedFpHex, 'hex');
      if (actualFpBuf.length !== expectedFpBuf.length || !crypto.timingSafeEqual(actualFpBuf, expectedFpBuf)) {
        throw new Error(
          `TLS pubKeyFp pin mismatch: expected ${expectedFpHex}, got ${actualFpBuf.toString('hex')}`
        );
      }

      verifiedOk = true;
    } catch (err) {
      fail(err);
    }

    if (!verifiedOk || settled) return;
    settled = true;
    cleanup();
    cb(null, socket);
  }

  function onError(err) {
    fail(err instanceof Error ? err : new Error(String(err)));
  }

  function onClose() {
    if (!settled) {
      fail(new Error('TLS pin failed: socket closed before secureConnect'));
    }
  }

  function onTimeout() {
    fail(new Error('TLS pin failed: socket timed out before secureConnect'));
  }

  function onAbort() {
    const reason =
      signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || 'TLS connection aborted'));
    fail(reason);
  }

  socket.on('secureConnect', onSecureConnect);
  socket.on('error', onError);
  socket.on('close', onClose);
  socket.on('timeout', onTimeout);
  signal?.addEventListener('abort', onAbort, { once: true });
  return undefined;
}

/**
 * Send an HTTPS request pinned to `expectedPubKeyFp` with TLS session reuse disabled.
 * Rejects non-HTTPS URLs immediately and preserves raw Buffer payloads verbatim.
 */
export function pinnedHttpsRequest({
  url,
  expectedPubKeyFp,
  method = 'GET',
  path: reqPath = '',
  body,
  envelope,
  timeoutMs = DEFAULT_PINNED_REQUEST_TIMEOUT_MS,
  headers = {},
} = {}) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(String(url || ''));
    } catch {
      reject(new Error(`Invalid Control URL: ${String(url || '')}`));
      return;
    }

    if (parsedUrl.protocol !== 'https:') {
      reject(new Error(`pinnedHttpsRequest requires https:// URL, got "${parsedUrl.protocol}"`));
      return;
    }

    let expectedFpHex;
    try {
      expectedFpHex = normalizePubKeyFp(expectedPubKeyFp);
    } catch (err) {
      reject(err);
      return;
    }

    let canonicalPath;
    try {
      const targetPath = reqPath || `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;
      canonicalPath = buildCanonicalPath(targetPath);
    } catch (err) {
      reject(err);
      return;
    }

    const effectiveTimeout = Number(timeoutMs);
    if (!Number.isFinite(effectiveTimeout) || effectiveTimeout <= 0) {
      reject(new Error('timeoutMs must be a positive number'));
      return;
    }

    let bodyBuf = null;
    if (body !== undefined && body !== null) {
      if (Buffer.isBuffer(body)) {
        bodyBuf = body;
      } else if (typeof body === 'string') {
        bodyBuf = Buffer.from(body, 'utf8');
      } else {
        bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
      }
    }

    const reqHeaders = { ...headers, Connection: 'close' };
    if (bodyBuf !== null) {
      if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }
    if (envelope !== undefined && envelope !== null) {
      reqHeaders[CONTROL_ENVELOPE_HEADER] = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
    }

    const connectHost = stripIpv6Brackets(parsedUrl.hostname);
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    const upperMethod = String(method || 'GET').toUpperCase();

    const abortController = new AbortController();
    const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
    agent.createConnection = (connOpts, cb) =>
      createConnection({ ...connOpts, expectedPubKeyFp: expectedFpHex, signal: abortController.signal }, cb);

    const reqOpts = {
      protocol: 'https:',
      host: connectHost,
      port,
      method: upperMethod,
      path: canonicalPath,
      headers: reqHeaders,
      agent,
    };
    if (net.isIP(connectHost) === 0) {
      reqOpts.servername = connectHost;
    }

    let settled = false;
    let req = null;

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      agent.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      const err = new Error(`pinnedHttpsRequest timed out after ${effectiveTimeout}ms`);
      abortController.abort(err);
      if (req && !req.destroyed) {
        req.destroy(err);
      }
      finishReject(err);
    }, effectiveTimeout);
    timer.unref?.();

    req = https.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', finishReject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsedBody = null;
        if (text) {
          try {
            parsedBody = JSON.parse(text);
          } catch (err) {
            parsedBody = { __rawText: text, __parseError: String(err?.message || err) };
          }
        }
        finishResolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text,
          body: parsedBody,
        });
      });
    });

    req.on('error', finishReject);

    if (bodyBuf !== null) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}
