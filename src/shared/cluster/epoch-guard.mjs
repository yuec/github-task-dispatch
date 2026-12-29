export const CLUSTER_ROLES = Object.freeze({
  CENTER: 'center',
  FENCED_STANDBY: 'fenced_standby',
  SPLIT_BRAIN_CONFLICT: 'split_brain_conflict',
});

export const VALID_CLUSTER_ROLES = new Set(Object.values(CLUSTER_ROLES));

export const FENCED_REASONS = Object.freeze({
  NONE: '',
  HIGHER_EPOCH: 'HIGHER_EPOCH',
  SAME_EPOCH_CENTER_CONFLICT: 'SAME_EPOCH_CENTER_CONFLICT',
  SPLIT_BRAIN_CONFLICT: 'SPLIT_BRAIN_CONFLICT',
  CLUSTER_IDENTITY_MISMATCH: 'CLUSTER_IDENTITY_MISMATCH',
});

export const VALID_FENCED_REASONS = new Set(Object.values(FENCED_REASONS));

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*(?:KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:KEY|CERTIFICATE)-----/gi;
const PEM_PHRASE_RE = /(?:PRIVATE KEY|PUBLIC KEY|ENCRYPTED PRIVATE KEY)/gi;
const SECRET_TOKEN_RE = /(xoxb|xapp|xoxe-1|xoxp)-[0-9A-Za-z-]{6,}|\bgh[opsur]_[A-Za-z0-9]{10,}|\bgithub_pat_[A-Za-z0-9_]{10,}/g;
const ABS_POSIX_PATH_RE = /(^|[\s"'=(:`\[{<,|])(?:\/(?:Users|home|var|tmp|etc|opt|srv|root|private)(?:\/[^\s"',;)}\]]*)?)/g;
const ABS_WIN_PATH_RE = /(^|[\s"'=(:`\[{<,|])(?:[A-Za-z]:\\[^\s"',;)}\]]*)/g;

const CONFLICT_STRING_FIELDS = [
  'reason',
  'source',
  'localNodeId',
  'remoteNodeId',
  'localCenterNodeId',
  'remoteCenterNodeId',
  'localClusterId',
  'remoteClusterId',
  'localBootId',
  'remoteBootId',
];

const CONFLICT_INT_FIELDS = [
  'localEpoch',
  'remoteEpoch',
  'maxKnownEpoch',
  'detectedAt',
  'httpsPort',
];

/**
 * Strip PEM blocks, tokens, and local filesystem paths from conflict diagnostic strings.
 */
export function sanitizeConflictText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  return text
    .replace(PEM_BLOCK_RE, '[REDACTED_PEM]')
    .replace(PEM_PHRASE_RE, '[REDACTED_KEY]')
    .replace(SECRET_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(ABS_POSIX_PATH_RE, '$1[REDACTED_PATH]')
    .replace(ABS_WIN_PATH_RE, '$1[REDACTED_PATH]')
    .slice(0, 256);
}

function normalizeFpPrefix(rawFp) {
  const clean = String(rawFp || '').trim().toLowerCase();
  return /^[0-9a-f]{16,64}$/.test(clean) ? clean.slice(0, 16) : '';
}

/**
 * Build a strictly allow-listed, sanitized diagnostic summary safe for `cluster_state.conflict_json`.
 */
export function sanitizeConflictSummary(conflict = {}, nowMs = Date.now()) {
  if (!conflict || typeof conflict !== 'object' || Array.isArray(conflict)) {
    return {};
  }
  const summary = {};
  for (const key of CONFLICT_STRING_FIELDS) {
    if (conflict[key] === undefined || conflict[key] === null) continue;
    const cleaned = sanitizeConflictText(conflict[key]);
    if (cleaned) summary[key] = cleaned;
  }
  for (const key of CONFLICT_INT_FIELDS) {
    const val = Number(conflict[key]);
    if (Number.isSafeInteger(val) && val >= 0) {
      summary[key] = val;
    }
  }
  const localFpPrefix = normalizeFpPrefix(conflict.localPubKeyFpPrefix || conflict.localPubKeyFp);
  if (localFpPrefix) summary.localPubKeyFpPrefix = localFpPrefix;
  const remoteFpPrefix = normalizeFpPrefix(conflict.remotePubKeyFpPrefix || conflict.remotePubKeyFp);
  if (remoteFpPrefix) summary.remotePubKeyFpPrefix = remoteFpPrefix;
  if (summary.detectedAt === undefined && Number.isFinite(Number(nowMs))) {
    summary.detectedAt = Math.floor(Number(nowMs));
  }
  return summary;
}

/**
 * Serialize a sanitized conflict diagnostic summary to JSON.
 */
export function serializeConflictJson(conflict = {}, nowMs = Date.now()) {
  return JSON.stringify(sanitizeConflictSummary(conflict, nowMs));
}

/**
 * Parse and validate optional `--max-known-epoch` input (non-negative safe integer).
 */
export function parseExplicitMaxKnownEpoch(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid --max-known-epoch "${raw}": expected a non-negative integer`);
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid --max-known-epoch "${raw}": expected a non-negative integer`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`Invalid --max-known-epoch "${raw}": expected a non-negative integer`);
    }
    return parsed;
  }
  throw new Error(`Invalid --max-known-epoch "${String(raw)}": expected a non-negative integer`);
}

/**
 * Compute monotonic next `control_epoch` for manual `dispatch control claim` takeover.
 */
export function computeNextClaimEpoch({
  controlEpoch = 1,
  maxKnownEpoch = 1,
  explicitMaxKnownEpoch = undefined,
} = {}) {
  const curEpoch = Number.isSafeInteger(Number(controlEpoch)) && Number(controlEpoch) >= 1
    ? Number(controlEpoch)
    : 1;
  const curMax = Number.isSafeInteger(Number(maxKnownEpoch)) && Number(maxKnownEpoch) >= 1
    ? Number(maxKnownEpoch)
    : 1;
  const parsedExplicit = parseExplicitMaxKnownEpoch(explicitMaxKnownEpoch);
  const base = Math.max(curEpoch, curMax, parsedExplicit ?? 0);
  return base + 1;
}

/**
 * Pure epoch-fence decision matrix. Never fences on unverified inputs.
 */
export function evaluateEpochObservation({
  localState,
  incoming,
  localNodeId = '',
  localPubKeyFp = '',
  localBootId = '',
  verified = false,
  source = 'envelope',
  nowMs = Date.now(),
} = {}) {
  if (!verified) {
    return { action: 'reject_unverified', fence: false, splitBrain: false };
  }
  const incomingEpoch = Number(incoming?.controlEpoch);
  if (!Number.isSafeInteger(incomingEpoch) || incomingEpoch < 1) {
    return { action: 'reject_invalid_epoch', fence: false, splitBrain: false };
  }

  const localEpoch = Number(localState?.controlEpoch || 1);
  const localMax = Number(localState?.maxKnownEpoch || localEpoch || 1);
  const localCenter = String(localState?.centerNodeId || '').trim();
  const incomingCenter = String(incoming?.centerNodeId || '').trim();
  const remoteNodeId = String(incoming?.nodeId || incoming?.senderNodeId || '').trim();
  const remoteFp = String(incoming?.pubKeyFp || '').trim().toLowerCase();
  const remoteBootId = String(incoming?.instanceBootId || '').trim();
  const cleanLocalNode = String(localNodeId || localCenter || '').trim();

  if (incomingEpoch < localEpoch) {
    return { action: 'ignore_stale', fence: false, splitBrain: false };
  }

  if (incomingEpoch > localEpoch) {
    return {
      action: 'fence',
      fence: true,
      splitBrain: false,
      clusterRole: CLUSTER_ROLES.FENCED_STANDBY,
      fencedReason: FENCED_REASONS.HIGHER_EPOCH,
      maxKnownEpoch: Math.max(localMax, localEpoch, incomingEpoch),
      conflict: sanitizeConflictSummary(
        {
          reason: FENCED_REASONS.HIGHER_EPOCH,
          source,
          localNodeId: cleanLocalNode,
          remoteNodeId,
          localCenterNodeId: localCenter,
          remoteCenterNodeId: incomingCenter,
          localEpoch,
          remoteEpoch: incomingEpoch,
          localPubKeyFp,
          remotePubKeyFp: remoteFp,
          localBootId,
          remoteBootId,
        },
        nowMs
      ),
    };
  }

  if (incomingCenter && localCenter && incomingCenter !== localCenter) {
    return {
      action: 'fence',
      fence: true,
      splitBrain: false,
      clusterRole: CLUSTER_ROLES.FENCED_STANDBY,
      fencedReason: FENCED_REASONS.SAME_EPOCH_CENTER_CONFLICT,
      maxKnownEpoch: Math.max(localMax, localEpoch),
      conflict: sanitizeConflictSummary(
        {
          reason: FENCED_REASONS.SAME_EPOCH_CENTER_CONFLICT,
          source,
          localNodeId: cleanLocalNode,
          remoteNodeId,
          localCenterNodeId: localCenter,
          remoteCenterNodeId: incomingCenter,
          localEpoch,
          remoteEpoch: incomingEpoch,
          localPubKeyFp,
          remotePubKeyFp: remoteFp,
          localBootId,
          remoteBootId,
        },
        nowMs
      ),
    };
  }

  if (cleanLocalNode && remoteNodeId && remoteNodeId === cleanLocalNode) {
    if (localPubKeyFp && remoteFp && remoteFp !== String(localPubKeyFp).trim().toLowerCase()) {
      return { action: 'ignore_fp_mismatch', fence: false, splitBrain: false };
    }
    if (localBootId && remoteBootId && remoteBootId !== String(localBootId).trim()) {
      return {
        action: 'split_brain',
        fence: true,
        splitBrain: true,
        clusterRole: CLUSTER_ROLES.SPLIT_BRAIN_CONFLICT,
        fencedReason: FENCED_REASONS.SPLIT_BRAIN_CONFLICT,
        maxKnownEpoch: Math.max(localMax, localEpoch),
        conflict: sanitizeConflictSummary(
          {
            reason: FENCED_REASONS.SPLIT_BRAIN_CONFLICT,
            source,
            localNodeId: cleanLocalNode,
            remoteNodeId,
            localCenterNodeId: localCenter,
            remoteCenterNodeId: incomingCenter,
            localEpoch,
            remoteEpoch: incomingEpoch,
            localPubKeyFp,
            remotePubKeyFp: remoteFp,
            localBootId,
            remoteBootId,
          },
          nowMs
        ),
      };
    }
  }

  return { action: 'ok', fence: false, splitBrain: false };
}
