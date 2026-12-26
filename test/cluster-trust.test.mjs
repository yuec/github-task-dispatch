import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { readOutgoingFiles } from '../src/shared/channels/outgoing-files.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLUSTER_IDENTITY_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/identity.mjs')).href;
const CLUSTER_PAIRING_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/pairing.mjs')).href;
const CLUSTER_ENVELOPE_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/shared/cluster/envelope.mjs')).href;

function makeTmpDir(prefix = 'gtd-cluster-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeTestDb() {
  const { dir, cleanup } = makeTmpDir('gtd-cluster-db-');
  const dbPath = path.join(dir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  return { dir, dbPath, db, cleanup: () => { db.close(); cleanup(); } };
}

function insertClusterState(conn, { clusterId, centerNodeId, salt, nowMs }) {
  conn
    .prepare(
      `INSERT INTO cluster_state (id, cluster_id, center_node_id, control_epoch, cluster_salt, salt_epoch, created_at, updated_at)
       VALUES (1, ?, ?, 1, ?, 1, ?, ?)`
    )
    .run(clusterId, centerNodeId, salt, nowMs, nowMs);
}

function buildPairingReq(pairingMod, { voucher, center, node, nowMs, displayName = 'Node', locality = 'lan', overrides = {} }) {
  const nonce = overrides.nonce ?? crypto.randomBytes(16).toString('hex');
  const tsMs = overrides.tsMs ?? nowMs;
  const signature = pairingMod.signPairingProof({
    voucherId: voucher.voucherId,
    centerNodeId: center.nodeId,
    nodeId: node.nodeId,
    pubKeyFp: node.pubKeyFp,
    tsMs,
    nonce,
    privKeyPem: node.privKeyPem,
  });
  return {
    voucherId: voucher.voucherId,
    pairingToken: voucher.pairingToken,
    nodeId: node.nodeId,
    pubKeyPem: node.pubKeyPem,
    displayName,
    locality,
    tsMs,
    nonce,
    signature,
    nowMs,
    ...overrides,
  };
}

function rawSigLength(sig) {
  if (Buffer.isBuffer(sig)) return sig.length;
  const text = String(sig || '');
  return /^[0-9a-f]{128}$/i.test(text) ? text.length / 2 : Buffer.from(text, 'base64').length;
}

function tamperSignature(sig) {
  if (Buffer.isBuffer(sig)) {
    const copy = Buffer.from(sig);
    copy[0] ^= 0xff;
    return copy;
  }
  const text = String(sig || '');
  const enc = /^[0-9a-f]{128}$/i.test(text) ? 'hex' : 'base64';
  const buf = Buffer.from(text, enc);
  buf[0] ^= 0xff;
  return buf.toString(enc);
}

async function seedClusterAndPairClient({ db, identityMod, pairingMod, nowMs = 1_760_000_000_000 }) {
  const centerDir = makeTmpDir('gtd-center-id-');
  const clientDir = makeTmpDir('gtd-client-id-');
  const center = identityMod.loadOrCreateNodeIdentity(centerDir.dir);
  const client = identityMod.loadOrCreateNodeIdentity(clientDir.dir);
  const clusterId = 'cluster-test-01';
  const salt = crypto.randomBytes(32).toString('hex');
  insertClusterState(db.conn, { clusterId, centerNodeId: center.nodeId, salt, nowMs });

  const voucher = pairingMod.createPairingVoucher(db.conn, {
    clusterId,
    centerNodeId: center.nodeId,
    pubKeyFp: center.pubKeyFp,
    ttlMs: 300_000,
    maxAttempts: 5,
    nowMs,
  });
  const redeemed = pairingMod.redeemPairingVoucher(
    db.conn,
    buildPairingReq(pairingMod, { voucher, center, node: client, nowMs, displayName: 'Test Thin Client', locality: 'local' })
  );
  return { center, client, clusterId, salt, voucher, redeemed, cleanupIds: () => { centerDir.cleanup(); clientDir.cleanup(); } };
}

test('identity: generates 0o700 dir, 0o600 Ed25519 keypair, matching pubKeyFp and nodeId, and reloads idempotently', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const { dir, cleanup } = makeTmpDir('gtd-id-ok-');
  try {
    const id1 = identityMod.loadOrCreateNodeIdentity(dir);
    assert.match(id1.pubKeyFp, /^[0-9a-f]{64}$/);
    assert.equal(id1.nodeId, `node:${id1.pubKeyFp.slice(0, 16)}`);

    const expectedDir = path.join(dir, 'identity');
    const keyPath = path.join(expectedDir, 'node.key');
    const pubPath = path.join(expectedDir, 'node.pub');
    assert.equal(fs.lstatSync(expectedDir).mode & 0o777, 0o700);
    assert.equal(fs.lstatSync(keyPath).mode & 0o077, 0);
    assert.equal(fs.existsSync(pubPath), true);

    const pubObj = crypto.createPublicKey(id1.pubKeyPem);
    const privObj = crypto.createPrivateKey(id1.privKeyPem);
    assert.equal(pubObj.asymmetricKeyType, 'ed25519');
    assert.equal(privObj.asymmetricKeyType, 'ed25519');

    const spkiDer = pubObj.export({ type: 'spki', format: 'der' });
    const expectedFp = crypto.createHash('sha256').update(spkiDer).digest('hex');
    assert.equal(id1.pubKeyFp, expectedFp);
    assert.equal(identityMod.computePublicKeyFingerprint(id1.pubKeyPem), expectedFp);
    assert.equal(identityMod.deriveNodeId(expectedFp), `node:${expectedFp.slice(0, 16)}`);

    const id2 = identityMod.loadOrCreateNodeIdentity(dir);
    assert.equal(id2.nodeId, id1.nodeId);
    assert.equal(id2.pubKeyFp, id1.pubKeyFp);
    assert.equal(id2.pubKeyPem, id1.pubKeyPem);
  } finally {
    cleanup();
  }
});

