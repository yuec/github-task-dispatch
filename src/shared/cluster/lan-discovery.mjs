import crypto from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';

export const SCOPE_HASH_HEX_LEN = 16;
export const DEFAULT_LAN_DISCOVERY_PORT = 49888;
export const DEFAULT_MULTICAST_GROUP = '239.255.77.22';
export const DEFAULT_BEACON_MTU_BYTES = 1200;
export const DEFAULT_BROADCAST_INTERVAL_MS = 5_000;
export const DEFAULT_UNREACHABLE_THRESHOLD_MS = 30_000;

const MAX_ONLINE_HOST_IDS = 12;
const CLUSTER_SALT_RE = /^[0-9a-f]{64}$/;
const PUB_KEY_FP_RE = /^[0-9a-f]{64}$/;
const SCOPE_HASH_RE = /^[0-9a-f]{16}$/;
const INTERFACE_ERR_CODES = new Set(['EPERM', 'EACCES', 'ENETUNREACH']);

function isValidIpv4Literal(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function isValidIpv6Literal(raw) {
  if (typeof raw !== 'string' || !raw || !raw.includes(':')) return false;
  if (/[^0-9a-fA-F:.]/.test(raw)) return false;
  const doubleColonParts = raw.split('::');
  if (doubleColonParts.length > 2) return false;

  const parseGroups = (segment, allowTrailingV4) => {
    if (!segment) return 0;
    const items = segment.split(':');
    let count = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (allowTrailingV4 && i === items.length - 1 && item.includes('.')) {
        if (!isValidIpv4Literal(item)) return -1;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(item)) {
        count += 1;
      } else {
        return -1;
      }
    }
    return count;
  };

  if (doubleColonParts.length === 1) {
    return parseGroups(doubleColonParts[0], true) === 8;
  }
  const left = parseGroups(doubleColonParts[0], false);
  const right = parseGroups(doubleColonParts[1], true);
  if (left < 0 || right < 0) return false;
  return left + right < 8;
}

function validateSourceIpAddress(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') return '';
  if (isValidIpv4Literal(trimmed)) return trimmed;
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx > 0) {
    const addrPart = trimmed.slice(0, zoneIdx);
    const zonePart = trimmed.slice(zoneIdx + 1);
    if (/^[a-zA-Z0-9_.-]+$/.test(zonePart) && isValidIpv6Literal(addrPart)) {
      return trimmed;
    }
    return '';
  }
  return isValidIpv6Literal(trimmed) ? trimmed : '';
}

