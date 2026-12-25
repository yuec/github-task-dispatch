import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ED25519_OID = '1.3.101.112';
const CN_OID = '2.5.4.3';
const EXT_KEY_USAGE_OID = '2.5.29.37';
const EXT_BASIC_CONSTRAINTS_OID = '2.5.29.19';
const EXT_KEY_USAGE_BITS_OID = '2.5.29.15';
const EXT_SAN_OID = '2.5.29.17';
const EKU_SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1';

function assertEd25519KeyObject(keyObj, label = 'key') {
  if (!keyObj || keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `Unsupported ${label} asymmetricKeyType "${keyObj?.asymmetricKeyType || 'unknown'}": expected ed25519`
    );
  }
  return keyObj;
}

function toPublicKeyObject(publicKey) {
  if (!publicKey) {
    throw new Error('Ed25519 public key is required');
  }
  const keyObj =
    typeof publicKey === 'string' || Buffer.isBuffer(publicKey)
      ? crypto.createPublicKey(publicKey)
      : publicKey;
  return assertEd25519KeyObject(keyObj, 'public key');
}

function toPrivateKeyObject(privateKey) {
  if (!privateKey) {
    throw new Error('Ed25519 private key is required');
  }
  const keyObj =
    typeof privateKey === 'string' || Buffer.isBuffer(privateKey)
      ? crypto.createPrivateKey(privateKey)
      : privateKey;
  return assertEd25519KeyObject(keyObj, 'private key');
}

export function decodeEd25519Signature(signature) {
  if (Buffer.isBuffer(signature)) {
    return signature;
  }
  const text = String(signature || '').trim();
  if (!text) return Buffer.alloc(0);
  if (/^[0-9a-f]{128}$/i.test(text)) {
    return Buffer.from(text, 'hex');
  }
  return Buffer.from(text, 'base64');
}

/**
 * Compute lowercase hex SHA-256 fingerprint of an Ed25519 SPKI DER public key.
 */
export function computePublicKeyFingerprint(publicKey) {
  const keyObj = toPublicKeyObject(publicKey);
  const spkiDer = keyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spkiDer).digest('hex');
}

/**
 * Derive deterministic nodeId ('node:' + first 16 hex chars of pubKeyFp).
 */
export function deriveNodeId(pubKeyFp) {
  const norm = String(pubKeyFp || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(norm)) {
    throw new Error('Invalid pubKeyFp: expected 64-character lowercase hex SHA-256 digest');
  }
  return `node:${norm.slice(0, 16)}`;
}