test('identity: fail-closed rejects 0o644 private key, loose dir perms, symlinks, and non-ed25519 keys', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);

  // 1. Loose private key permissions (0o644)
  {
    const { dir, cleanup } = makeTmpDir('gtd-id-perm-');
    try {
      const id = identityMod.loadOrCreateNodeIdentity(dir);
      fs.chmodSync(path.join(dir, 'identity', 'node.key'), 0o644);
      assert.throws(() => identityMod.loadOrCreateNodeIdentity(dir), /permission|mode|0600|0o600|insecure/i);
      assert.ok(id.nodeId);
    } finally {
      cleanup();
    }
  }

  // 2. Loose identity directory permissions (0o755)
  {
    const { dir, cleanup } = makeTmpDir('gtd-id-dirperm-');
    try {
      identityMod.loadOrCreateNodeIdentity(dir);
      fs.chmodSync(path.join(dir, 'identity'), 0o755);
      assert.throws(() => identityMod.loadOrCreateNodeIdentity(dir), /permission|mode|0700|0o700|insecure/i);
    } finally {
      cleanup();
    }
  }

  // 3. Symlinked node.key and symlinked identity directory
  {
    const { dir, cleanup } = makeTmpDir('gtd-id-symlink-');
    const outside = makeTmpDir('gtd-id-outside-');
    try {
      const real = identityMod.loadOrCreateNodeIdentity(outside.dir);
      const idDir = path.join(dir, 'identity');
      fs.mkdirSync(idDir, { mode: 0o700 });
      fs.symlinkSync(path.join(outside.dir, 'identity', 'node.key'), path.join(idDir, 'node.key'));
      fs.writeFileSync(path.join(idDir, 'node.pub'), real.pubKeyPem, { mode: 0o644 });
      assert.throws(() => identityMod.loadOrCreateNodeIdentity(dir), /symlink/i);
    } finally {
      cleanup();
      outside.cleanup();
    }
  }
  {
    const { dir, cleanup } = makeTmpDir('gtd-id-dirlink-');
    const outside = makeTmpDir('gtd-id-dirout-');
    try {
      identityMod.loadOrCreateNodeIdentity(outside.dir);
      fs.symlinkSync(path.join(outside.dir, 'identity'), path.join(dir, 'identity'));
      assert.throws(() => identityMod.loadOrCreateNodeIdentity(dir), /symlink/i);
    } finally {
      cleanup();
      outside.cleanup();
    }
  }

  // 4. Non-ed25519 key (EC P-256) rejected by fingerprint helper and loader
  {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ecPrivPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.throws(() => identityMod.computePublicKeyFingerprint(ecPubPem), /ed25519/i);

    const { dir, cleanup } = makeTmpDir('gtd-id-ec-');
    try {
      const idDir = path.join(dir, 'identity');
      fs.mkdirSync(idDir, { mode: 0o700 });
      fs.chmodSync(idDir, 0o700);
      fs.writeFileSync(path.join(idDir, 'node.key'), ecPrivPem, { mode: 0o600 });
      fs.chmodSync(path.join(idDir, 'node.key'), 0o600);
      fs.writeFileSync(path.join(idDir, 'node.pub'), ecPubPem, { mode: 0o644 });
      assert.throws(() => identityMod.loadOrCreateNodeIdentity(dir), /ed25519/i);
    } finally {
      cleanup();
    }
  }
});

