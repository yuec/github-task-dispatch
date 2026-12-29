import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  applyGlobalConfigPatch,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const urlFor = (rel) => pathToFileURL(path.join(WORKTREE_ROOT, rel)).href;

const LAN_DISCOVERY_PATH = path.join(WORKTREE_ROOT, 'src/shared/cluster/lan-discovery.mjs');
const DISCOVERY_CONFIG_PATH = path.join(WORKTREE_ROOT, 'src/shared/cluster/discovery-config.mjs');
const CONTROL_HOST_PATH = path.join(WORKTREE_ROOT, 'src/sidecar/control-host.mjs');

const LAN_DISCOVERY_URL = urlFor('src/shared/cluster/lan-discovery.mjs');
const DISCOVERY_CONFIG_URL = urlFor('src/shared/cluster/discovery-config.mjs');
const CONTROL_HOST_URL = urlFor('src/sidecar/control-host.mjs');

const MIDDLE_DOT = '\u00b7';
const TEST_MULTICAST_GROUP = '239.255.77.22';
const TEST_SALT_HEX = '0123456789abcdef'.repeat(4);
const TEST_PUB_KEY_FP = 'a1b2c3d4e5f60718'.repeat(4);
const ALLOWED_BEACON_KEYS = new Set([
  'proto',
  'nodeId',
  'pubKeyFp',
  'centerNodeId',
  'controlEpoch',
  'instanceBootId',
  'httpsPort',
  'onlineHostIds',
  'scopeHashes',
  'scopeHashesTruncated',
]);