function ensurePrivateIdentityDir(identityDir) {
  let stat = null;
  try {
    stat = fs.lstatSync(identityDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked identity directory: ${identityDir}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Identity path exists and is not a directory: ${identityDir}`);
    }
    if ((stat.mode & 0o777) !== 0o700) {
      throw new Error(
        `Insecure identity directory permissions on ${identityDir}: expected 0o700, got 0o${(stat.mode & 0o777).toString(8)}`
      );
    }
    return;
  }

  fs.mkdirSync(identityDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(identityDir, 0o700);
}

function writePrivateFileAtomic(filePath, content, mode = 0o600) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function checkNoSymlinkIfExists(targetPath, label) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlinked ${label}: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Load or create this node's Ed25519 identity under `<dataDir>/identity/{node.key,node.pub}`
 * with fail-closed symlink and permission checks (dir 0o700, private key mode & 0o077 === 0).
 */
export function loadOrCreateNodeIdentity(dataDir) {
  const cleanDataDir = String(dataDir || '').trim();
  if (!cleanDataDir) {
    throw new Error('dataDir is required to load or create node identity');
  }

  const resolvedDataDir = path.resolve(cleanDataDir);
  const identityDir = path.join(resolvedDataDir, 'identity');
  const keyPath = path.join(identityDir, 'node.key');
  const pubPath = path.join(identityDir, 'node.pub');

  ensurePrivateIdentityDir(identityDir);

  const keyStat = checkNoSymlinkIfExists(keyPath, 'node private key');
  const pubStat = checkNoSymlinkIfExists(pubPath, 'node public key');

  if (keyStat) {
    if (!keyStat.isFile()) {
      throw new Error(`Node private key path is not a regular file: ${keyPath}`);
    }
    if ((keyStat.mode & 0o077) !== 0) {
      throw new Error(
        `Insecure node private key permissions on ${keyPath}: expected 0o600, got 0o${(keyStat.mode & 0o777).toString(8)}`
      );
    }

    const privKeyPem = fs.readFileSync(keyPath, 'utf8');
    const privObj = toPrivateKeyObject(privKeyPem);
    const derivedPubObj = assertEd25519KeyObject(crypto.createPublicKey(privObj), 'derived public key');
    const derivedPubPem = derivedPubObj.export({ type: 'spki', format: 'pem' }).toString();
    const pubKeyFp = computePublicKeyFingerprint(derivedPubObj);

    let pubKeyPem = derivedPubPem;
    if (pubStat) {
      if (!pubStat.isFile()) {
        throw new Error(`Node public key path is not a regular file: ${pubPath}`);
      }
      const existingPubPem = fs.readFileSync(pubPath, 'utf8');
      const existingFp = computePublicKeyFingerprint(existingPubPem);
      if (existingFp !== pubKeyFp) {
        throw new Error(`Public key mismatch between ${pubPath} and ${keyPath}`);
      }
      pubKeyPem = existingPubPem;
    } else {
      writePrivateFileAtomic(pubPath, derivedPubPem, 0o644);
    }

    return {
      nodeId: deriveNodeId(pubKeyFp),
      pubKeyFp,
      pubKeyPem,
      privKeyPem,
      identityDir,
      keyPath,
      pubPath,
    };
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pubKeyFp = computePublicKeyFingerprint(publicKey);

  writePrivateFileAtomic(keyPath, privKeyPem, 0o600);
  writePrivateFileAtomic(pubPath, pubKeyPem, 0o644);

  return {
    nodeId: deriveNodeId(pubKeyFp),
    pubKeyFp,
    pubKeyPem,
    privKeyPem,
    identityDir,
    keyPath,
    pubPath,
  };
}

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(oidStr) {
  const parts = String(oidStr).split('.').map((p) => Number(p));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${oidStr}`);
  }
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    if (val === 0) {
      out.push(0);
      continue;
    }
    const sub = [];
    while (val > 0) {
      sub.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < sub.length - 1; j += 1) {
      sub[j] |= 0x80;
    }
    out.push(...sub);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(ms) {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const pad2 = (n) => String(n).padStart(2, '0');
  const rest =
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    pad2(d.getUTCSeconds()) +
    'Z';
  if (year >= 1950 && year < 2050) {
    return derTag(0x17, Buffer.from(`${pad2(year % 100)}${rest}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, '0')}${rest}`, 'ascii'));
}

function parseIpv4Bytes(ip) {
  const octets = ip.split('.').map((s) => Number(s));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return Buffer.from(octets);
}

function parseIpv6Bytes(ip) {
  const clean = ip.toLowerCase();
  if (clean.includes('%')) {
    throw new Error(`Zone IDs are not allowed in SAN IPv6 address: ${ip}`);
  }
  const halves = clean.split('::');
  if (halves.length > 2) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }

  const expandPart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) throw new Error(`Invalid IPv6 address: ${ip}`);
        const v4 = parseIpv4Bytes(tok);
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) throw new Error(`Invalid IPv6 address: ${ip}`);
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = expandPart(halves[0]);
  const right = halves.length === 2 ? expandPart(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) throw new Error(`Invalid IPv6 address: ${ip}`);
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) throw new Error(`Invalid IPv6 address: ${ip}`);
    groups = left;
  }

  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    buf.writeUInt16BE(groups[i], i * 2);
  }
  return buf;
}

function buildSanExtension(extraIps = []) {
  const sanItems = [];
  const seenDns = new Set(['localhost']);
  const seenIps = new Set();

  // dNSName [2] IMPLICIT IA5String
  sanItems.push(derTag(0x82, Buffer.from('localhost', 'ascii')));

  const ipCandidates = ['127.0.0.1', '::1', ...(Array.isArray(extraIps) ? extraIps : [])];
  for (const rawEntry of ipCandidates) {
    const entry = String(rawEntry || '').trim();
    if (!entry) continue;
    const ipType = net.isIP(entry);
    let ipBuf = null;
    if (ipType === 4) {
      ipBuf = parseIpv4Bytes(entry);
    } else if (ipType === 6) {
      ipBuf = parseIpv6Bytes(entry);
    } else if (!seenDns.has(entry)) {
      throw new Error(`Invalid IP address in extraIps: ${entry}`);
    }
    if (ipBuf) {
      const hex = ipBuf.toString('hex');
      if (seenIps.has(hex)) continue;
      seenIps.add(hex);
      // iPAddress [7] IMPLICIT OCTET STRING
      sanItems.push(derTag(0x87, ipBuf));
    }
  }

  return derSeq(derOid(EXT_SAN_OID), derTag(0x04, derSeq(...sanItems)));
}