test('identity: pure-JS RFC 8410 self-signed X.509 v3 TLS cert passes X509Certificate checks and preserves pubKeyFp on renewal', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const { dir, cleanup } = makeTmpDir('gtd-id-cert-');
  try {
    const id = identityMod.loadOrCreateNodeIdentity(dir);
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const cert1 = identityMod.createSelfSignedTlsCert({
      privKeyPem: id.privKeyPem,
      pubKeyPem: id.pubKeyPem,
      nodeId: id.nodeId,
      extraIps: ['192.168.1.55'],
      nowMs,
    });

    const x509 = new crypto.X509Certificate(cert1.certPem);
    assert.equal(x509.verify(x509.publicKey), true);
    assert.equal(x509.publicKey.asymmetricKeyType, 'ed25519');
    assert.equal(x509.ca, false);

    // OID 1.3.101.112 (06 03 2b 65 70) must NOT carry NULL param (05 00) per RFC 8410
    const rawDer = x509.raw;
    const ed25519OidWithNull = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70, 0x05, 0x00]);
    const ed25519Oid = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]);
    assert.equal(rawDer.includes(ed25519Oid), true);
    assert.equal(rawDer.includes(ed25519OidWithNull), false);

    // Positive non-zero serial number
    assert.match(x509.serialNumber, /^[0-9a-f]+$/i);
    assert.notEqual(BigInt(`0x${x509.serialNumber}`), 0n);
    assert.equal(parseInt(x509.serialNumber.slice(0, 2), 16) < 0x80, true);

    // UTCTime (tag 0x17) must be used for years < 2050
    const utcNotBefore = '261225115500Z';
    const utcNotAfter = '271225120000Z';
    assert.equal(rawDer.includes(Buffer.concat([Buffer.from([0x17, utcNotBefore.length]), Buffer.from(utcNotBefore, 'ascii')])), true);
    assert.equal(rawDer.includes(Buffer.concat([Buffer.from([0x17, utcNotAfter.length]), Buffer.from(utcNotAfter, 'ascii')])), true);

    // Validity window: now - 5min to now + 365d
    assert.equal(Date.parse(x509.validFrom), nowMs - 5 * 60_000);
    assert.equal(Date.parse(x509.validTo), nowMs + 365 * 24 * 60 * 60_000);

    // Extensions: EKU serverAuth (1.3.6.1.5.5.7.3.1), keyUsage digitalSignature, SAN entries
    assert.ok(x509.keyUsage?.includes('1.3.6.1.5.5.7.3.1'), 'EKU must include serverAuth');
    const san = String(x509.subjectAltName || '');
    assert.ok(san.includes('IP Address:127.0.0.1'), `SAN missing 127.0.0.1: ${san}`);
    assert.ok(/0:0:0:0:0:0:0:1|::1/.test(san), `SAN missing IPv6 loopback: ${san}`);
    assert.ok(san.includes('DNS:localhost'), `SAN missing localhost: ${san}`);
    assert.ok(san.includes('IP Address:192.168.1.55'), `SAN missing extra IP: ${san}`);

    // Cert public key fingerprint matches identity pubKeyFp and stays identical across renewal
    const certFp = crypto
      .createHash('sha256')
      .update(x509.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');
    assert.equal(certFp, id.pubKeyFp);

    const cert2 = identityMod.createSelfSignedTlsCert({
      privKeyPem: id.privKeyPem,
      pubKeyPem: id.pubKeyPem,
      nodeId: id.nodeId,
      nowMs: nowMs + 30 * 24 * 60 * 60_000,
    });
    const x509b = new crypto.X509Certificate(cert2.certPem);
    const certFp2 = crypto
      .createHash('sha256')
      .update(x509b.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');
    assert.equal(certFp2, id.pubKeyFp);
    assert.notEqual(x509b.serialNumber, x509.serialNumber);
  } finally {
    cleanup();
  }
});

test('pairing: stores only sha256 token_hash, enforces PoP + single-use + no clusterSalt leak, and rejects invalid/self/forged/non-ed25519 requests', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const { db, cleanup } = makeTestDb();
  const centerDir = makeTmpDir('gtd-pair-center-');
  const clientDir = makeTmpDir('gtd-pair-client-');
  const otherDir = makeTmpDir('gtd-pair-other-');
  try {
    const nowMs = 1_760_000_000_000;
    const center = identityMod.loadOrCreateNodeIdentity(centerDir.dir);
    const client = identityMod.loadOrCreateNodeIdentity(clientDir.dir);
    const other = identityMod.loadOrCreateNodeIdentity(otherDir.dir);
    const clusterId = 'cluster-pair-01';
    const salt = crypto.randomBytes(32).toString('hex');

    insertClusterState(db.conn, { clusterId, centerNodeId: center.nodeId, salt, nowMs });

    const voucher = pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp, nowMs });
    assert.equal(voucher.clusterId, clusterId);
    assert.equal(voucher.centerNodeId, center.nodeId);
    assert.equal(voucher.pubKeyFp, center.pubKeyFp);
    assert.equal(voucher.expiresAt, nowMs + 300_000);
    assert.ok(voucher.pairingToken.length >= 32);

    // DB stores ONLY sha256(pairingToken), never plaintext token
    const vRow = db.conn
      .prepare('SELECT token_hash, failed_attempts, max_attempts, consumed_at FROM pairing_vouchers WHERE voucher_id = ?')
      .get(voucher.voucherId);
    assert.equal(vRow.token_hash, crypto.createHash('sha256').update(voucher.pairingToken).digest('hex'));
    assert.notEqual(vRow.token_hash, voucher.pairingToken);
    assert.equal(vRow.failed_attempts, 0);
    assert.equal(vRow.max_attempts, 5);
    assert.equal(vRow.consumed_at, null);

    const req = (node = client, overrides = {}) =>
      buildPairingReq(pairingMod, { voucher, center, node, nowMs, overrides });

    // Negative: missing/tampered PoP, forged nodeId, self-pairing, non-ed25519 pubkey, invalid locality, skewed ts
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { signature: '' })));
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { signature: tamperSignature(req().signature) })));
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { nodeId: 'node:0000000000000000' })));
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(center)));
    const { publicKey: ecPub } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { pubKeyPem: ecPub.export({ type: 'spki', format: 'pem' }).toString() })));
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { locality: 'public' })));
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(client, { tsMs: nowMs + 60_001 })));

    // Valid redemption succeeds and does NOT leak clusterSalt
    const res = pairingMod.redeemPairingVoucher(db.conn, req(client));
    assert.equal(res.clusterId, clusterId);
    assert.equal(res.controlEpoch, 1);
    assert.equal(res.saltEpoch, 1);
    assert.equal('clusterSalt' in res, false);
    assert.equal(res.peer.node_id ?? res.peer.nodeId, client.nodeId);
    assert.equal(res.peer.locality, 'lan');

    // Second redemption of consumed voucher fails
    assert.throws(() => pairingMod.redeemPairingVoucher(db.conn, req(other)));

    // Expired voucher fails
    const expiredV = pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp, ttlMs: 1_000, nowMs });
    assert.throws(() =>
      pairingMod.redeemPairingVoucher(
        db.conn,
        buildPairingReq(pairingMod, { voucher: expiredV, center, node: other, nowMs: nowMs + 2_000, displayName: 'Expired', locality: 'local' })
      )
    );

    // Non-finite nowMs (NaN / Infinity / null) must fail-closed even on expired vouchers
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, '1760000000000']) {
      assert.throws(() =>
        pairingMod.redeemPairingVoucher(db.conn, buildPairingReq(pairingMod, {
          voucher: expiredV, center, node: other, nowMs, displayName: 'NonFiniteNow', locality: 'local', overrides: { nowMs: badNow },
        })), /finite/i
      );
    }
  } finally {
    db.close();
    cleanup();
    centerDir.cleanup();
    clientDir.cleanup();
    otherDir.cleanup();
  }
});

