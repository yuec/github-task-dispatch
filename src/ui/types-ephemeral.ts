// Ephemeral specialist (lifecycle: 'ephemeral') UI projections mirrored from
// src/shared/ephemeral-specialist-projection.mjs. Secrets (conversationId/sessionId)
// are stripped server-side and must never be rendered even if present.

export type RoleLifecycle = 'resident' | 'ephemeral';

/** Only archive and keep are allowed; delete is forbidden on every path. */
export type SpecialistCleanupPolicy = 'archive' | 'keep';

export interface SpecialistConfig {
  readOnly: boolean;
  triggerStage: string;
  cleanupPolicy: SpecialistCleanupPolicy;
  maxRounds: number;
  builtinTemplate?: string;
}

export interface SpecialistHeterogeneityWarning {
  sameHostModel: boolean;
  matchedUnit: string;
  hostId: string;
  model: string;
  message: string;
}

export interface EphemeralActiveGuest {
  active: boolean;
  scopeKey: string;
  subscriptionId: string;
  unit: string;
  issueNumber: number;
  round: number;
  maxRounds: number;
  headSha: string;
  status: string;
  deadlineMs: number;
}

export interface EphemeralSpecialistProjection {
  subscriptionId: string;
  scopeKey: string;
  repo: string;
  name: string;
  unit: string;
  enabled: boolean;
  isTemplate: boolean;
  lifecycle: 'ephemeral';
  routeMode: 'ephemeral';
  hostId: string;
  nodeId: string;
  model: string;
  fallbackModels: string[];
  specialist: SpecialistConfig;
  heterogeneityWarning: SpecialistHeterogeneityWarning | null;
  activeGuest: EphemeralActiveGuest | null;
}

export interface EphemeralReceipt {
  scopeKey: string;
  repo: string;
  issueNumber: number;
  subscriptionId: string;
  unit: string;
  verdict: string;
  round: number;
  maxRounds: number;
  headSha: string;
  heterogeneityWarning: SpecialistHeterogeneityWarning | null;
  cleanupStatus: string;
  status: string;
  errorCode: string;
  summary: string;
  createdAtMs: number;
}