function ipv4ToInt(addr) {
  const parts = addr.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

function intToIpv4(num) {
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join('.');
}

function computeDirectedBroadcast(address, netmask) {
  if (!isValidIpv4Literal(address) || !isValidIpv4Literal(netmask)) return '';
  const addrInt = ipv4ToInt(address);
  const maskInt = ipv4ToInt(netmask);
  if (maskInt === 0xffffffff) return '';
  const broadcastInt = (addrInt | (~maskInt >>> 0)) >>> 0;
  const result = intToIpv4(broadcastInt);
  return result === address ? '' : result;
}

function normalizeUniqueStrings(arr, maxLen = 128) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const val = item.trim();
    if (!val || val.length > maxLen || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function isValidClusterSalt(clusterSalt) {
  return typeof clusterSalt === 'string' && CLUSTER_SALT_RE.test(clusterSalt);
}

export function computeScopeHash(clusterSalt, scopeKey) {
  if (!isValidClusterSalt(clusterSalt)) {
    throw new Error('Invalid clusterSalt: expected 64-character lowercase hex');
  }
  return crypto
    .createHmac('sha256', Buffer.from(clusterSalt, 'hex'))
    .update(String(scopeKey))
    .digest('hex')
    .slice(0, SCOPE_HASH_HEX_LEN);
}

function computeScopeHashes(clusterSalt, scopeKeys) {
  if (!isValidClusterSalt(clusterSalt) || !Array.isArray(scopeKeys)) return null;
  const out = [];
  const seen = new Set();
  const key = Buffer.from(clusterSalt, 'hex');
  for (const rawKey of scopeKeys) {
    if (typeof rawKey !== 'string') continue;
    const clean = rawKey.trim();
    if (!clean) continue;
    const digest = crypto.createHmac('sha256', key).update(clean).digest('hex').slice(0, SCOPE_HASH_HEX_LEN);
    if (seen.has(digest)) continue;
    seen.add(digest);
    out.push(digest);
  }
  return out;
}

/**
 * Build a strictly allow-listed, plaintext-free UDP discovery beacon payload
 * capped at <= 1200 bytes to avoid IP fragmentation.
 */
export function buildBeaconPayload(input = {}, { maxBytes = DEFAULT_BEACON_MTU_BYTES } = {}) {
  const allHostIds = normalizeUniqueStrings(input.onlineHostIds, 64);
  const cappedHosts = allHostIds.slice(0, MAX_ONLINE_HOST_IDS);

  const rawSaltEpoch = Number(input.saltEpoch ?? 0);
  const saltEpoch = Number.isInteger(rawSaltEpoch) && rawSaltEpoch >= 0 ? rawSaltEpoch : 0;
  const rawControlEpoch = Number(input.controlEpoch ?? 0);
  const controlEpoch = Number.isInteger(rawControlEpoch) && rawControlEpoch >= 0 ? rawControlEpoch : 0;
  const rawHttpsPort = Number(input.httpsPort ?? 0);
  const httpsPort = Number.isInteger(rawHttpsPort) && rawHttpsPort >= 0 && rawHttpsPort <= 65535 ? rawHttpsPort : 0;

  const allHashes = computeScopeHashes(input.clusterSalt, input.scopeKeys);
  const hasScopeHashes = Array.isArray(allHashes);
  const hashes = hasScopeHashes ? [...allHashes] : [];
  let hostIds = [...cappedHosts];

  const assemble = () => {
    const obj = {
      proto: 1,
      nodeId: String(input.nodeId || '').trim(),
      pubKeyFp: String(input.pubKeyFp || '').trim(),
      centerNodeId: String(input.centerNodeId || '').trim(),
      controlEpoch,
      instanceBootId: String(input.instanceBootId || '').trim(),
      httpsPort,
      onlineHostIds: hostIds,
    };
    if (hasScopeHashes) {
      obj.scopeHashes = {
        saltEpoch,
        hashes,
      };
      if (hashes.length < allHashes.length) {
        obj.scopeHashesTruncated = true;
      }
    }
    return obj;
  };

  let payload = assemble();
  const byteSize = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8');

  if (byteSize(payload) > maxBytes) {
    if (hasScopeHashes && allHashes.length > 0) {
      // Reserve enough room for at least some scopeHashes when onlineHostIds is dense
      while (hostIds.length > 1 && byteSize(payload) > maxBytes && hashes.length > 0) {
        const minTargetHosts = Math.min(hostIds.length, 4);
        if (hostIds.length <= minTargetHosts) break;
        hostIds.pop();
        payload = assemble();
      }
      while (hashes.length > 1 && byteSize(payload) > maxBytes) {
        hashes.pop();
        payload = assemble();
      }
      while (hostIds.length > 0 && byteSize(payload) > maxBytes) {
        hostIds.pop();
        payload = assemble();
      }
      while (hashes.length > 0 && byteSize(payload) > maxBytes) {
        hashes.pop();
        payload = assemble();
      }
    } else {
      while (hostIds.length > 0 && byteSize(payload) > maxBytes) {
        hostIds.pop();
        payload = assemble();
      }
    }
  }

  return payload;
}

/**
 * Decode and fail-closed validate an incoming UDP discovery beacon.
 * Authoritative peer IP is taken strictly from `rinfo.address`; any self-reported
 * host/ip/address/url fields inside the JSON payload are ignored.
 */
export function parseBeaconPacket(raw, rinfo) {
  const sourceAddress = validateSourceIpAddress(rinfo?.address);
  if (!sourceAddress) return null;

  let buf;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (raw instanceof Uint8Array) {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (typeof raw === 'string') {
    buf = Buffer.from(raw, 'utf8');
  } else {
    return null;
  }

  if (buf.byteLength === 0 || buf.byteLength > DEFAULT_BEACON_MTU_BYTES) {
    return null;
  }

  let obj;
  try {
    obj = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  if (obj.proto !== 1) return null;

  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  const pubKeyFp = typeof obj.pubKeyFp === 'string' ? obj.pubKeyFp.trim() : '';
  const centerNodeId = typeof obj.centerNodeId === 'string' ? obj.centerNodeId.trim() : '';
  const instanceBootId = typeof obj.instanceBootId === 'string' ? obj.instanceBootId.trim() : '';
  if (!nodeId || nodeId.length > 128) return null;
  if (!PUB_KEY_FP_RE.test(pubKeyFp)) return null;
  if (!centerNodeId || centerNodeId.length > 128) return null;
  if (!instanceBootId || instanceBootId.length > 128) return null;
  if (!Number.isInteger(obj.controlEpoch) || obj.controlEpoch < 0) return null;
  if (!Number.isInteger(obj.httpsPort) || obj.httpsPort < 1 || obj.httpsPort > 65535) return null;

  const onlineHostIds = normalizeUniqueStrings(obj.onlineHostIds, 64);

  let scopeHashes = null;
  if (obj.scopeHashes && typeof obj.scopeHashes === 'object' && !Array.isArray(obj.scopeHashes)) {
    const se = Number(obj.scopeHashes.saltEpoch);
    if (Number.isInteger(se) && se >= 0 && Array.isArray(obj.scopeHashes.hashes)) {
      const cleanHashes = [];
      const seen = new Set();
      for (const h of obj.scopeHashes.hashes) {
        if (typeof h === 'string' && SCOPE_HASH_RE.test(h) && !seen.has(h)) {
          seen.add(h);
          cleanHashes.push(h);
        }
      }
      scopeHashes = {
        saltEpoch: se,
        hashes: cleanHashes,
      };
    }
  }

  return {
    proto: 1,
    nodeId,
    pubKeyFp,
    centerNodeId,
    controlEpoch: obj.controlEpoch,
    instanceBootId,
    httpsPort: obj.httpsPort,
    address: sourceAddress,
    rinfoPort: Number.isInteger(rinfo?.port) && rinfo.port > 0 && rinfo.port <= 65535 ? rinfo.port : 0,
    onlineHostIds,
    ...(scopeHashes ? { scopeHashes } : {}),
    ...(obj.scopeHashesTruncated === true ? { scopeHashesTruncated: true } : {}),
  };
}

function buildInterfaceGuidance(code, ifaceName) {
  const ifaceLabel = ifaceName ? `网卡 ${ifaceName}` : '本地或局域网网卡';
  return `${ifaceLabel} 遇到 ${code}：请检查 macOS Sequoia「本地网络」(Local Network) 隐私权限、VPN 虚拟路由接管或 Wi-Fi AP 客户端隔离；如持续受阻，请改用手动 Control HTTPS URL 直连。`;
}

function collectIpv4Targets(listInterfacesFn) {
  const rawIfaces = (typeof listInterfacesFn === 'function' ? listInterfacesFn() : os.networkInterfaces()) || {};
  const loopbackAddrs = [];
  const lanIfaces = [];

  for (const [ifaceName, entries] of Object.entries(rawIfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || (entry.family !== 'IPv4' && entry.family !== 4)) continue;
      if (!isValidIpv4Literal(entry.address)) continue;
      if (entry.internal) {
        if (!loopbackAddrs.some((x) => x.address === entry.address)) {
          loopbackAddrs.push({ iface: ifaceName, address: entry.address, netmask: entry.netmask || '255.0.0.0' });
        }
      } else {
        lanIfaces.push({
          iface: ifaceName,
          address: entry.address,
          netmask: entry.netmask || '255.255.255.0',
          broadcast: computeDirectedBroadcast(entry.address, entry.netmask || '255.255.255.0'),
        });
      }
    }
  }
  return { loopbackAddrs, lanIfaces };
}

function sendUdpBuffer(sock, buf, port, address) {
  return new Promise((resolve) => {
    try {
      sock.send(buf, port, address, (err) => {
        resolve(err || null);
      });
    } catch (err) {
      resolve(err);
    }
  });
}

function closeUdpSocket(sock) {
  return new Promise((resolve) => {
    if (!sock) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      if (typeof sock.close === 'function') {
        sock.close(finish);
      } else {
        finish();
      }
    } catch {
      finish();
    }
  });
}

/**
 * Create a unified LAN + loopback `node:dgram` discovery broadcaster and listener
 * with per-interface error isolation and structured network diagnostics.
 */
export function createLanDiscovery(opts = {}) {
  const port = Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535
    ? opts.port
    : DEFAULT_LAN_DISCOVERY_PORT;
  const multicastGroup = String(opts.multicastGroup || DEFAULT_MULTICAST_GROUP).trim() || DEFAULT_MULTICAST_GROUP;
  const broadcastIntervalMs =
    opts.broadcastIntervalMs === undefined ? DEFAULT_BROADCAST_INTERVAL_MS : Number(opts.broadcastIntervalMs);
  const unreachableThresholdMs =
    Number.isFinite(Number(opts.unreachableThresholdMs)) && Number(opts.unreachableThresholdMs) > 0
      ? Number(opts.unreachableThresholdMs)
      : DEFAULT_UNREACHABLE_THRESHOLD_MS;

  const listInterfacesFn = typeof opts.listInterfacesFn === 'function' ? opts.listInterfacesFn : os.networkInterfaces;
  const createSocketFn =
    typeof opts.createSocketFn === 'function' ? opts.createSocketFn : (sockOpts) => dgram.createSocket(sockOpts);
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const getBeaconSnapshot = typeof opts.getBeaconSnapshot === 'function' ? opts.getBeaconSnapshot : null;
  const getPairedPeerIdsFn = typeof opts.getPairedPeerIdsFn === 'function' ? opts.getPairedPeerIdsFn : null;
  const onBeacon = typeof opts.onBeacon === 'function' ? opts.onBeacon : null;
  const onDiagnostic = typeof opts.onDiagnostic === 'function' ? opts.onDiagnostic : null;

  const peers = new Map();
  const diagnostics = new Map();
  const lastSeenByPeerId = new Map();

  let socket = null;
  let boundPort = port;
  let intervalTimer = null;
  let started = false;
  let startedAtMs = 0;
  let startPromise = null;
  let stopPromise = null;
  let lifecycleEpoch = 0;

  function recordDiagnostic(key, diag) {
    const entry = {
      ...diag,
      tsMs: nowFn(),
    };
    diagnostics.set(key, entry);
    if (onDiagnostic) {
      try {
        onDiagnostic(entry);
      } catch (err) {
        console.error('[lan-discovery] onDiagnostic listener failed:', err?.message || err);
      }
    }
    return entry;
  }

  function recordInterfaceError(err, ifaceName) {
    const code = String(err?.code || err?.name || 'UDP_ERROR');
    return recordDiagnostic(`iface:${ifaceName || 'unknown'}:${code}`, {
      code,
      iface: ifaceName || 'unknown',
      family: 'IPv4',
      message: String(err?.message || code),
      guidance: buildInterfaceGuidance(code, ifaceName),
    });
  }

  function evaluateIncomingBeacon(raw, rinfo) {
    const parsed = parseBeaconPacket(raw, rinfo);
    if (!parsed) return;
    if (
      parsed.nodeId === String(opts.nodeId || '').trim() &&
      parsed.instanceBootId === String(opts.instanceBootId || '').trim()
    ) {
      return;
    }

    const now = nowFn();
    lastSeenByPeerId.set(parsed.nodeId, now);
    diagnostics.delete(`unreachable:${parsed.nodeId}`);

    const snapshot = getBeaconSnapshot ? getBeaconSnapshot() || {} : {};
    const localSalt = snapshot.clusterSalt;
    const localSaltEpoch = Number(snapshot.saltEpoch ?? opts.saltEpoch ?? 0);
    let matchedScopeHashes = [];

    if (isValidClusterSalt(localSalt) && parsed.scopeHashes) {
      if (parsed.scopeHashes.saltEpoch !== localSaltEpoch) {
        recordDiagnostic(`salt_epoch_mismatch:${parsed.nodeId}`, {
          code: 'salt_epoch_mismatch',
          iface: '',
          family: 'IPv4',
          peerNodeId: parsed.nodeId,
          remoteSaltEpoch: parsed.scopeHashes.saltEpoch,
          localSaltEpoch,
          guidance:
            '检测到远端信标 saltEpoch 与本地不一致，已忽略过期 scopeHashes；请通过已签名 HTTPS 控制通道同步刷新 clusterSalt。',
        });
      } else {
        diagnostics.delete(`salt_epoch_mismatch:${parsed.nodeId}`);
        const localHashes = computeScopeHashes(localSalt, snapshot.scopeKeys || []);
        const localSet = new Set(localHashes || []);
        matchedScopeHashes = parsed.scopeHashes.hashes.filter((h) => localSet.has(h));
      }
    }

    const peerRecord = {
      ...parsed,
      matchedScopeHashes,
      lastSeenAt: now,
    };
    peers.set(parsed.nodeId, peerRecord);

    if (onBeacon) {
      try {
        onBeacon(peerRecord);
      } catch (err) {
        console.error('[lan-discovery] onBeacon listener failed:', err?.message || err);
      }
    }
  }

  function checkOneWayUnreachable() {
    if (!getPairedPeerIdsFn || !started) return;
    const pairedIds = normalizeUniqueStrings(getPairedPeerIdsFn(), 128);
    const localNodeId = String(opts.nodeId || '').trim();
    const now = nowFn();

    for (const peerId of pairedIds) {
      if (peerId === localNodeId) continue;
      const lastSeen = lastSeenByPeerId.has(peerId) ? lastSeenByPeerId.get(peerId) : startedAtMs;
      const silentMs = now - lastSeen;
      if (silentMs > unreachableThresholdMs) {
        recordDiagnostic(`unreachable:${peerId}`, {
          code: 'ONE_WAY_UNREACHABLE',
          iface: '',
          family: 'IPv4',
          peerNodeId: peerId,
          silentMs,
          guidance: `已配对节点 ${peerId} 长期单向不可达（超过 ${unreachableThresholdMs}ms 未收到信标）；请排查 macOS Sequoia 本地网络权限、VPN 路由或 Wi-Fi AP 客户端隔离，或改用手动 Control HTTPS URL 直连。`,
        });
      }
    }
  }

  async function bindSocketWithLoopbackFallback(sock, listenPort) {
    const attemptBind = (bindHost) =>
      new Promise((resolve, reject) => {
        let settled = false;
        const onError = (err) => {
          if (settled) return;
          settled = true;
          sock.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          if (settled) return;
          settled = true;
          sock.off('error', onError);
          resolve();
        };
        sock.once('error', onError);
        sock.once('listening', onListening);
        try {
          sock.bind(listenPort, bindHost, onListening);
        } catch (err) {
          onError(err);
        }
      });

    try {
      await attemptBind('0.0.0.0');
      return '0.0.0.0';
    } catch (err) {
      const code = String(err?.code || '');
      if (!INTERFACE_ERR_CODES.has(code)) {
        throw err;
      }
      recordInterfaceError(err, '0.0.0.0');
      await attemptBind('127.0.0.1');
      return '127.0.0.1';
    }
  }

  async function start() {
    if (started) return { port: boundPort };
    if (startPromise) return startPromise;
    if (stopPromise) {
      await stopPromise;
    }

    const myEpoch = ++lifecycleEpoch;
    startPromise = (async () => {
      startedAtMs = nowFn();

      const sock = createSocketFn({ type: 'udp4', reuseAddr: true });
      sock.on('message', (raw, rinfo) => {
        evaluateIncomingBeacon(raw, rinfo);
      });
      try {
        await bindSocketWithLoopbackFallback(sock, port);
      } catch (err) {
        await closeUdpSocket(sock);
        throw err;
      }

      if (myEpoch !== lifecycleEpoch) {
        await closeUdpSocket(sock);
        return { port: boundPort };
      }

      sock.on('error', (err) => {
        recordInterfaceError(err, 'udp4');
      });

      try {
        const addr = sock.address?.();
        if (addr && Number.isInteger(addr.port) && addr.port > 0) {
          boundPort = addr.port;
        }
      } catch (err) {
        recordInterfaceError(err, 'udp4');
      }

      try {
        sock.setMulticastLoopback?.(true);
      } catch (err) {
        recordInterfaceError(err, 'loopback');
      }
      try {
        sock.setBroadcast?.(true);
      } catch (err) {
        recordInterfaceError(err, 'broadcast');
      }
      sock.unref?.();

      const { loopbackAddrs, lanIfaces } = collectIpv4Targets(listInterfacesFn);
      for (const item of [...loopbackAddrs, ...lanIfaces]) {
        try {
          sock.addMembership?.(multicastGroup, item.address);
        } catch (err) {
          recordInterfaceError(err, item.iface);
        }
      }

      socket = sock;
      started = true;

      if (Number.isFinite(broadcastIntervalMs) && broadcastIntervalMs > 0) {
        intervalTimer = setInterval(() => {
          announceNow().catch((err) => {
            console.error('[lan-discovery] periodic announce failed:', err?.message || err);
          });
        }, broadcastIntervalMs);
        intervalTimer.unref?.();
      }

      return { port: boundPort };
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function announceNow() {
    if (!started || !socket) return false;

    const snapshot = getBeaconSnapshot ? getBeaconSnapshot() || {} : {};
    const payload = buildBeaconPayload({
      nodeId: opts.nodeId,
      pubKeyFp: opts.pubKeyFp,
      centerNodeId: snapshot.centerNodeId ?? opts.centerNodeId,
      controlEpoch: snapshot.controlEpoch ?? opts.controlEpoch,
      instanceBootId: opts.instanceBootId,
      httpsPort: snapshot.httpsPort ?? opts.httpsPort,
      onlineHostIds: snapshot.onlineHostIds ?? opts.onlineHostIds,
      scopeKeys: snapshot.scopeKeys ?? opts.scopeKeys,
      clusterSalt: snapshot.clusterSalt ?? opts.clusterSalt,
      saltEpoch: snapshot.saltEpoch ?? opts.saltEpoch,
    });
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    const targetPort = port || boundPort;
    const { loopbackAddrs, lanIfaces } = collectIpv4Targets(listInterfacesFn);

    const loopbackTarget = loopbackAddrs[0]?.address || '127.0.0.1';
    const loErr = await sendUdpBuffer(socket, buf, targetPort, loopbackTarget);
    if (loErr) {
      recordInterfaceError(loErr, loopbackAddrs[0]?.iface || 'lo0');
    }

    const multicastIfaces = [...loopbackAddrs, ...lanIfaces];
    if (multicastIfaces.length > 0) {
      for (const item of multicastIfaces) {
        let multicastIfaceReady = true;
        try {
          socket.setMulticastInterface?.(item.address);
        } catch (err) {
          multicastIfaceReady = false;
          recordInterfaceError(err, item.iface);
        }
        if (multicastIfaceReady) {
          const mErr = await sendUdpBuffer(socket, buf, targetPort, multicastGroup);
          if (mErr) {
            recordInterfaceError(mErr, item.iface);
          }
        }
        if (item.broadcast) {
          const bErr = await sendUdpBuffer(socket, buf, targetPort, item.broadcast);
          if (bErr) {
            recordInterfaceError(bErr, item.iface);
          }
        }
      }
    } else {
      const mErr = await sendUdpBuffer(socket, buf, targetPort, multicastGroup);
      if (mErr && INTERFACE_ERR_CODES.has(String(mErr?.code || ''))) {
        recordInterfaceError(mErr, 'multicast');
      }
    }

    checkOneWayUnreachable();
    return true;
  }

  async function stop() {
    if (stopPromise) {
      return stopPromise;
    }
    lifecycleEpoch += 1;
    stopPromise = (async () => {
      if (startPromise) {
        await startPromise.catch((err) => {
          console.error('[lan-discovery] pending start failed during stop:', err?.message || err);
        });
      }
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
      const sockToClose = socket;
      socket = null;
      started = false;
      await closeUdpSocket(sockToClose);
    })();
    try {
      return await stopPromise;
    } finally {
      stopPromise = null;
    }
  }

  return {
    start,
    stop,
    announceNow,
    getPeers: () => [...peers.values()].map((p) => ({ ...p })),
    getDiagnostics: () => [...diagnostics.values()].map((d) => ({ ...d })),
  };
}