test('pairing: 5 wrong pairingTokens burn voucher permanently even if the 6th attempt uses the real token', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const { db, cleanup } = makeTestDb();
  const centerDir = makeTmpDir('gtd-burn-center-');
  const clientDir = makeTmpDir('gtd-burn-client-');
  try {
    const nowMs = 1_760_000_000_000;
    const center = identityMod.loadOrCreateNodeIdentity(centerDir.dir);
    const client = identityMod.loadOrCreateNodeIdentity(clientDir.dir);
    const clusterId = 'cluster-burn-01';
    const salt = crypto.randomBytes(32).toString('hex');
    insertClusterState(db.conn, { clusterId, centerNodeId: center.nodeId, salt, nowMs });

    const voucher = pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp, maxAttempts: 5, nowMs });
    const submit = (token) =>
      pairingMod.redeemPairingVoucher(
        db.conn,
        buildPairingReq(pairingMod, { voucher, center, node: client, nowMs, displayName: 'Brute', locality: 'remote', overrides: { pairingToken: token } })
      );

    for (let i = 1; i <= 5; i += 1) {
      assert.throws(() => submit(`wrong-token-${i}`));
      const row = db.conn
        .prepare('SELECT failed_attempts FROM pairing_vouchers WHERE voucher_id = ?')
        .get(voucher.voucherId);
      assert.equal(row.failed_attempts, i);
    }

    // Even with the real token, voucher is now burned
    assert.throws(() => submit(voucher.pairingToken));
    const peerCount = db.conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers').get().cnt;
    assert.equal(peerCount, 0);
  } finally {
    cleanup();
    centerDir.cleanup();
    clientDir.cleanup();
  }
});

test('pairing: concurrent dual redemption across two processes allows strictly 1 success and 1 failure', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const { db, dbPath, cleanup } = makeTestDb();
  const centerDir = makeTmpDir('gtd-conc-center-');
  const clientADir = makeTmpDir('gtd-conc-a-');
  const clientBDir = makeTmpDir('gtd-conc-b-');
  try {
    const nowMs = Date.now();
    const center = identityMod.loadOrCreateNodeIdentity(centerDir.dir);
    const clientA = identityMod.loadOrCreateNodeIdentity(clientADir.dir);
    const clientB = identityMod.loadOrCreateNodeIdentity(clientBDir.dir);
    const clusterId = 'cluster-conc-01';
    const salt = crypto.randomBytes(32).toString('hex');

    insertClusterState(db.conn, { clusterId, centerNodeId: center.nodeId, salt, nowMs });
    const voucher = pairingMod.createPairingVoucher(db.conn, { clusterId, centerNodeId: center.nodeId, pubKeyFp: center.pubKeyFp, nowMs });
    const buildPayload = (node, displayName) =>
      JSON.stringify(buildPairingReq(pairingMod, { voucher, center, node, nowMs, displayName, locality: 'lan' }));

    const childScript = `
      import { DatabaseSync } from 'node:sqlite';
      const { redeemPairingVoucher } = await import(${JSON.stringify(CLUSTER_PAIRING_URL)});
      const conn = new DatabaseSync(process.argv[1]);
      conn.exec('PRAGMA busy_timeout = 5000;');
      try {
        const payload = JSON.parse(process.argv[2]);
        const res = redeemPairingVoucher(conn, payload);
        process.stdout.write(JSON.stringify({ ok: true, nodeId: res.peer.node_id ?? res.peer.nodeId }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      } finally {
        conn.close();
      }
    `;

    const runChild = (payload) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, dbPath, payload], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
          else resolve(JSON.parse(stdout.trim()));
        });
      });

    const [r1, r2] = await Promise.all([
      runChild(buildPayload(clientA, 'Client-A')),
      runChild(buildPayload(clientB, 'Client-B')),
    ]);
    const successes = [r1, r2].filter((r) => r.ok);
    const failures = [r1, r2].filter((r) => !r.ok);
    assert.equal(successes.length, 1, `expected exactly 1 success, got ${JSON.stringify([r1, r2])}`);
    assert.equal(failures.length, 1, `expected exactly 1 failure, got ${JSON.stringify([r1, r2])}`);
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM trusted_peers').get().cnt, 1);
  } finally {
    cleanup();
    centerDir.cleanup();
    clientADir.cleanup();
    clientBDir.cleanup();
  }
});