function makeTmpDir(t, prefix = 'gtd-lan-disc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lineCount(relPath) {
  const raw = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function expectedScopeHash(saltHex, scopeKey) {
  return crypto
    .createHmac('sha256', Buffer.from(saltHex, 'hex'))
    .update(scopeKey)
    .digest('hex')
    .slice(0, 16);
}

function makeFakeSocket(record, opts = {}) {
  const sock = new EventEmitter();
  const entry = {
    type: opts.type, reuseAddr: opts.reuseAddr, bound: null,
    multicastLoopback: null, memberships: [], broadcastEnabled: false,
    sends: [], closed: false, socket: sock,
  };
  record.push(entry);

  sock.bind = (portOrOpts, addressOrCb, maybeCb) => {
    const isObj = typeof portOrOpts === 'object' && portOrOpts !== null;
    const port = Number(isObj ? portOrOpts.port ?? 0 : portOrOpts ?? 0);
    const address = isObj ? String(portOrOpts.address || '') : typeof addressOrCb === 'function' ? '' : String(addressOrCb || '');
    const cb = isObj ? (typeof addressOrCb === 'function' ? addressOrCb : maybeCb) : typeof addressOrCb === 'function' ? addressOrCb : maybeCb;
    const err = record.onBindError?.(address, port);
    if (err) {
      queueMicrotask(() => sock.emit('error', err));
      return sock;
    }
    entry.bound = { port: port || 49152 + record.length, address: address || '0.0.0.0' };
    if (typeof cb === 'function') queueMicrotask(cb);
    queueMicrotask(() => sock.emit('listening'));
    return sock;
  };
  sock.address = () => ({ address: entry.bound?.address || '0.0.0.0', family: 'IPv4', port: entry.bound?.port || 0 });
  sock.setMulticastLoopback = (flag) => { entry.multicastLoopback = Boolean(flag); };
  sock.setMulticastInterface = (addr) => { entry.multicastInterface = addr; };
  sock.setBroadcast = (flag) => { entry.broadcastEnabled = Boolean(flag); };
  sock.addMembership = (group, ifaceAddr) => {
    const err = record.onMembershipError?.(group, ifaceAddr);
    if (err) throw err;
    entry.memberships.push({ group, ifaceAddr });
  };
  sock.send = (msg, offsetOrPort, lenOrAddr, portOrCb, addrOrCb, maybeCb) => {
    const sixArg = typeof offsetOrPort === 'number' && typeof lenOrAddr === 'number' && typeof portOrCb === 'number';
    const buf = sixArg ? Buffer.from(msg).subarray(offsetOrPort, offsetOrPort + lenOrAddr) : Buffer.from(msg);
    const port = sixArg ? portOrCb : offsetOrPort;
    const addr = sixArg ? addrOrCb : lenOrAddr;
    const cb = sixArg ? maybeCb : portOrCb;
    const err = record.onSendError?.(addr, port, entry);
    if (err) {
      if (typeof cb === 'function') queueMicrotask(() => cb(err));
      else queueMicrotask(() => sock.emit('error', err));
      return;
    }
    entry.sends.push({ buf, port, addr });
    if (typeof cb === 'function') queueMicrotask(() => cb(null, buf.length));
  };
  sock.unref = () => sock;
  sock.close = (cb) => {
    entry.closed = true;
    if (typeof cb === 'function') queueMicrotask(cb);
    queueMicrotask(() => sock.emit('close'));
  };
  sock.emitPacket = (payload, rinfo) => {
    const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
    sock.emit('message', raw, rinfo);
  };
  return sock;
}

const rxSocket = (sockets) => (sockets.find((s) => s.socket.listenerCount('message') > 0) || sockets[0]).socket;

function makeErrno(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sampleBeacon(overrides = {}) {
  return {
    proto: 1,
    nodeId: 'node:1111222233334444',
    pubKeyFp: TEST_PUB_KEY_FP,
    centerNodeId: 'node:1111222233334444',
    controlEpoch: 2,
    instanceBootId: 'boot-abc-123',
    httpsPort: 9443,
    onlineHostIds: ['host-alpha'],
    ...overrides,
  };
}

function makeMockInterfaces() {
  return {
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.10.42', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en1: [{ address: '10.20.30.5', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
  };
}

function writeTestConfig(dir, { controlServer, controlClient } = {}) {
  const cfgPath = path.join(dir, 'config.json');
  const base = createDefaultConfig();
  const next = {
    ...base,
    ...(controlServer ? { controlServer } : {}),
    ...(controlClient ? { controlClient } : {}),
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return cfgPath;
}

test('lan-discovery: udp4 reuseAddr + multicast loopback, per-iface addMembership, subnet broadcast fallback, and rinfo.address authority', async (t) => {
  const mod = await import(LAN_DISCOVERY_URL);
  assert.equal(mod.SCOPE_HASH_HEX_LEN, 16);
  assert.equal(typeof mod.createLanDiscovery, 'function');
  assert.equal(typeof mod.parseBeaconPacket, 'function');

  const sockets = [];
  const discovered = [];
  const disc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49888,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: makeMockInterfaces,
    createSocketFn: (opts) => makeFakeSocket(sockets, opts),
    getBeaconSnapshot: () => ({
      onlineHostIds: ['host-alpha'],
      scopeKeys: ['github.com|default|acme/alpha'],
      clusterSalt: TEST_SALT_HEX,
      saltEpoch: 1,
    }),
    onBeacon: (peer) => discovered.push(peer),
  });
  t.after(async () => {
    await disc.stop();
  });

  await disc.start();
  await disc.announceNow();

  assert.ok(sockets.length >= 1, 'expected at least one udp4 socket');
  for (const s of sockets) {
    assert.equal(s.type, 'udp4');
    assert.equal(s.reuseAddr, true);
    assert.equal(s.multicastLoopback, true);
  }

  const allMemberships = sockets.flatMap((s) => s.memberships);
  const memberAddrs = new Set(allMemberships.map((m) => m.ifaceAddr));
  assert.ok(
    allMemberships.every((m) => m.group === TEST_MULTICAST_GROUP),
    'expected addMembership calls to target configured multicastGroup'
  );
  assert.ok(memberAddrs.has('192.168.10.42'), 'expected en0 multicast membership');
  assert.ok(memberAddrs.has('10.20.30.5'), 'expected en1 multicast membership');

  const allSends = sockets.flatMap((s) => s.sends);
  const sentAddrs = new Set(allSends.map((s) => s.addr));
  assert.ok(sentAddrs.has(TEST_MULTICAST_GROUP) || sentAddrs.has('127.0.0.1'));
  assert.ok(
    sentAddrs.has('192.168.10.255') && sentAddrs.has('10.20.31.255'),
    `expected directed IPv4 subnet broadcast fallback targets, got: ${[...sentAddrs].join(', ')}`
  );

  // Forged self-reported IP/host/url in JSON must NEVER override rinfo.address
  const forgedPayload = {
    ...sampleBeacon({ nodeId: 'node:9999aaaabbbbcccc', httpsPort: 9555 }),
    host: 'evil.example.com',
    ip: '1.2.3.4',
    address: '10.99.99.99',
    url: 'https://evil.example.com:443',
  };
  rxSocket(sockets).emitPacket(forgedPayload, { address: '192.168.10.77', family: 'IPv4', port: 49888 });
  // Invalid non-IP rinfo.address must be rejected fail-closed
  rxSocket(sockets).emitPacket(sampleBeacon({ nodeId: 'node:deadbeefdeadbeef' }), { address: 'attacker.example.com', family: 'IPv4', port: 49888 });

  const peers = disc.getPeers();
  assert.equal(peers.length, 1);
  assert.equal(peers[0].nodeId, 'node:9999aaaabbbbcccc');
  assert.equal(peers[0].address, '192.168.10.77');
  assert.equal(peers[0].httpsPort, 9555);
  assert.equal(peers[0].pubKeyFp, TEST_PUB_KEY_FP);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].address, '192.168.10.77');
  assert.equal(
    JSON.stringify(peers[0]).includes('evil.example.com'),
    false,
    'forged host/url must not leak into peer record'
  );
  assert.equal(
    JSON.stringify(peers[0]).includes('1.2.3.4'),
    false,
    'forged ip must not leak into peer record'
  );
});

