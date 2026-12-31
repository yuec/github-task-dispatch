import { buildScopeId, resolveScopeComponents, resolveSubscriptionScopeKey } from './scope-key.mjs';

export const LIFECYCLE_MODES = Object.freeze(['resident', 'ephemeral']);
export const SPECIALIST_CLEANUP_POLICIES = Object.freeze(['archive', 'keep']);
export const DEFAULT_SPECIALIST_MAX_ROUNDS = 2;

export const EPHEMERAL_SPECIALIST_ERROR_CODES = Object.freeze([
  'EPHEMERAL_BIND_FORBIDDEN',
  'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
  'EPHEMERAL_DELETE_POLICY_FORBIDDEN',
  'EPHEMERAL_POOL_FORBIDDEN',
  'LIFECYCLE_IMMUTABLE',
]);

const EPHEMERAL_ERROR_CODE_SET = new Set(EPHEMERAL_SPECIALIST_ERROR_CODES);
const AUTHOR_ROLES = new Set(['worker', 'planner']);

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

function makeSpecialistError(status, code, message) {
  return Object.assign(new Error(message), { status, code, errorCode: code });
}

export function isEphemeralSpecialistErrorCode(code) {
  return EPHEMERAL_ERROR_CODE_SET.has(cleanStr(code));
}

export function normalizeLifecycle(raw) {
  return cleanStr(raw).toLowerCase() === 'ephemeral' ? 'ephemeral' : 'resident';
}

export function isEphemeralSpecialist(sub) {
  return Boolean(sub && typeof sub === 'object' && normalizeLifecycle(sub.lifecycle) === 'ephemeral');
}

export function resolveTargetSubscriptionId(raw = {}, validRoles = []) {
  const explicitId = cleanStr(raw?.id);
  if (explicitId) return explicitId;
  const scope = resolveScopeComponents(raw, { allowSubscriptionOverride: true });
  if (!scope) return '';
  const roleRaw = cleanStr(raw?.role || 'custom').toLowerCase();
  const role = Array.isArray(validRoles) && validRoles.includes(roleRaw) ? roleRaw : 'custom';
  const unit = cleanStr(raw?.unit || role || 'Agent');
  const unitSlug = unit.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return `sub:${buildScopeId(scope.scopeKey)}:${unitSlug}`;
}