test('envelope: buildCanonicalPath rejects #fragment, .., and //, and sorts query pairs by UTF-8 code points', async () => {
  const { buildCanonicalPath } = await import(CLUSTER_ENVELOPE_URL);

  assert.equal(buildCanonicalPath('/v1/state'), '/v1/state');
  assert.equal(buildCanonicalPath('/v1/state?z=1&a=2&a=1'), '/v1/state?a=1&a=2&z=1');
  assert.equal(buildCanonicalPath('/v1/state?b=hello%20world&A=1'), '/v1/state?A=1&b=hello%20world');

  // UTF-8 code-point order: 'B' (0x42) < 'a' (0x61), unlike localeCompare
  assert.equal(buildCanonicalPath('/v1/q?a=1&B=2'), '/v1/q?B=2&a=1');

  assert.throws(() => buildCanonicalPath('/v1/state#frag'), /fragment|#/i);
  assert.throws(() => buildCanonicalPath('/v1/../etc/passwd'), /\.\./);
  assert.throws(() => buildCanonicalPath('/v1//state'), /\/\//);

  // Encoded path separators and traversal segments must be rejected fail-closed
  for (const badPath of ['/v1/..%2fadmin', '/v1/foo%2f..%2fbar', '/v1/foo%2f%2fbar', '/v1/..%5cadmin', '/v1/..\\admin', '/v1/%2e%2e/admin', '/v1/%ZZ']) {
    assert.throws(() => buildCanonicalPath(badPath));
  }
});

test('envelope: sign/verify succeeds, enforces 4-step fail-closed checks, never writes nonce on bad signature, and persists nonce across DB reopen', async () => {
  const identityMod = await import(CLUSTER_IDENTITY_URL);
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const envelopeMod = await import(CLUSTER_ENVELOPE_URL);
  const { db, dbPath, cleanup } = makeTestDb();
  const nowMs = 1_760_000_000_000;
  const ctx = await seedClusterAndPairClient({ db, identityMod, pairingMod, nowMs });

  try {
    const rawBody = Buffer.from(JSON.stringify({ scopeKey: 'github.com|default|acme/app' }), 'utf8');
    const sharedNonce = crypto.randomBytes(16).toString('hex');
    const envelope = envelopeMod.signEnvelope({
      method: 'POST',
      path: '/v1/dispatches/claim?z=9&a=1',
      rawBody,
      senderNodeId: ctx.client.nodeId,
      targetNodeId: ctx.center.nodeId,
      centerNodeId: ctx.center.nodeId,
      controlEpoch: 1,
      privKeyPem: ctx.client.privKeyPem,
      tsMs: nowMs + 15_000,
      nonce: sharedNonce,
    });
    assert.equal(envelope.proto, 1);
    assert.equal(rawSigLength(envelope.signature), 64);

    // 1. Bad signature MUST fail with BAD_SIGNATURE and MUST NOT insert into nonce_cache
    const badSigRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope: { ...envelope, signature: tamperSignature(envelope.signature) },
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(badSigRes.ok, false);
    assert.equal(badSigRes.code, 'BAD_SIGNATURE');
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM nonce_cache').get().cnt, 0);

    // 2. Tampered body, method, canonicalPath (cross-endpoint replay), wrong center/epoch, out-of-window ts
    const badBodyRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody: Buffer.from('{"tampered":true}', 'utf8'),
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(badBodyRes.ok, false);
    assert.equal(badBodyRes.code, 'BODY_HASH_MISMATCH');

    const badMethodRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'GET',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(badMethodRes.ok, false);
    assert.equal(badMethodRes.code, 'BAD_SIGNATURE');

    const badPathRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/cluster/salt?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(badPathRes.ok, false);
    assert.equal(badPathRes.code, 'BAD_SIGNATURE');

    const wrongCenterRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: 'node:ffffffffffffffff',
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(wrongCenterRes.ok, false);
    assert.equal(wrongCenterRes.code, 'WRONG_CENTER_NODE');

    const staleEpochRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 2,
      nowMs,
    });
    assert.equal(staleEpochRes.ok, false);
    assert.equal(staleEpochRes.code, 'STALE_CONTROL_EPOCH');

    const skewRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs: nowMs + 15_000 + 60_001,
    });
    assert.equal(skewRes.ok, false);
    assert.equal(skewRes.code, 'TS_OUT_OF_WINDOW');
    assert.equal(typeof skewRes.clockSkewMs, 'number');
    assert.ok(Math.abs(skewRes.clockSkewMs) > 60_000);

    // Strict proto === 1, numeric controlEpoch, and finite nowMs checks
    const baseVerify = { method: 'POST', path: '/v1/dispatches/claim?a=1&z=9', rawBody, localCenterNodeId: ctx.center.nodeId, localControlEpoch: 1 };
    for (const badProto of [true, '1', [1], 2, null]) {
      const r = envelopeMod.verifyEnvelope(db.conn, { ...baseVerify, envelope: { ...envelope, proto: badProto }, nowMs });
      assert.deepEqual([r.ok, r.code], [false, 'BAD_SIGNATURE']);
    }
    for (const badEpoch of [true, '1', [1]]) {
      const r = envelopeMod.verifyEnvelope(db.conn, { ...baseVerify, envelope: { ...envelope, controlEpoch: badEpoch }, nowMs });
      assert.deepEqual([r.ok, r.code], [false, 'STALE_CONTROL_EPOCH']);
    }
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null]) {
      const r = envelopeMod.verifyEnvelope(db.conn, { ...baseVerify, envelope, nowMs: badNow });
      assert.deepEqual([r.ok, r.code, r.clockSkewMs], [false, 'TS_OUT_OF_WINDOW', 0]);
    }

    // Still zero rows in nonce_cache after all rejected requests
    assert.equal(db.conn.prepare('SELECT COUNT(*) AS cnt FROM nonce_cache').get().cnt, 0);

    // Seed an expired nonce row and verify accepted verification prunes expired rows via idx_nonce_cache_expires
    db.conn
      .prepare('INSERT INTO nonce_cache (sender_node_id, nonce, expires_at, seen_at) VALUES (?, ?, ?, ?)')
      .run(ctx.client.nodeId, 'expired-nonce-0000', nowMs - 1, nowMs - 200_000);

    // 3. Same valid nonce still succeeds after bad-signature attempt, with reordered query
    const okRes = envelopeMod.verifyEnvelope(db.conn, {
      envelope,
      method: 'POST',
      path: '/v1/dispatches/claim?a=1&z=9',
      rawBody,
      localCenterNodeId: ctx.center.nodeId,
      localControlEpoch: 1,
      nowMs,
    });
    assert.equal(okRes.ok, true);
    assert.equal(
      db.conn.prepare('SELECT 1 FROM nonce_cache WHERE sender_node_id = ? AND nonce = ?').get(ctx.client.nodeId, 'expired-nonce-0000'),
      undefined
    );

    // Verify expires_at = Math.max(nowMs, tsMs) + 120_000 (positive clock skew window)
    const nonceRow = db.conn
      .prepare('SELECT expires_at FROM nonce_cache WHERE sender_node_id = ? AND nonce = ?')
      .get(ctx.client.nodeId, sharedNonce);
    assert.equal(nonceRow.expires_at, nowMs + 15_000 + 120_000);

    // 4. Close and reopen DB (simulate process restart) -> duplicate nonce within 60s still blocked
    db.close();
    const reopened = new DispatchDb(dbPath);
    try {
      const replayRes = envelopeMod.verifyEnvelope(reopened.conn, {
        envelope,
        method: 'POST',
        path: '/v1/dispatches/claim?a=1&z=9',
        rawBody,
        localCenterNodeId: ctx.center.nodeId,
        localControlEpoch: 1,
        nowMs: nowMs + 30_000,
      });
      assert.equal(replayRes.ok, false);
      assert.equal(replayRes.code, 'NONCE_REPLAY');

      // 5. Untrusted peer rejected
      const untrustedEnv = { ...envelope, senderNodeId: 'node:1111111111111111' };
      const untrustedRes = envelopeMod.verifyEnvelope(reopened.conn, {
        envelope: untrustedEnv,
        method: 'POST',
        path: '/v1/dispatches/claim?a=1&z=9',
        rawBody,
        localCenterNodeId: ctx.center.nodeId,
        localControlEpoch: 1,
        nowMs,
      });
      assert.equal(untrustedRes.ok, false);
      assert.equal(untrustedRes.code, 'UNTRUSTED_PEER');

      // 6. Revoke peer and verify subsequent envelope returns PEER_REVOKED
      const revokeRes = reopened.revokePeerAndRotateSalt(ctx.client.nodeId, { nowMs: nowMs + 1_000 });
      assert.equal(revokeRes.saltEpoch, 2);
      assert.notEqual(revokeRes.clusterSalt, ctx.salt);

      const freshAfterRevoke = envelopeMod.signEnvelope({
        method: 'GET',
        path: '/v1/cluster/salt',
        rawBody: Buffer.alloc(0),
        senderNodeId: ctx.client.nodeId,
        targetNodeId: ctx.center.nodeId,
        centerNodeId: ctx.center.nodeId,
        controlEpoch: 1,
        privKeyPem: ctx.client.privKeyPem,
        tsMs: nowMs + 2_000,
        nonce: crypto.randomBytes(16).toString('hex'),
      });
      const revokedRes = envelopeMod.verifyEnvelope(reopened.conn, {
        envelope: freshAfterRevoke,
        method: 'GET',
        path: '/v1/cluster/salt',
        rawBody: Buffer.alloc(0),
        localCenterNodeId: ctx.center.nodeId,
        localControlEpoch: 1,
        nowMs: nowMs + 2_000,
      });
      assert.equal(revokedRes.ok, false);
      assert.equal(revokedRes.code, 'PEER_REVOKED');
    } finally {
      reopened.close();
    }
  } finally {
    cleanup();
    ctx.cleanupIds();
  }
});