test('lan-discovery: real loopback node:dgram packet capture has zero plaintext privacy leaks and matches HMAC scopeHashes', async (t) => {
  const mod = await import(LAN_DISCOVERY_URL);
  const rx = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  t.after(() => new Promise((resolve) => rx.close(() => resolve())));
  await new Promise((resolve, reject) => {
    rx.once('error', reject);
    rx.bind(0, '127.0.0.1', () => {
      rx.off('error', reject);
      resolve();
    });
  });
  const rxPort = rx.address().port;

  const receivedRaw = [];
  const receivedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for loopback beacon')), 5_000);
    rx.once('message', (msg, rinfo) => {
      clearTimeout(timer);
      receivedRaw.push({ msg, rinfo });
      resolve();
    });
  });

  const secretScopeKeys = [
    'github.com|acct-secret|private-org/top-secret-repo',
    'git.internal:8443|corp-bot|ctrl-secret/hidden-service',
  ];
  let multicastLoopbackEnabled = false;
  const sender = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: rxPort,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    }),
    // Wrap real node:dgram socket so traffic strictly traverses 127.0.0.1 loopback (zero LAN egress)
    createSocketFn: (opts) => {
      const real = dgram.createSocket(opts);
      const origBind = real.bind.bind(real);
      const origSend = real.send.bind(real);
      const origSetLoop = real.setMulticastLoopback.bind(real);
      real.bind = (_p, _a, cb) => origBind(0, '127.0.0.1', cb);
      real.addMembership = () => true;
      real.setMulticastInterface = () => true;
      real.setMulticastLoopback = (flag) => {
        multicastLoopbackEnabled = Boolean(flag);
        return origSetLoop(flag);
      };
      real.send = (buf, a1, a2, a3, _a4, a5) => {
        if (typeof a1 === 'number' && typeof a2 === 'number' && typeof a3 === 'number') {
          return origSend(buf, a1, a2, rxPort, '127.0.0.1', typeof a5 === 'function' ? a5 : undefined);
        }
        return origSend(buf, rxPort, '127.0.0.1', typeof a3 === 'function' ? a3 : undefined);
      };
      return real;
    },
    getBeaconSnapshot: () => ({
      onlineHostIds: ['host-alpha'],
      scopeKeys: secretScopeKeys,
      clusterSalt: TEST_SALT_HEX,
      saltEpoch: 3,
    }),
  });
  t.after(async () => {
    await sender.stop();
  });

  await sender.start();
  await sender.announceNow();
  await receivedPromise;

  assert.equal(multicastLoopbackEnabled, true);
  assert.equal(receivedRaw.length, 1);
  const { msg, rinfo } = receivedRaw[0];
  assert.equal(rinfo.address, '127.0.0.1');
  assert.ok(msg.byteLength > 0 && msg.byteLength <= 1200, `beacon bytes=${msg.byteLength} must be <= 1200`);

  const text = msg.toString('utf8');
  for (const forbidden of [
    'private-org',
    'top-secret-repo',
    'acct-secret',
    'corp-bot',
    'ctrl-secret',
    'hidden-service',
    'slack',
    'owner/repo',
  ]) {
    assert.equal(text.includes(forbidden), false, `beacon must not leak plaintext "${forbidden}"`);
  }

  const parsedJson = JSON.parse(text);
  for (const key of Object.keys(parsedJson)) {
    assert.equal(ALLOWED_BEACON_KEYS.has(key), true, `unexpected beacon field "${key}"`);
  }
  assert.equal(parsedJson.proto, 1);
  assert.equal(parsedJson.pubKeyFp, TEST_PUB_KEY_FP);
  assert.equal(parsedJson.httpsPort, 9443);
  assert.equal(parsedJson.scopeHashes.saltEpoch, 3);
  assert.deepEqual(
    parsedJson.scopeHashes.hashes,
    secretScopeKeys.map((k) => expectedScopeHash(TEST_SALT_HEX, k))
  );
  for (const h of parsedJson.scopeHashes.hashes) {
    assert.match(h, /^[0-9a-f]{16}$/);
  }
});

