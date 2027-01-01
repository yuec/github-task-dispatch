import * as React from 'react';
import type { EphemeralSpecialistProjection, SubscriptionConfig } from '@/types';
import { buildGuestDesks, type GuestDesk } from '@/lib/ephemeral-specialist';

/** Matches the 240ms enter/exit fade declared in office.css. */
export const GUEST_DESK_FADE_MS = 240;

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

/**
 * In-flight ephemeral guests join the office as regular desks. A departing guest stays
 * mounted for one 240ms fade (data-leaving) so the room never snaps; with reduced motion
 * it is removed immediately and the office returns to its resident desks.
 */
export function useGuestDesks(
  specialists: EphemeralSpecialistProjection[] | undefined,
  subscriptions: Map<string, SubscriptionConfig>,
  titles?: Record<number, string>
): GuestDesk[] {
  const live = React.useMemo(
    () => buildGuestDesks(specialists, subscriptions, titles),
    [specialists, subscriptions, titles]
  );
  const [leaving, setLeaving] = React.useState<GuestDesk[]>([]);
  const prevRef = React.useRef<GuestDesk[]>([]);
  const timersRef = React.useRef<Array<ReturnType<typeof setTimeout>>>([]);

  React.useEffect(() => {
    const liveIds = new Set(live.map((d) => d.agent.subscriptionId));
    const gone = prevRef.current.filter((d) => !liveIds.has(d.agent.subscriptionId));
    prevRef.current = live;
    const goneIds = new Set(gone.map((d) => d.agent.subscriptionId));
    setLeaving((prev) => {
      const kept = prev.filter((d) => !liveIds.has(d.agent.subscriptionId) && !goneIds.has(d.agent.subscriptionId));
      if (gone.length && !prefersReducedMotion()) return [...kept, ...gone.map((d) => ({ ...d, leaving: true }))];
      return kept.length === prev.length ? prev : kept;
    });
    if (!gone.length) return;
    const timer = setTimeout(() => {
      setLeaving((prev) => prev.filter((d) => !goneIds.has(d.agent.subscriptionId)));
    }, GUEST_DESK_FADE_MS);
    timersRef.current.push(timer);
  }, [live]);

  React.useEffect(() => () => timersRef.current.forEach(clearTimeout), []);

  return React.useMemo(() => {
    const liveIds = new Set(live.map((d) => d.agent.subscriptionId));
    return [...live, ...leaving.filter((d) => !liveIds.has(d.agent.subscriptionId))];
  }, [live, leaving]);
}