test('outgoing-files: blocks node.key and NODE.KEY by filename even without PEM header content', () => {
  const { dir, cleanup } = makeTmpDir('gtd-outgoing-nodekey-');
  try {
    const lowerKey = path.join(dir, 'node.key');
    const upperKey = path.join(dir, 'NODE.KEY');
    fs.writeFileSync(lowerKey, 'opaque-non-pem-bytes', 'utf8');
    fs.writeFileSync(upperKey, 'opaque-non-pem-bytes', 'utf8');

    assert.throws(() => readOutgoingFiles([lowerKey], { dataDir: path.join(dir, 'isolated-data') }), /密钥|凭证/);
    assert.throws(() => readOutgoingFiles([upperKey], { dataDir: path.join(dir, 'isolated-data') }), /密钥|凭证/);
  } finally {
    cleanup();
  }
});

test('pairingCode: encode/decode round-trip with optional displayName and strict JSON/wildcard helper reuse', async () => {
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const validFp = 'a1b2c3d4e5f60718'.repeat(4);
  const baseInput = {
    url: 'HTTPS://192.168.1.42:8443/',
    voucherId: 'voucher-1234-abcd',
    pairingToken: 'tok_secret_0123456789abcdef',
    pubKeyFp: validFp,
  };

  const codeNoName = pairingMod.encodePairingCode(baseInput);
  assert.equal(codeNoName.startsWith('gtd-pair://v1/'), true);
  assert.equal(codeNoName.includes('='), false);
  const decodedNoName = pairingMod.decodePairingCode(codeNoName);
  assert.deepEqual(decodedNoName, {
    v: 1,
    url: 'https://192.168.1.42:8443',
    voucherId: baseInput.voucherId,
    pairingToken: baseInput.pairingToken,
    pubKeyFp: validFp,
    displayName: '',
  });

  const codeWithName = pairingMod.encodePairingCode({ ...baseInput, displayName: '  Studio Control  ' });
  const decodedWithName = pairingMod.decodePairingCode(codeWithName);
  assert.deepEqual(decodedWithName, {
    v: 1,
    url: 'https://192.168.1.42:8443',
    voucherId: baseInput.voucherId,
    pairingToken: baseInput.pairingToken,
    pubKeyFp: validFp,
    displayName: 'Studio Control',
  });

  // isWildcardHost covers all wildcard forms and leaves concrete hosts false
  for (const wildcard of ['0.0.0.0', '::', '[::]', '::0', '[::0]', '0:0:0:0:0:0:0:0', '[0:0:0:0:0:0:0:0]', '::ffff:0.0.0.0']) {
    assert.equal(pairingMod.isWildcardHost(wildcard), true, `expected wildcard for ${wildcard}`);
  }
  for (const concrete of ['127.0.0.1', '::1', '[::1]', '192.168.1.10', 'control.local', '']) {
    assert.equal(pairingMod.isWildcardHost(concrete), false, `expected non-wildcard for ${concrete}`);
  }

  // server.mjs reuses assertStrictJsonText/parseStrictJson from pairing.mjs without duplicating implementation
  const serverSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'src/control/server.mjs'), 'utf8');
  assert.equal(serverSrc.includes('function assertStrictJsonText'), false);
  assert.equal(typeof pairingMod.assertStrictJsonText, 'function');
  assert.throws(() => pairingMod.assertStrictJsonText('{"a":1,"a":2}'), /Duplicate JSON key/i);
  assert.throws(() => pairingMod.assertStrictJsonText('{"__proto__":{}}'), /Forbidden prototype-pollution/i);
});