test('lan-discovery: enforces <= 1200 byte UDP MTU hard cap and truncates 50+ repos deterministically', async () => {
  const mod = await import(LAN_DISCOVERY_URL);
  assert.equal(typeof mod.buildBeaconPayload, 'function');

  const manyRepos = Array.from(
    { length: 80 },
    (_, i) => `github.com|acct-${i}|private-org/repository-number-${String(i).padStart(3, '0')}`
  );
  const manyHosts = Array.from({ length: 40 }, (_, i) => `host-node-long-identifier-${i}`);
  const large = mod.buildBeaconPayload({
    ...sampleBeacon(),
    onlineHostIds: manyHosts,
    scopeKeys: manyRepos,
    clusterSalt: TEST_SALT_HEX,
    saltEpoch: 5,
  });

  const serializedBytes = Buffer.byteLength(JSON.stringify(large), 'utf8');
  assert.ok(serializedBytes <= 1200, `serialized beacon (${serializedBytes} bytes) exceeds 1200 byte MTU`);
  assert.equal(large.scopeHashesTruncated, true);
  assert.ok(Array.isArray(large.scopeHashes?.hashes));
  assert.ok(large.scopeHashes.hashes.length > 0 && large.scopeHashes.hashes.length < manyRepos.length);
  assert.ok(large.onlineHostIds.length < manyHosts.length, 'expected onlineHostIds cap under MTU pressure');
  for (const h of large.scopeHashes.hashes) {
    assert.match(h, /^[0-9a-f]{16}$/);
  }
  assert.equal(large.scopeHashes.hashes[0], expectedScopeHash(TEST_SALT_HEX, manyRepos[0]));

  const fiftyFiveRepos = manyRepos.slice(0, 55);
  const medium = mod.buildBeaconPayload({
    ...sampleBeacon(),
    onlineHostIds: ['host-alpha'],
    scopeKeys: fiftyFiveRepos,
    clusterSalt: TEST_SALT_HEX,
    saltEpoch: 5,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(medium), 'utf8') <= 1200);
  assert.equal(medium.scopeHashesTruncated, true);
  assert.ok(medium.scopeHashes.hashes.length < fiftyFiveRepos.length);

  const small = mod.buildBeaconPayload({
    ...sampleBeacon(),
    onlineHostIds: ['host-alpha'],
    scopeKeys: ['github.com|default|acme/one'],
    clusterSalt: TEST_SALT_HEX,
    saltEpoch: 5,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(small), 'utf8') <= 1200);
  assert.equal(Boolean(small.scopeHashesTruncated), false);
  assert.deepEqual(small.scopeHashes.hashes, [expectedScopeHash(TEST_SALT_HEX, 'github.com|default|acme/one')]);
});

test('lan-discovery: invalid clusterSalt omits scopeHashes, unpaired decodes metadata, and saltEpoch mismatch emits diagnostic', async (t) => {
  const mod = await import(LAN_DISCOVERY_URL);
  assert.equal(typeof mod.buildBeaconPayload, 'function');
  assert.equal(typeof mod.parseBeaconPacket, 'function');

  for (const badSalt of ['', null, undefined, 'not-hex', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 12345]) {
    const beacon = mod.buildBeaconPayload({
      ...sampleBeacon(),
      scopeKeys: ['github.com|default|acme/alpha'],
      clusterSalt: badSalt,
      saltEpoch: 1,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(beacon, 'scopeHashes'),
      false,
      `invalid clusterSalt (${String(badSalt)}) must fail closed without scopeHashes`
    );
  }

  // Unpaired peer (no local clusterSalt) still decodes non-sensitive metadata and ignores scopeHashes
  const sockets = [];
  const diagnostics = [];
  const unpaired = mod.createLanDiscovery({
    ...sampleBeacon({ nodeId: 'node:0000111122223333' }),
    port: 49889,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    }),
    createSocketFn: (opts) => makeFakeSocket(sockets, opts),
    getBeaconSnapshot: () => ({
      onlineHostIds: ['host-unpaired'],
      scopeKeys: [],
      clusterSalt: '',
      saltEpoch: 0,
    }),
    onDiagnostic: (d) => diagnostics.push(d),
  });
  t.after(async () => {
    await unpaired.stop();
  });
  await unpaired.start();

  const remoteHash = expectedScopeHash(TEST_SALT_HEX, 'github.com|default|acme/alpha');
  rxSocket(sockets).emitPacket(
    sampleBeacon({ nodeId: 'node:aaaabbbbccccdddd', scopeHashes: { saltEpoch: 4, hashes: [remoteHash] } }),
    { address: '192.168.10.20', family: 'IPv4', port: 49889 }
  );
  assert.equal(unpaired.getPeers().length, 1);
  assert.equal(unpaired.getPeers()[0].httpsPort, 9443);
  assert.equal(unpaired.getPeers()[0].address, '192.168.10.20');
  assert.deepEqual(unpaired.getPeers()[0].matchedScopeHashes ?? [], []);

  // Paired peer with mismatched saltEpoch ignores stale hashes and emits salt_epoch_mismatch
  const pairedSockets = [];
  const pairedDiags = [];
  const paired = mod.createLanDiscovery({
    ...sampleBeacon({ nodeId: 'node:0000111122223333' }),
    port: 49890,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    }),
    createSocketFn: (opts) => makeFakeSocket(pairedSockets, opts),
    getBeaconSnapshot: () => ({
      onlineHostIds: ['host-paired'],
      scopeKeys: ['github.com|default|acme/alpha'],
      clusterSalt: TEST_SALT_HEX,
      saltEpoch: 3,
    }),
    onDiagnostic: (d) => pairedDiags.push(d),
  });
  t.after(async () => {
    await paired.stop();
  });
  await paired.start();

  rxSocket(pairedSockets).emitPacket(
    sampleBeacon({ nodeId: 'node:eeeef00011112222', scopeHashes: { saltEpoch: 2, hashes: [remoteHash] } }),
    { address: '192.168.10.21', family: 'IPv4', port: 49890 }
  );
  const mismatch = [...pairedDiags, ...paired.getDiagnostics()].find(
    (d) => d.code === 'salt_epoch_mismatch'
  );
  assert.ok(mismatch, 'expected salt_epoch_mismatch diagnostic on stale saltEpoch');
  assert.match(String(mismatch.guidance || ''), /https|同步|salt/i);
  assert.deepEqual(paired.getPeers()[0].matchedScopeHashes ?? [], []);

  // Re-matching saltEpoch clears stale salt_epoch_mismatch diagnostic
  rxSocket(pairedSockets).emitPacket(
    sampleBeacon({ nodeId: 'node:eeeef00011112222', scopeHashes: { saltEpoch: 3, hashes: [remoteHash] } }),
    { address: '192.168.10.21', family: 'IPv4', port: 49890 }
  );
  assert.deepEqual(paired.getPeers()[0].matchedScopeHashes, [remoteHash]);
  assert.equal(paired.getDiagnostics().some((d) => d.code === 'salt_epoch_mismatch'), false);

  // Malformed packets & strict field boundary checks
  assert.equal(mod.parseBeaconPacket(Buffer.from('{not-json'), { address: '127.0.0.1' }), null);
  assert.equal(mod.parseBeaconPacket(Buffer.from(JSON.stringify(sampleBeacon({ proto: 2 }))), { address: '127.0.0.1' }), null);
  assert.equal(mod.parseBeaconPacket(Buffer.from(JSON.stringify(sampleBeacon({ httpsPort: 70000 }))), { address: '127.0.0.1' }), null);
  assert.equal(mod.parseBeaconPacket(Buffer.from(JSON.stringify(sampleBeacon({ pubKeyFp: 'BAD' }))), { address: '127.0.0.1' }), null);
  const strictParsed = mod.parseBeaconPacket(
    Buffer.from(JSON.stringify({ ...sampleBeacon(), scopeHashesTruncated: 'false' })),
    { address: '127.0.0.1', port: 99999 }
  );
  assert.equal(strictParsed.scopeHashesTruncated, undefined);
  assert.equal(strictParsed.rinfoPort, 0);
});