export function normalizeSpecialistConfig(raw = {}, { allowDeleteFallback = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawPolicy = cleanStr(src.cleanupPolicy).toLowerCase();
  if (rawPolicy === 'delete' && !allowDeleteFallback) {
    throw makeSpecialistError(
      400,
      'EPHEMERAL_DELETE_POLICY_FORBIDDEN',
      'Ephemeral specialist cleanupPolicy "delete" is forbidden; use "archive" or "keep".'
    );
  }
  const cleanupPolicy = rawPolicy === 'keep' ? 'keep' : 'archive';

  let maxRounds = DEFAULT_SPECIALIST_MAX_ROUNDS;
  if (src.maxRounds !== undefined && src.maxRounds !== null && src.maxRounds !== '') {
    const num = Number(src.maxRounds);
    if (Number.isFinite(num)) {
      maxRounds = Math.max(1, Math.min(10, Math.trunc(num)));
    }
  }

  const rawTemplate = cleanStr(src.builtinTemplate).toLowerCase();
  const builtinTemplate = rawTemplate === 'challenger' ? 'challenger' : '';

  return {
    readOnly: true,
    triggerStage: 'stage:judge',
    cleanupPolicy,
    maxRounds,
    builtinTemplate,
  };
}

export function projectSpecialistConfig(raw = {}) {
  return normalizeSpecialistConfig(raw, { allowDeleteFallback: true });
}

export function getBuiltinChallengerTemplate(opts = {}) {
  const src = opts && typeof opts === 'object' ? opts : {};
  const scope = resolveScopeComponents(src, { allowSubscriptionOverride: true });
  const scopeKey = cleanStr(scope?.scopeKey || src.scopeKey);
  const repo = cleanStr(scope?.repo || src.repo);
  const id = cleanStr(src.id) || (scopeKey ? `sub:${buildScopeId(scopeKey)}:challenger` : '');
  const specialist = normalizeSpecialistConfig({
    ...(src.specialist && typeof src.specialist === 'object' ? src.specialist : {}),
    cleanupPolicy: src.cleanupPolicy ?? src.specialist?.cleanupPolicy ?? 'archive',
    maxRounds: src.maxRounds ?? src.specialist?.maxRounds ?? DEFAULT_SPECIALIST_MAX_ROUNDS,
    builtinTemplate: 'challenger',
  });

  return {
    ...(id ? { id } : {}),
    ...(scopeKey ? { scopeKey } : {}),
    ...(scope?.gitHost ? { gitHost: scope.gitHost } : {}),
    ...(scope?.accountId ? { accountId: scope.accountId } : {}),
    ...(scope?.githubAccountId ? { githubAccountId: scope.githubAccountId } : {}),
    repo,
    name: 'Challenger',
    unit: 'Challenger',
    role: 'custom',
    enabled: Boolean(src.enabled === true),
    routeMode: 'ephemeral',
    conversationId: '',
    nodeId: cleanStr(src.nodeId),
    hostId: cleanStr(src.hostId),
    model: cleanStr(src.model) || 'pro',
    fallbackModels: Array.isArray(src.fallbackModels) ? src.fallbackModels.map(cleanStr).filter(Boolean) : [],
    poolMembers: [],
    lifecycle: 'ephemeral',
    specialist,
  };
}

export function evaluateHeterogeneityWarning(challengerSub, residentSubs = [], { centerHostId = '' } = {}) {
  const cleanCenterHost = cleanStr(centerHostId).toLowerCase();
  const challengerHost = cleanStr(challengerSub?.hostId || cleanCenterHost).toLowerCase();
  const challengerModel = cleanStr(challengerSub?.model);
  const emptyResult = {
    sameHostModel: false,
    matchedUnit: '',
    hostId: challengerHost,
    model: challengerModel,
    message: '',
  };
  if (!challengerSub || typeof challengerSub !== 'object' || !challengerHost || !challengerModel) {
    return emptyResult;
  }

  const targetScope = resolveSubscriptionScopeKey(challengerSub);
  const challengerModelLower = challengerModel.toLowerCase();

  for (const sub of Array.isArray(residentSubs) ? residentSubs : []) {
    if (!sub || typeof sub !== 'object' || sub.enabled === false || isEphemeralSpecialist(sub)) continue;
    const subScope = resolveSubscriptionScopeKey(sub);
    if (targetScope && (!subScope || subScope !== targetScope)) continue;
    if (!targetScope && subScope) continue;
    const subRole = cleanStr(sub.role).toLowerCase();
    if (!AUTHOR_ROLES.has(subRole)) continue;

    const members = Array.isArray(sub.poolMembers) ? sub.poolMembers : [];
    const candidates =
      sub.routeMode === 'pool' || members.length > 0
        ? members
            .filter((m) => m && m.enabled !== false)
            .map((m) => ({
              unit: cleanStr(m.unit || sub.unit || sub.name || subRole),
              hostId: cleanStr(m.hostId || sub.hostId || cleanCenterHost).toLowerCase(),
              model: cleanStr(m.model || sub.model),
            }))
        : [
            {
              unit: cleanStr(sub.unit || sub.name || subRole),
              hostId: cleanStr(sub.hostId || cleanCenterHost).toLowerCase(),
              model: cleanStr(sub.model),
            },
          ];

    for (const candidate of candidates) {
      if (!candidate.hostId || !candidate.model) continue;
      if (candidate.hostId === challengerHost && candidate.model.toLowerCase() === challengerModelLower) {
        const matchedUnit = candidate.unit || 'Worker';
        return {
          sameHostModel: true,
          matchedUnit,
          hostId: challengerHost,
          model: challengerModel,
          message: `Challenger 当前与 ${matchedUnit} 使用相同宿主（${challengerHost}）与模型（${challengerModel}），难以提供独立挑战视角；建议切换为不同宿主或模型。`,
        };
      }
    }
  }

  return emptyResult;
}

export function assertEphemeralSpecialistValid(sub) {
  if (!isEphemeralSpecialist(sub)) return;

  if (cleanStr(sub.conversationId)) {
    throw makeSpecialistError(
      400,
      'EPHEMERAL_BIND_FORBIDDEN',
      'Ephemeral specialist cannot bind a fixed conversation window.'
    );
  }

  const routeMode = cleanStr(sub.routeMode);
  if (sub.routeMode !== undefined && (typeof sub.routeMode !== 'string' || routeMode !== 'ephemeral')) {
    throw makeSpecialistError(
      400,
      'EPHEMERAL_ROUTE_MODE_FORBIDDEN',
      `Ephemeral specialist requires routeMode "ephemeral" (received "${routeMode}").`
    );
  }

  if (Array.isArray(sub.poolMembers) && sub.poolMembers.length > 0) {
    throw makeSpecialistError(
      400,
      'EPHEMERAL_POOL_FORBIDDEN',
      'Ephemeral specialist cannot declare poolMembers.'
    );
  }

  normalizeSpecialistConfig(sub.specialist);
}

export function assertEphemeralSpecialistTransition(existing, incoming) {
  const hasExisting = Boolean(existing && typeof existing === 'object');
  const prevLifecycle = hasExisting ? normalizeLifecycle(existing.lifecycle) : 'resident';
  const hasIncomingLifecycle =
    Boolean(incoming && typeof incoming === 'object') &&
    incoming.lifecycle !== undefined &&
    incoming.lifecycle !== null &&
    cleanStr(incoming.lifecycle) !== '';

  if (!hasExisting) {
    return { lifecycle: hasIncomingLifecycle ? normalizeLifecycle(incoming.lifecycle) : 'resident' };
  }

  if (!hasIncomingLifecycle) {
    return { lifecycle: prevLifecycle };
  }

  const rawNext = cleanStr(incoming.lifecycle).toLowerCase();
  const nextLifecycle = normalizeLifecycle(rawNext);
  if (rawNext !== prevLifecycle || nextLifecycle !== prevLifecycle) {
    throw makeSpecialistError(
      409,
      'LIFECYCLE_IMMUTABLE',
      `Subscription lifecycle cannot transition between "${prevLifecycle}" and "${rawNext || nextLifecycle}".`
    );
  }

  return { lifecycle: prevLifecycle };
}

export function assertEphemeralSpecialistBindForbidden(sub, _opts = {}) {
  if (!isEphemeralSpecialist(sub)) return;
  throw makeSpecialistError(
    409,
    'EPHEMERAL_BIND_FORBIDDEN',
    'Ephemeral specialist cannot be bound to a fixed window or switch window mode.'
  );
}