function derToPem(certDer) {
  const b64 = certDer.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * Construct a pure-JS RFC 8410 self-signed X.509 v3 TLS certificate using the node's Ed25519 keypair.
 */
export function createSelfSignedTlsCert({
  privKeyPem,
  pubKeyPem,
  nodeId = '',
  extraIps = [],
  nowMs = Date.now(),
} = {}) {
  const privKey = toPrivateKeyObject(privKeyPem);
  const derivedPubKey = assertEd25519KeyObject(crypto.createPublicKey(privKey), 'derived public key');
  const pubKey = pubKeyPem ? toPublicKeyObject(pubKeyPem) : derivedPubKey;

  const pubKeyFp = computePublicKeyFingerprint(pubKey);
  const derivedFp = computePublicKeyFingerprint(derivedPubKey);
  if (pubKeyFp !== derivedFp) {
    throw new Error('Public key does not match private key when creating self-signed TLS certificate');
  }

  const derivedNodeId = deriveNodeId(pubKeyFp);
  const effectiveNodeId = String(nodeId || derivedNodeId).trim();
  if (effectiveNodeId !== derivedNodeId) {
    throw new Error(`nodeId mismatch: expected ${derivedNodeId}, got ${effectiveNodeId}`);
  }

  const serialBytes = crypto.randomBytes(16);
  // Ensure positive non-zero DER INTEGER without needing a leading 0x00 byte
  serialBytes[0] = (serialBytes[0] & 0x7f) || 0x01;
  const serialHex = serialBytes.toString('hex');

  // RFC 8410: Ed25519 AlgorithmIdentifier MUST omit parameters (no 05 00 NULL)
  const ed25519AlgId = derSeq(derOid(ED25519_OID));
  const name = derSeq(derSet(derSeq(derOid(CN_OID), derTag(0x0c, Buffer.from(effectiveNodeId, 'utf8')))));

  const notBeforeMs = nowMs - 5 * 60_000;
  const notAfterMs = nowMs + 365 * 24 * 60 * 60_000;
  const validity = derSeq(derTime(notBeforeMs), derTime(notAfterMs));

  const spkiDer = pubKey.export({ type: 'spki', format: 'der' });

  const extBasicConstraints = derSeq(
    derOid(EXT_BASIC_CONSTRAINTS_OID),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSeq())
  );
  const extKeyUsage = derSeq(
    derOid(EXT_KEY_USAGE_BITS_OID),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derTag(0x03, Buffer.from([0x07, 0x80])))
  );
  const extExtendedKeyUsage = derSeq(
    derOid(EXT_KEY_USAGE_OID),
    derTag(0x04, derSeq(derOid(EKU_SERVER_AUTH_OID)))
  );
  const extSan = buildSanExtension(extraIps);

  const extensions = derTag(
    0xa3,
    derSeq(extBasicConstraints, extKeyUsage, extExtendedKeyUsage, extSan)
  );

  const tbsCertificate = derSeq(
    derTag(0xa0, derTag(0x02, Buffer.from([0x02]))), // version v3 (2)
    derTag(0x02, serialBytes),
    ed25519AlgId,
    name,
    validity,
    name,
    spkiDer,
    extensions
  );

  const signature = crypto.sign(null, tbsCertificate, privKey);
  const signatureValue = derTag(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
  const certDer = derSeq(tbsCertificate, ed25519AlgId, signatureValue);

  return {
    certPem: derToPem(certDer),
    certDer,
    pubKeyFp,
    notBefore: new Date(notBeforeMs).toISOString(),
    notAfter: new Date(notAfterMs).toISOString(),
    serialHex,
  };
}