test('lan-discovery: isolates EPERM/EACCES/ENETUNREACH per interface, keeps loopback alive, and reports ONE_WAY_UNREACHABLE', async (t) => {
  const mod = await import(LAN_DISCOVERY_URL);
  const sockets = [];
  sockets.onMembershipError = (_group, ifaceAddr) => {
    if (ifaceAddr === '192.168.1.10') return makeErrno('EPERM', 'Operation not permitted');
    if (ifaceAddr === '10.8.0.2') return makeErrno('EACCES', 'Permission denied');
    if (ifaceAddr === '172.16.0.5') return makeErrno('ENETUNREACH', 'Network is unreachable');
    return null;
  };
  sockets.onSendError = (addr) => {
    if (addr === '192.168.1.255') return makeErrno('EPERM', 'Operation not permitted');
    if (addr === '10.8.0.255') return makeErrno('EACCES', 'Permission denied');
    if (addr === '172.16.0.255') return makeErrno('ENETUNREACH', 'Network is unreachable');
    return null;
  };

  let nowMs = 1_700_000_000_000;
  const diags = [];
  const disc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49891,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    nowFn: () => nowMs,
    unreachableThresholdMs: 30_000,
    getPairedPeerIdsFn: () => ['node:dead000011112222'],
    listInterfacesFn: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      utun3: [{ address: '10.8.0.2', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      en5: [{ address: '172.16.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    }),
    createSocketFn: (opts) => makeFakeSocket(sockets, opts),
    onDiagnostic: (d) => diags.push(d),
  });
  t.after(async () => {
    await disc.stop();
  });

  await disc.start();
  await disc.announceNow();

  const allDiags = [...disc.getDiagnostics(), ...diags];
  for (const [expectedCode, expectedIface] of [
    ['EPERM', 'en0'],
    ['EACCES', 'utun3'],
    ['ENETUNREACH', 'en5'],
  ]) {
    const hit = allDiags.find((d) => d.code === expectedCode && d.iface === expectedIface);
    assert.ok(hit, `expected diagnostic ${expectedCode} for interface ${expectedIface}`);
    assert.equal(hit.family, 'IPv4');
    assert.match(hit.guidance, /macOS|Sequoia|本地网络|Local Network/i);
    assert.match(hit.guidance, /VPN/i);
    assert.match(hit.guidance, /AP|隔离/i);
    assert.match(hit.guidance, /https|手动|manual/i);
  }

  // Loopback discovery must continue working normally despite LAN/VPN failures
  rxSocket(sockets).emitPacket(sampleBeacon({ nodeId: 'node:7777888899990000', httpsPort: 9666 }), {
    address: '127.0.0.1', family: 'IPv4', port: 49891,
  });
  assert.equal(disc.getPeers().length, 1);
  assert.equal(disc.getPeers()[0].address, '127.0.0.1');
  assert.equal(disc.getPeers()[0].httpsPort, 9666);

  // Advance clock beyond unreachableThresholdMs without hearing from paired node
  nowMs += 31_000;
  await disc.announceNow();
  const oneWay = [...disc.getDiagnostics(), ...diags].find(
    (d) => d.code === 'ONE_WAY_UNREACHABLE'
  );
  assert.ok(oneWay, 'expected ONE_WAY_UNREACHABLE diagnostic when paired node stays silent past threshold');
  assert.ok(String(oneWay.guidance || '').length > 0);
});

test('discovery-config: validates controlClient URLs/pubKeyFp fail-closed and persists through config.mjs', async (t) => {
  const mod = await import(DISCOVERY_CONFIG_URL);
  assert.equal(typeof mod.createDefaultControlClientConfig, 'function');
  assert.equal(typeof mod.normalizeControlClientConfig, 'function');

  assert.deepEqual(mod.createDefaultControlClientConfig(), {
    discoveryMode: 'lan',
    manualUrl: '',
    expectedPubKeyFp: '',
    registryUrl: '',
    remoteDispatchEnabled: true,
    scopeMappings: [],
  });

  const valid = mod.normalizeControlClientConfig({
    discoveryMode: 'manual',
    manualUrl: 'https://192.168.1.20:8443',
    expectedPubKeyFp: TEST_PUB_KEY_FP,
    registryUrl: 'https://registry.example.com:8443',
    remoteDispatchEnabled: false,
  });
  assert.equal(valid.discoveryMode, 'manual');
  assert.equal(valid.manualUrl, 'https://192.168.1.20:8443');
  assert.equal(valid.expectedPubKeyFp, TEST_PUB_KEY_FP);
  assert.equal(valid.registryUrl, 'https://registry.example.com:8443');
  assert.equal(valid.remoteDispatchEnabled, false);
  assert.equal(mod.normalizeControlClientConfig({}).remoteDispatchEnabled, true);
  for (const badBool of ['true', 'false', 1, 0, null, {}]) {
    assert.throws(
      () => mod.normalizeControlClientConfig({ remoteDispatchEnabled: badBool }),
      /remoteDispatchEnabled/
    );
  }

  for (const mode of ['uds', 'http', 'auto', 'mDNS']) {
    assert.throws(() => mod.normalizeControlClientConfig({ discoveryMode: mode }));
  }
  const badUrls = [
    'http://127.0.0.1:8443',
    'http://registry.example.com',
    'https://user:pass@control.local:8443',
    'HTTPS://@control.local:8443',
    'https://@control.local:8443',
    'https:control.local:8443',
    'https:///control.local:8443',
    'https://control.local:8443\\foo',
    'https://control.local:8443?token=abc',
    'https://control.local:8443#fragment',
    'https://control.local:8443/\x00bad',
    `https://control${MIDDLE_DOT}local:8443`,
    'file:///tmp/control.sock',
    'ws://control.local:8443',
  ];
  for (const badUrl of badUrls) {
    assert.throws(() => mod.normalizeControlClientConfig({ manualUrl: badUrl }), `manualUrl must reject ${badUrl}`);
    assert.throws(() => mod.normalizeControlClientConfig({ registryUrl: badUrl }), `registryUrl must reject ${badUrl}`);
  }
  const upperNormalized = mod.normalizeControlClientConfig({
    manualUrl: 'HTTPS://control.local:8443/',
    registryUrl: 'HTTPS://registry.example.com:8443/',
  });
  assert.equal(upperNormalized.manualUrl, 'https://control.local:8443');
  assert.equal(upperNormalized.registryUrl, 'https://registry.example.com:8443');
  for (const badFp of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64)]) {
    assert.throws(() => mod.normalizeControlClientConfig({ expectedPubKeyFp: badFp }));
  }

  const defaults = createDefaultConfig();
  assert.deepEqual(defaults.controlClient, mod.createDefaultControlClientConfig());

  const normalized = normalizeConfig({
    ...defaults,
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://control.local:9443',
      expectedPubKeyFp: TEST_PUB_KEY_FP,
      registryUrl: '',
    },
  });
  assert.equal(normalized.controlClient.discoveryMode, 'manual');
  assert.equal(normalized.controlClient.manualUrl, 'https://control.local:9443');

  const patched = applyGlobalConfigPatch(defaults, {
    controlClient: {
      discoveryMode: 'disabled',
      registryUrl: 'https://registry.example.com',
    },
  });
  assert.equal(patched.controlClient.discoveryMode, 'disabled');
  assert.equal(patched.controlClient.registryUrl, 'https://registry.example.com');
  assert.equal(patched.controlClient.remoteDispatchEnabled, true);
  assert.throws(() =>
    applyGlobalConfigPatch(defaults, { controlClient: { remoteDispatchEnabled: 'nope' } })
  );

  const dir = makeTmpDir(t, 'gtd-disc-cfg-');
  const cfgPath = path.join(dir, 'config.json');
  saveConfig(patched, cfgPath);
  assert.deepEqual(loadConfig(cfgPath).controlClient, patched.controlClient);
  assert.throws(() =>
    applyGlobalConfigPatch(defaults, { controlClient: { manualUrl: 'http://insecure.local' } })
  );
});

