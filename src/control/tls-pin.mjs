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
 * Prepare validated HTTPS request options, serialized body buffer, and pinned TLS agent.
 */
function preparePinnedRequest({
  url,
  expectedPubKeyFp,
  method = 'GET',
  path: reqPath = '',
  body,
  envelope,
  headers = {},
  callerName = 'pinnedHttpsRequest',
  signal = null,
}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || ''));
  } catch {
    throw new Error(`Invalid Control URL: ${String(url || '')}`);
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error(`${callerName} requires https:// URL, got "${parsedUrl.protocol}"`);
  }

  const expectedFpHex = normalizePubKeyFp(expectedPubKeyFp);
  const targetPath = reqPath || `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;
  const canonicalPath = buildCanonicalPath(targetPath);

  let bodyBuf = null;
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) bodyBuf = body;
    else if (typeof body === 'string') bodyBuf = Buffer.from(body, 'utf8');
    else bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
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
  const internalAc = new AbortController();
  const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
  agent.createConnection = (connOpts, cb) =>
    createConnection({ ...connOpts, expectedPubKeyFp: expectedFpHex, signal: internalAc.signal }, cb);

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

  if (signal?.aborted) {
    agent.destroy();
    const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Request aborted'));
    throw reason;
  }

  return { reqOpts, bodyBuf, agent, internalAc };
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
  signal = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const effectiveTimeout = Number(timeoutMs);
    if (!Number.isFinite(effectiveTimeout) || effectiveTimeout <= 0) {
      reject(new Error('timeoutMs must be a positive number'));
      return;
    }

    let prepared;
    try {
      prepared = preparePinnedRequest({
        url,
        expectedPubKeyFp,
        method,
        path: reqPath,
        body,
        envelope,
        headers,
        callerName: 'pinnedHttpsRequest',
        signal,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const { reqOpts, bodyBuf, agent, internalAc } = prepared;
    let settled = false;
    let req = null;

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      agent.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      agent.destroy();
      resolve(result);
    };

    function onExternalAbort() {
      const reason =
        signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || 'Request aborted'));
      internalAc.abort(reason);
      if (req && !req.destroyed) {
        req.destroy(reason);
      }
      finishReject(reason);
    }

    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const timer = setTimeout(() => {
      const err = new Error(`pinnedHttpsRequest timed out after ${effectiveTimeout}ms`);
      internalAc.abort(err);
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
    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}

/**
 * Open a streaming HTTPS request (e.g. SSE) pinned to `expectedPubKeyFp` with TLS session reuse disabled.
 * Resolves with `{ status, headers, stream, destroy }` once response headers arrive.
 */
export function pinnedHttpsStreamRequest({
  url,
  expectedPubKeyFp,
  method = 'GET',
  path: reqPath = '',
  body,
  envelope,
  timeoutMs = DEFAULT_PINNED_REQUEST_TIMEOUT_MS,
  headers = {},
  signal = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const effectiveTimeout = Number(timeoutMs);
    if (!Number.isFinite(effectiveTimeout) || effectiveTimeout <= 0) {
      reject(new Error('timeoutMs must be a positive number'));
      return;
    }

    let prepared;
    try {
      prepared = preparePinnedRequest({
        url,
        expectedPubKeyFp,
        method,
        path: reqPath,
        body,
        envelope,
        headers,
        callerName: 'pinnedHttpsStreamRequest',
        signal,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const { reqOpts, bodyBuf, agent, internalAc } = prepared;
    let settled = false;
    let destroyed = false;
    let req = null;
    let resRef = null;
    const swallowLateError = () => {};

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      cleanupSignal();
      if (resRef && !resRef.destroyed) resRef.destroy();
      if (req && !req.destroyed) req.destroy();
      agent.destroy();
    };

    const failBeforeHeaders = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      agent.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    function onExternalAbort() {
      const reason =
        signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || 'Stream aborted'));
      internalAc.abort(reason);
      if (!settled) {
        if (req && !req.destroyed) req.destroy(reason);
        failBeforeHeaders(reason);
        return;
      }
      destroy();
    }

    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const timer = setTimeout(() => {
      const err = new Error(`pinnedHttpsStreamRequest timed out after ${effectiveTimeout}ms`);
      internalAc.abort(err);
      if (req && !req.destroyed) req.destroy(err);
      failBeforeHeaders(err);
    }, effectiveTimeout);
    timer.unref?.();

    req = https.request(reqOpts, (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resRef = res;
      req.removeListener('error', failBeforeHeaders);
      req.on('error', swallowLateError);
      res.once('close', () => {
        cleanupSignal();
        agent.destroy();
      });
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        stream: res,
        destroy,
      });
    });

    req.on('error', failBeforeHeaders);
    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}
