import * as React from 'react';
import type { RoleKind } from '@/types';
import { cn } from '@/lib/utils';

interface RoleWorkstationSvgProps {
  role: RoleKind;
  busy?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md', string> = {
  sm: 'h-6 w-10',
  md: 'h-10 w-16',
};

export function RoleWorkstationSvg({
  role,
  busy = false,
  size = 'sm',
  className,
}: RoleWorkstationSvgProps) {
  const sizeClass = SIZE_CLASSES[size];

  if (role === 'control') {
    return (
      <svg
        viewBox="0 0 64 40"
        className={cn(sizeClass, 'shrink-0 text-indigo-600 dark:text-indigo-400', className)}
        aria-hidden="true"
      >
        {/* Desk / console */}
        <rect x="6" y="30" width="52" height="3" rx="1.5" fill="currentColor" opacity="0.22" />
        {/* Control console screen */}
        <rect
          x="14"
          y="16"
          width="20"
          height="13"
          rx="2"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <line x1="18" y1="21" x2="26" y2="21" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="18" y1="25" x2="30" y2="25" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity="0.65" />
        {/* Operator character */}
        <g className={busy ? 'gtd-ws-bob' : undefined}>
          <circle cx="44" cy="14" r="4.2" fill="currentColor" fillOpacity="0.85" />
          <path
            d="M37 29 C37 23 51 23 51 29"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle
            cx="38"
            cy="24"
            r="1.6"
            fill="currentColor"
            className={busy ? 'gtd-ws-type-l' : undefined}
          />
        </g>
        {/* Signal beacon */}
        <circle
          cx="24"
          cy="10"
          r="2.2"
          fill="currentColor"
          className={busy ? 'gtd-ws-pulse' : undefined}
          opacity={busy ? 1 : 0.35}
        />
        {busy && (
          <path
            d="M17 11 C19 7 29 7 31 11"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            className="gtd-ws-pulse"
          />
        )}
      </svg>
    );
  }

  if (role === 'planner') {
    return (
      <svg
        viewBox="0 0 64 40"
        className={cn(sizeClass, 'shrink-0 text-sky-600 dark:text-sky-400', className)}
        aria-hidden="true"
      >
        {/* Blueprint board */}
        <rect
          x="8"
          y="7"
          width="32"
          height="22"
          rx="2.5"
          fill="currentColor"
          fillOpacity="0.1"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        {/* Graph nodes + connecting path */}
        <path
          d="M15 14 L24 14 L24 22 L33 22"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={busy ? 'gtd-ws-flow' : undefined}
        />
        <circle
          cx="15"
          cy="14"
          r="2.3"
          fill="currentColor"
          className={busy ? 'gtd-ws-pulse' : undefined}
        />
        <circle cx="24" cy="14" r="2" fill="currentColor" opacity="0.7" />
        <circle
          cx="33"
          cy="22"
          r="2.3"
          fill="currentColor"
          className={busy ? 'gtd-ws-pulse' : undefined}
        />
        {/* Planner character */}
        <g className={busy ? 'gtd-ws-bob' : undefined}>
          <circle cx="50" cy="15" r="4.2" fill="currentColor" fillOpacity="0.85" />
          <path
            d="M43 32 C43 24 57 24 57 32"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <line
            x1="45"
            y1="25"
            x2="38"
            y2="21"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            className={busy ? 'gtd-ws-type-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'sensor') {
    return (
      <svg
        viewBox="0 0 64 40"
        className={cn(sizeClass, 'shrink-0 text-amber-600 dark:text-amber-400', className)}
        aria-hidden="true"
      >
        {/* Radar base */}
        <path
          d="M12 31 L24 31 M18 31 L18 25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle
          cx="22"
          cy="18"
          r="10"
          fill="currentColor"
          fillOpacity="0.08"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        <circle cx="22" cy="18" r="5" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.45" />
        {/* Sweep beam */}
        <line
          x1="22"
          y1="18"
          x2="29"
          y2="12"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          className={busy ? 'gtd-ws-sweep' : undefined}
        />
        <circle
          cx="26"
          cy="14"
          r="1.6"
          fill="currentColor"
          className={busy ? 'gtd-ws-pulse' : undefined}
          opacity={busy ? 1 : 0.4}
        />
        {/* Sensor operator */}
        <g className={busy ? 'gtd-ws-bob' : undefined}>
          <circle cx="48" cy="15" r="4.2" fill="currentColor" fillOpacity="0.85" />
          <path
            d="M41 32 C41 24 55 24 55 32"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </g>
      </svg>
    );
  }

  if (role === 'worker') {
    return (
      <svg
        viewBox="0 0 64 40"
        className={cn(sizeClass, 'shrink-0 text-emerald-600 dark:text-emerald-400', className)}
        aria-hidden="true"
      >
        {/* Desk */}
        <rect x="6" y="31" width="52" height="3" rx="1.5" fill="currentColor" opacity="0.22" />
        {/* Monitor */}
        <rect
          x="10"
          y="10"
          width="22"
          height="15"
          rx="2"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <line x1="21" y1="25" x2="21" y2="30" stroke="currentColor" strokeWidth="1.5" />
        {/* Code lines on monitor */}
        <line
          x1="14"
          y1="15"
          x2="24"
          y2="15"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          className={busy ? 'gtd-ws-flow' : undefined}
        />
        <line x1="14" y1="19" x2="28" y2="19" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" opacity="0.7" />
        {/* Developer character */}
        <g className={busy ? 'gtd-ws-bob' : undefined}>
          <circle cx="45" cy="14" r="4.2" fill="currentColor" fillOpacity="0.85" />
          <path
            d="M38 30 C38 23 52 23 52 30"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          {/* Typing hands */}
          <circle
            cx="37"
            cy="28"
            r="1.7"
            fill="currentColor"
            className={busy ? 'gtd-ws-type-l' : undefined}
          />
          <circle
            cx="42"
            cy="28"
            r="1.7"
            fill="currentColor"
            className={busy ? 'gtd-ws-type-r' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'judge') {
    return (
      <svg
        viewBox="0 0 64 40"
        className={cn(sizeClass, 'shrink-0 text-purple-600 dark:text-purple-400', className)}
        aria-hidden="true"
      >
        {/* Scale pillar */}
        <line x1="23" y1="10" x2="23" y2="32" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="15" y1="32" x2="31" y2="32" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        {/* Tilting beam */}
        <g className={busy ? 'gtd-ws-tilt' : undefined}>
          <line x1="11" y1="14" x2="35" y2="14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M11 14 L8 22 L14 22 Z" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.25" />
          <path d="M35 14 L32 22 L38 22 Z" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.25" />
        </g>
        {/* Judge character */}
        <g className={busy ? 'gtd-ws-bob' : undefined}>
          <circle cx="49" cy="14" r="4.2" fill="currentColor" fillOpacity="0.85" />
          <path
            d="M42 32 C42 24 56 24 56 32"
            fill="currentColor"
            fillOpacity="0.28"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </g>
        {/* Verification check */}
        <path
          d="M47 26 L49 28 L53 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={busy ? 'gtd-ws-pulse' : undefined}
        />
      </svg>
    );
  }

  // Custom role workstation
  return (
    <svg
      viewBox="0 0 64 40"
      className={cn(sizeClass, 'shrink-0 text-slate-600 dark:text-slate-400', className)}
      aria-hidden="true"
    >
      <rect x="8" y="31" width="48" height="3" rx="1.5" fill="currentColor" opacity="0.22" />
      <rect
        x="20"
        y="13"
        width="24"
        height="16"
        rx="4"
        fill="currentColor"
        fillOpacity="0.14"
        stroke="currentColor"
        strokeWidth="1.4"
        className={busy ? 'gtd-ws-bob' : undefined}
      />
      <line x1="32" y1="8" x2="32" y2="13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle
        cx="32"
        cy="7"
        r="2"
        fill="currentColor"
        className={busy ? 'gtd-ws-pulse' : undefined}
      />
      <circle cx="27" cy="21" r="1.7" fill="currentColor" />
      <circle cx="37" cy="21" r="1.7" fill="currentColor" />
    </svg>
  );
}