test('control-host: starts and stops lan-discovery strictly with controlServer lifecycle and discoveryMode', async (t) => {
  const controlHostMod = await import(CONTROL_HOST_URL);
  assert.equal(typeof controlHostMod.createControlHost, 'function');

  const makeTracker = () => {
    const state = { created: 0, started: 0, stopped: 0, lastOpts: null };
    return {
      state,
      createDiscoveryFn: (opts) => {
        state.created += 1;
        state.lastOpts = opts;
        return {
          async start() { state.started += 1; },
          async stop() { state.stopped += 1; },
          async announceNow() { return true; },
          getPeers() { return []; },
          getDiagnostics() { return []; },
        };
      },
    };
  };

  for (const [label, controlServer, controlClient, expectServer, expectDiscovery] of [
    ['off', { enabled: false, host: '127.0.0.1', port: 0, displayName: '' }, { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' }, false, 0],
    ['on-lan', { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Host LAN' }, { discoveryMode: 'lan', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' }, true, 1],
    ['on-manual', { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Host Manual' }, { discoveryMode: 'manual', manualUrl: 'https://127.0.0.1:9443', expectedPubKeyFp: TEST_PUB_KEY_FP, registryUrl: '' }, true, 0],
    ['on-disabled', { enabled: true, host: '127.0.0.1', port: 0, displayName: 'Host Disabled' }, { discoveryMode: 'disabled', manualUrl: '', expectedPubKeyFp: '', registryUrl: '' }, true, 0],
  ]) {
    const dir = makeTmpDir(t, `gtd-host-disc-${label}-`);
    const cfgPath = writeTestConfig(dir, { controlServer, controlClient });
    const db = new DispatchDb(path.join(dir, 'dispatch.db'));
    t.after(() => db.close());
    const tracker = makeTracker();
    const host = controlHostMod.createControlHost({
      getDbFn: () => db, getDataDirFn: () => dir, loadConfigFn: () => loadConfig(cfgPath),
      mode: 'host-managed', createDiscoveryFn: tracker.createDiscoveryFn,
    });
    t.after(async () => { await host.stop(); });
    assert.equal((await host.start()).started, expectServer, label);
    assert.equal(tracker.state.started, expectDiscovery, label);
    if (expectDiscovery) {
      assert.ok(tracker.state.lastOpts?.httpsPort > 0);
      assert.match(tracker.state.lastOpts?.pubKeyFp || '', /^[0-9a-f]{64}$/);
      assert.equal(typeof tracker.state.lastOpts?.getBeaconSnapshot, 'function');
      assert.ok(tracker.state.lastOpts.getBeaconSnapshot().clusterSalt);
      db.close();
      assert.equal(tracker.state.lastOpts.getBeaconSnapshot().clusterSalt, '');
      assert.deepEqual(tracker.state.lastOpts.getPairedPeerIdsFn(), []);
    }
    await host.stop();
    assert.equal(tracker.state.stopped, expectDiscovery, label);
  }
});

test('lan-discovery regression: setMulticastInterface EPERM still broadcasts subnet, loopback-only tries multicast, and start/stop cleans up sockets', async (t) => {
  const mod = await import(LAN_DISCOVERY_URL);

  // 1. setMulticastInterface EPERM skips multicastGroup for that iface but still sends directed subnet broadcast
  const ifSockets = [];
  const ifDisc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49892,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    }),
    createSocketFn: (opts) => {
      const s = makeFakeSocket(ifSockets, opts);
      s.setMulticastInterface = (addr) => {
        if (addr === '192.168.1.10') throw makeErrno('EPERM', 'Operation not permitted');
        ifSockets[ifSockets.length - 1].multicastInterface = addr;
      };
      return s;
    },
  });
  t.after(async () => { await ifDisc.stop(); });
  await ifDisc.start();
  await ifDisc.announceNow();
  assert.ok(ifSockets[0].memberships.some((m) => m.ifaceAddr === '127.0.0.1'));
  const sentPairs = ifSockets[0].sends.map((x) => x.addr);
  assert.ok(sentPairs.includes('127.0.0.1'));
  assert.ok(sentPairs.includes(TEST_MULTICAST_GROUP));
  assert.ok(sentPairs.includes('192.168.1.255'), 'expected directed broadcast even when setMulticastInterface fails');
  assert.ok(ifDisc.getDiagnostics().some((d) => d.code === 'EPERM' && d.iface === 'en0'));

  // 2. Loopback-only (no physical LAN) still attempts multicast membership + send on 127.0.0.1
  const loOnlySockets = [];
  const loOnlyDisc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49892,
    multicastGroup: TEST_MULTICAST_GROUP,
    broadcastIntervalMs: 0,
    listInterfacesFn: () => ({ lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }] }),
    createSocketFn: (opts) => makeFakeSocket(loOnlySockets, opts),
  });
  t.after(async () => { await loOnlyDisc.stop(); });
  await loOnlyDisc.start();
  await loOnlyDisc.announceNow();
  assert.ok(loOnlySockets[0].memberships.some((m) => m.ifaceAddr === '127.0.0.1'));
  assert.ok(loOnlySockets[0].sends.some((s) => s.addr === TEST_MULTICAST_GROUP));
  assert.ok(loOnlySockets[0].sends.some((s) => s.addr === '127.0.0.1'));

  // 3. Bind failure closes socket without leak; concurrent stop() during start() closes socket cleanly
  const failSockets = [];
  failSockets.onBindError = () => makeErrno('EADDRINUSE', 'Address already in use');
  const failDisc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49893,
    broadcastIntervalMs: 5000,
    createSocketFn: (opts) => makeFakeSocket(failSockets, opts),
  });
  await assert.rejects(() => failDisc.start(), { code: 'EADDRINUSE' });
  assert.equal(failSockets[0].closed, true);

  const raceSockets = [];
  const raceDisc = mod.createLanDiscovery({
    ...sampleBeacon(),
    port: 49894,
    broadcastIntervalMs: 5000,
    listInterfacesFn: () => ({ lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }] }),
    createSocketFn: (opts) => makeFakeSocket(raceSockets, opts),
  });
  const startP = raceDisc.start();
  await raceDisc.stop();
  await startP;
  assert.equal(raceSockets[0].closed, true);
});

