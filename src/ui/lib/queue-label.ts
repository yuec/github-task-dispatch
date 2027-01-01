import type { AgentActiveTask, AgentPendingTask } from '@/types';

export type QueueJob = AgentActiveTask | AgentPendingTask;

/**
 * Determine whether a queued or active job requires human/blocked attention.
 * Real blocked states always take precedence over pure dependency waiting.
 */
export function needsAttention(task: QueueJob, blocked: ReadonlySet<number>): boolean {
  return (
    blocked.has(task.number) ||
    Boolean(task.progress?.isBlocked) ||
    task.stage === 'stage:blocked' ||
    task.stage === 'stage:human-gate'
  );
}

/**
 * Format a compact, non-alarming queue summary splitting ready items, dependency waits,
 * true blocked items, and channel messages.
 */
export function queueLabel(tasks: AgentPendingTask[], blocked: ReadonlySet<number>, inbox = 0): string {
  let pending = 0;
  let waitingDep = 0;
  let held = 0;
  for (const task of tasks) {
    if (needsAttention(task, blocked)) held += 1;
    else if (task.dependencyState === 'blocked') waitingDep += 1;
    else pending += 1;
  }
  return [
    pending && `${pending} 待办`,
    waitingDep && `${waitingDep} 等依赖`,
    held && `${held} 阻塞`,
    inbox && `${inbox} 消息`,
  ]
    .filter(Boolean)
    .join(' / ');
}

/**
 * Format the discrete phase or dependency-wait status for a task bubble.
 * Caps blocker issue references at 2 items to prevent horizontal overflow on 360px screens.
 */
export function phaseText(task: QueueJob, blocked: ReadonlySet<number>): string {
  const p = task.progress;
  const steps = p?.stepIndex > 0 && p.stepIndex <= p.totalSteps ? `${p.stepIndex}/${p.totalSteps}` : '';
  if (needsAttention(task, blocked)) {
    return ['阻塞', steps].filter(Boolean).join(' ');
  }
  if (task.dependencyState === 'blocked') {
    const blockerNums = Array.isArray(task.blockedByOpen)
      ? task.blockedByOpen
          .map((ref) => Number(ref?.number))
          .filter((num) => Number.isFinite(num) && num > 0)
      : [];
    if (blockerNums.length === 0) return '等依赖';
    const preview = blockerNums.slice(0, 2).map((n) => `#${n}`).join('、');
    return blockerNums.length > 2
      ? `等前置 ${preview} 等 ${blockerNums.length} 项`
      : `等前置 ${preview}`;
  }
  const label = p?.stageLabel || task.stage;
  return [label, steps].filter(Boolean).join(' ');
}

/**
 * Read optional stale cross-stage lease projection marker without altering shared types.ts.
 */
export function isStaleCrossStageLeaseTask(task: unknown): boolean {
  return Boolean(
    task &&
      typeof task === 'object' &&
      (task as { isStaleCrossStageLease?: unknown }).isStaleCrossStageLease === true
  );
}