test('pairingCode: fail-closed rejects malformed, oversized, wildcard, non-HTTPS, and polluted inputs without echoing secrets', async () => {
  const pairingMod = await import(CLUSTER_PAIRING_URL);
  const validFp = '0123456789abcdef'.repeat(4);
  const secretTok = 'super-secret-pairing-token-value-987654';

  const makeCodeFromJson = (jsonStr) =>
    `gtd-pair://v1/${Buffer.from(jsonStr, 'utf8').toString('base64url')}`;

  const validObj = {
    v: 1,
    url: 'https://192.168.1.50:9443',
    voucherId: 'v-1',
    pairingToken: secretTok,
    pubKeyFp: validFp,
  };

  const fakePemHeader = ['-----BEGIN', 'PRIVATE KEY-----abc'].join(' ');
  const fakeSlackTok = ['xoxb', '123456789'].join('-');
  const fakeGhTok = ['ghp', 'a'.repeat(36)].join('_');
  const fakeGhPat = ['github', 'pat', 'b'.repeat(50)].join('_');
  const secretKeySentinel = 'secret-json-key-never-echo-998877';

  const badCodes = [
    '',
    'http://example.com',
    'gtd-pair://v2/' + Buffer.from(JSON.stringify(validObj)).toString('base64url'),
    ' ' + pairingMod.encodePairingCode(validObj),
    pairingMod.encodePairingCode(validObj) + ' ',
    pairingMod.encodePairingCode(validObj) + '=',
    'gtd-pair://v1/not valid!',
    // Non-canonical trailing bits in base64url (e.g. 'ab' -> 1 byte, 'b' has non-zero padding bits)
    'gtd-pair://v1/ab',
    // > 2048 UTF-8 bytes
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: 'x'.repeat(2050) })),
    // Duplicate JSON keys (including secret-like key name that must never be echoed)
    makeCodeFromJson(`{"v":1,"v":1,"url":"https://192.168.1.50:9443","voucherId":"v-1","pairingToken":"${secretTok}","pubKeyFp":"${validFp}"}`),
    makeCodeFromJson(`{"${secretKeySentinel}":1,"${secretKeySentinel}":2,"v":1,"url":"https://192.168.1.50:9443","voucherId":"v-1","pairingToken":"${secretTok}","pubKeyFp":"${validFp}"}`),
    // __proto__ / constructor / prototype
    makeCodeFromJson(`{"__proto__":{},"v":1,"url":"https://192.168.1.50:9443","voucherId":"v-1","pairingToken":"${secretTok}","pubKeyFp":"${validFp}"}`),
    // Unknown fields (privKey / ghToken / secret-like key name)
    makeCodeFromJson(JSON.stringify({ ...validObj, privKey: 'leak' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, ghToken: 'leak' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, [secretKeySentinel]: 'leak' })),
    // Wrong version
    makeCodeFromJson(JSON.stringify({ ...validObj, v: 2 })),
    makeCodeFromJson(JSON.stringify({ ...validObj, v: '1' })),
    // Non-HTTPS / embedded creds / query / fragment / backslash / non-root & dot-segment paths
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'http://192.168.1.50:9443' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://user:pass@192.168.1.50:9443' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443?q=1' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443#frag' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443\\bad' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443/subpath' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443/.' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443/..' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443/./' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443///' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://192.168.1.50:9443//' })),
    // Wildcard hosts
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://0.0.0.0:9443' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://[::]:9443' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://[::0]:9443' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, url: 'https://[0:0:0:0:0:0:0:0]:9443' })),
    // Empty url / empty or uppercase pubKeyFp
    makeCodeFromJson(JSON.stringify({ ...validObj, url: '' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pubKeyFp: '' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pubKeyFp: validFp.toUpperCase() })),
    // U+00B7 and control chars
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: 'bad\u00b7name' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: 'bad\x07name' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, voucherId: 'bad\u00b7id' })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pairingToken: `${secretTok}\u00b7` })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pairingToken: `${secretTok} space` })),
    // Embedded PEM private key headers / Slack / GitHub tokens
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: fakePemHeader })),
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: fakeSlackTok })),
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: fakeGhTok })),
    makeCodeFromJson(JSON.stringify({ ...validObj, displayName: fakeGhPat })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pairingToken: fakeGhTok })),
    makeCodeFromJson(JSON.stringify({ ...validObj, pairingToken: fakeSlackTok })),
    makeCodeFromJson(JSON.stringify({ ...validObj, voucherId: fakeGhTok })),
  ];

  for (const badCode of badCodes) {
    let caught = null;
    try {
      pairingMod.decodePairingCode(badCode);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected decodePairingCode to reject: ${badCode.slice(0, 60)}`);
    assert.equal(caught.message.includes(secretTok), false, 'error must never echo pairingToken');
    assert.equal(caught.message.includes(secretKeySentinel), false, 'error must never echo JSON key names');
    assert.equal(caught.message.includes(fakeSlackTok), false, 'error must never echo Slack token');
    assert.equal(caught.message.includes(fakeGhTok), false, 'error must never echo GitHub token');
    assert.equal(caught.message.includes(fakeGhPat), false, 'error must never echo GitHub PAT');
    assert.equal(caught.message.includes(fakePemHeader), false, 'error must never echo PEM header');
    if (badCode.length > 20) {
      assert.equal(caught.message.includes(badCode), false, 'error must never echo raw pairingCode');
    }
  }

  // encodePairingCode also rejects wildcard / http / dot-segment / multi-slash / secrets / uppercase fp / U+00B7 / oversized
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'https://0.0.0.0:9443' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'https://[::]:9443' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'http://192.168.1.50:9443' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'https://192.168.1.50:9443/.' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'https://192.168.1.50:9443/..' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, url: 'https://192.168.1.50:9443///' }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, displayName: fakePemHeader }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, displayName: fakeSlackTok }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, displayName: fakeGhTok }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, pairingToken: fakeGhTok }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, voucherId: fakeSlackTok }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, pubKeyFp: validFp.toUpperCase() }));
  assert.throws(() => pairingMod.encodePairingCode({ ...validObj, displayName: 'x'.repeat(129) }));
});