test('architecture hygiene: zero UDS/node:net/endpoint.json/host-runtimes coupling, passive registryUrl, line ratchets, and 3 prod deps', () => {
  assert.equal(fs.existsSync(LAN_DISCOVERY_PATH), true, 'src/shared/cluster/lan-discovery.mjs must exist');
  assert.equal(fs.existsSync(DISCOVERY_CONFIG_PATH), true, 'src/shared/cluster/discovery-config.mjs must exist');
  assert.equal(fs.existsSync(CONTROL_HOST_PATH), true, 'src/sidecar/control-host.mjs must exist');

  const lanSrc = fs.readFileSync(LAN_DISCOVERY_PATH, 'utf8');
  assert.match(lanSrc, /node:dgram/, 'lan-discovery.mjs must use node:dgram');
  assert.equal(/node:net['"]/.test(lanSrc), false, 'lan-discovery.mjs must not import node:net');
  assert.equal(/control-endpoints|endpoint\.json/.test(lanSrc), false, 'lan-discovery.mjs must not touch endpoint descriptors');
  assert.equal(/host-runtimes|node:sqlite/.test(lanSrc), false, 'lan-discovery.mjs must not couple to SQLite host-runtimes');
  assert.equal(lanSrc.includes(MIDDLE_DOT), false, 'lan-discovery.mjs must not contain U+00B7');

  const cfgSrc = fs.readFileSync(DISCOVERY_CONFIG_PATH, 'utf8');
  assert.equal(/node:(?:http|https|dgram|net)['"]/.test(cfgSrc), false, 'discovery-config.mjs must be pure config validation');
  assert.equal(/\bfetch\s*\(/.test(cfgSrc), false, 'discovery-config.mjs must not poll registryUrl');
  assert.equal(cfgSrc.includes(MIDDLE_DOT), false, 'discovery-config.mjs must not contain U+00B7');

  assert.ok(lineCount('src/shared/config.mjs') <= 1435, 'src/shared/config.mjs must stay <= 1435 lines');
  assert.ok(lineCount('src/sidecar/daemon.mjs') <= 1051, 'src/sidecar/daemon.mjs must stay <= 1051 lines');
  assert.ok(lineCount('src/shared/cluster/lan-discovery.mjs') <= 800);
  assert.ok(lineCount('src/shared/cluster/discovery-config.mjs') <= 800);

  const pkg = JSON.parse(fs.readFileSync(path.join(WORKTREE_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.dependencies || {}).sort(),
    ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/sdk', 'zod']
  );
});
