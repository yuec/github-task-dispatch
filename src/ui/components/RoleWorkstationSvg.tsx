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
  sm: 'h-10 w-16',
  md: 'h-11 aspect-[32/20]',
};

function PixelViewportFrame({ accent }: { accent: string }) {
  return (
    <>
      <rect x="0" y="0" width="32" height="20" fill="#0f172a" />
      <rect x="1" y="1" width="30" height="16" fill="#131d33" />
      <rect x="0" y="17" width="32" height="3" fill="#1e293b" />
      <rect x="1" y="1" width="30" height="1" fill={accent} opacity="0.22" />
    </>
  );
}

export function RoleWorkstationSvg({
  role,
  busy = false,
  size = 'sm',
  className,
}: RoleWorkstationSvgProps) {
  const sizeClass = SIZE_CLASSES[size];
  const frameClass = cn(
    sizeClass,
    'shrink-0 overflow-hidden rounded-md border border-slate-700/80 bg-slate-950 shadow-xs dark:border-slate-600/80',
    className
  );

  if (role === 'control') {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
      >
        <PixelViewportFrame accent="#818cf8" />
        {/* Signal tower */}
        <rect x="5" y="7" width="2" height="10" fill="#64748b" />
        <rect x="3" y="15" width="6" height="2" fill="#475569" />
        <rect
          x="5"
          y="5"
          width="2"
          height="2"
          fill={busy ? '#818cf8' : '#4f46e5'}
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        {/* Expanding pixel radio waves */}
        <g className={busy ? 'gtd-px-wave-1' : undefined} opacity={busy ? 1 : 0.25}>
          <rect x="3" y="4" width="1" height="2" fill="#a5b4fc" />
          <rect x="8" y="4" width="1" height="2" fill="#a5b4fc" />
          <rect x="4" y="3" width="4" height="1" fill="#a5b4fc" />
        </g>
        {busy && (
          <g className="gtd-px-wave-2">
            <rect x="1" y="3" width="1" height="3" fill="#6366f1" />
            <rect x="10" y="3" width="1" height="3" fill="#6366f1" />
            <rect x="3" y="1" width="6" height="1" fill="#6366f1" />
          </g>
        )}
        {/* Control console & indicator LEDs */}
        <rect x="10" y="11" width="10" height="6" fill="#334155" />
        <rect x="11" y="12" width="6" height="3" fill="#1e1b4b" />
        <rect
          x="12"
          y="13"
          width="1"
          height="1"
          fill="#38bdf8"
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        <rect
          x="14"
          y="13"
          width="1"
          height="1"
          fill="#4ade80"
          className={busy ? 'gtd-px-node-2' : undefined}
        />
        <rect
          x="18"
          y="12"
          width="1"
          height="1"
          fill={busy ? '#f43f5e' : '#64748b'}
          className={busy ? 'gtd-px-cursor' : undefined}
        />
        {/* Pixel commander with headset */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="22" y="4" width="5" height="1" fill="#818cf8" />
          <rect x="26" y="6" width="2" height="3" fill="#6366f1" />
          <rect x="20" y="8" width="2" height="1" fill="#c7d2fe" />
          <rect x="22" y="5" width="4" height="4" fill="#fde68a" />
          <rect x="23" y="6" width="1" height="1" fill="#0f172a" />
          <rect x="21" y="9" width="6" height="6" fill="#4338ca" />
          <rect x="22" y="11" width="1" height="1" fill="#fde047" />
          <rect
            x="19"
            y="11"
            width="2"
            height="1"
            fill="#fde68a"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'planner') {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
      >
        <PixelViewportFrame accent="#38bdf8" />
        {/* Blueprint / Kanban board */}
        <rect x="2" y="2" width="16" height="12" fill="#0c4a6e" />
        <rect x="2" y="2" width="16" height="1" fill="#38bdf8" />
        <rect x="2" y="13" width="16" height="1" fill="#0284c7" />
        <rect x="4" y="14" width="1" height="3" fill="#475569" />
        <rect x="15" y="14" width="1" height="3" fill="#475569" />
        {/* Blueprint grid */}
        <rect x="7" y="4" width="1" height="8" fill="#0369a1" />
        <rect x="12" y="4" width="1" height="8" fill="#0369a1" />
        <rect x="4" y="7" width="12" height="1" fill="#0369a1" />
        {/* Sequentially lit nodes + links */}
        <rect
          x="4"
          y="4"
          width="2"
          height="2"
          fill="#38bdf8"
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        <rect x="6" y="5" width="3" height="1" fill="#7dd3fc" />
        <rect
          x="9"
          y="5"
          width="2"
          height="2"
          fill="#bae6fd"
          className={busy ? 'gtd-px-node-2' : undefined}
        />
        <rect x="11" y="8" width="2" height="1" fill="#7dd3fc" />
        <rect
          x="13"
          y="9"
          width="2"
          height="2"
          fill="#38bdf8"
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        {/* Moving pixel pointer */}
        <rect
          x="6"
          y="8"
          width="2"
          height="2"
          fill={busy ? '#fde047' : '#7dd3fc'}
          className={busy ? 'gtd-px-pointer' : undefined}
        />
        {/* Pixel planner */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="22" y="4" width="5" height="2" fill="#0284c7" />
          <rect x="22" y="6" width="4" height="3" fill="#fde68a" />
          <rect x="23" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="21" y="9" width="6" height="6" fill="#0369a1" />
          <rect x="23" y="9" width="2" height="1" fill="#e0f2fe" />
          <rect
            x="18"
            y="10"
            width="3"
            height="1"
            fill="#fde68a"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'sensor') {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
      >
        <PixelViewportFrame accent="#f59e0b" />
        {/* Radar monitor */}
        <rect x="2" y="3" width="15" height="12" fill="#1e293b" />
        <rect x="7" y="15" width="5" height="2" fill="#475569" />
        <rect x="3" y="4" width="13" height="10" fill="#052e16" />
        {/* Radar crosshair */}
        <rect x="9" y="4" width="1" height="10" fill="#14532d" />
        <rect x="3" y="9" width="13" height="1" fill="#14532d" />
        {/* Sweeping sector beam */}
        <g className={busy ? 'gtd-px-radar' : undefined}>
          <rect x="9" y="5" width="1" height="4" fill="#4ade80" />
          <rect x="10" y="6" width="2" height="2" fill="#22c55e" opacity="0.7" />
        </g>
        {/* Blinking target blips */}
        <rect
          x="12"
          y="6"
          width="2"
          height="2"
          fill="#fbbf24"
          className={busy ? 'gtd-px-blip' : undefined}
        />
        <rect
          x="5"
          y="11"
          width="1"
          height="1"
          fill="#f59e0b"
          className={busy ? 'gtd-px-node-2' : undefined}
        />
        {/* Pixel scout */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="21" y="4" width="6" height="2" fill="#d97706" />
          <rect x="20" y="6" width="3" height="1" fill="#fde047" />
          <rect x="21" y="6" width="5" height="3" fill="#fde68a" />
          <rect x="22" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="20" y="9" width="6" height="6" fill="#b45309" />
          <rect x="22" y="9" width="2" height="6" fill="#f59e0b" />
          <rect
            x="18"
            y="11"
            width="2"
            height="1"
            fill="#fde68a"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'worker') {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
      >
        <PixelViewportFrame accent="#10b981" />
        {/* Desk */}
        <rect x="2" y="14" width="28" height="2" fill="#475569" />
        <rect x="3" y="16" width="2" height="2" fill="#334155" />
        <rect x="27" y="16" width="2" height="2" fill="#334155" />
        {/* Glowing monitor */}
        <rect x="3" y="4" width="13" height="9" fill="#334155" />
        <rect x="8" y="13" width="3" height="1" fill="#64748b" />
        <rect x="4" y="5" width="11" height="7" fill="#06281e" />
        {/* Code lines & blinking cursor */}
        <rect
          x="5"
          y="6"
          width="6"
          height="1"
          fill="#34d399"
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        <rect
          x="5"
          y="8"
          width="8"
          height="1"
          fill="#6ee7b7"
          className={busy ? 'gtd-px-node-2' : undefined}
        />
        <rect x="5" y="10" width="4" height="1" fill="#10b981" />
        <rect
          x="10"
          y="10"
          width="1"
          height="1"
          fill="#a7f3d0"
          className={busy ? 'gtd-px-cursor' : undefined}
        />
        {/* Keyboard */}
        <rect x="12" y="13" width="6" height="1" fill="#94a3b8" />
        {/* Busy spark pixels */}
        {busy && (
          <>
            <rect x="15" y="3" width="1" height="1" fill="#fde047" className="gtd-px-spark" />
            <rect x="17" y="4" width="1" height="1" fill="#34d399" className="gtd-px-spark" />
          </>
        )}
        {/* Pixel developer */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="21" y="4" width="5" height="2" fill="#10b981" />
          <rect x="20" y="5" width="1" height="2" fill="#059669" />
          <rect x="21" y="6" width="5" height="3" fill="#fde68a" />
          <rect x="22" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="20" y="9" width="6" height="5" fill="#059669" />
          <rect x="21" y="10" width="4" height="3" fill="#10b981" />
          <rect
            x="17"
            y="12"
            width="2"
            height="1"
            fill="#fde68a"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
          <rect
            x="19"
            y="13"
            width="2"
            height="1"
            fill="#fcd34d"
            className={busy ? 'gtd-px-hand-r' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'judge') {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
      >
        <PixelViewportFrame accent="#f43f5e" />
        {/* Scale pillar & base */}
        <rect x="9" y="5" width="2" height="11" fill="#94a3b8" />
        <rect x="6" y="15" width="8" height="2" fill="#64748b" />
        {/* Tilting pixel balance scale */}
        <g className={busy ? 'gtd-px-scale' : undefined}>
          <rect x="4" y="6" width="12" height="1" fill="#e2e8f0" />
          <rect x="4" y="7" width="1" height="3" fill="#94a3b8" />
          <rect x="2" y="10" width="5" height="2" fill="#fb7185" />
          <rect x="15" y="7" width="1" height="3" fill="#94a3b8" />
          <rect x="13" y="10" width="5" height="2" fill="#c084fc" />
        </g>
        {/* Verification checkmark */}
        <g className={busy ? 'gtd-px-node-1' : undefined} opacity={busy ? 1 : 0.4}>
          <rect x="17" y="6" width="1" height="1" fill="#4ade80" />
          <rect x="18" y="7" width="1" height="1" fill="#4ade80" />
          <rect x="19" y="6" width="1" height="1" fill="#4ade80" />
          <rect x="20" y="5" width="1" height="1" fill="#4ade80" />
        </g>
        {/* Pixel judge */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="23" y="3" width="5" height="2" fill="#e11d48" />
          <rect x="23" y="5" width="4" height="3" fill="#fde68a" />
          <rect x="24" y="6" width="1" height="1" fill="#0f172a" />
          <rect x="22" y="8" width="6" height="7" fill="#9f1239" />
          <rect x="24" y="8" width="2" height="2" fill="#ffe4e6" />
          <rect
            x="19"
            y="10"
            width="3"
            height="1"
            fill="#fde68a"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  // Custom role: Pixel robot + jittering antenna + blinking visor
  return (
    <svg
      viewBox="0 0 32 20"
      shapeRendering="crispEdges"
      className={frameClass}
      aria-hidden="true"
    >
      <PixelViewportFrame accent="#22d3ee" />
      <rect x="4" y="15" width="24" height="2" fill="#334155" />
      <g className={busy ? 'gtd-px-antenna' : undefined}>
        <rect x="15" y="3" width="2" height="2" fill="#94a3b8" />
        <rect x="15" y="1" width="2" height="2" fill={busy ? '#22d3ee' : '#475569'} />
      </g>
      <rect x="10" y="5" width="12" height="6" fill="#475569" />
      <rect x="11" y="6" width="10" height="4" fill="#0f172a" />
      <g className={busy ? 'gtd-px-eye' : undefined}>
        <rect x="13" y="7" width="2" height="2" fill="#38bdf8" />
        <rect x="17" y="7" width="2" height="2" fill="#38bdf8" />
      </g>
      <rect x="11" y="11" width="10" height="4" fill="#64748b" />
      <rect
        x="14"
        y="12"
        width="4"
        height="2"
        fill={busy ? '#22d3ee' : '#334155'}
        className={busy ? 'gtd-px-node-1' : undefined}
      />
      <rect
        x="8"
        y="11"
        width="2"
        height="3"
        fill="#94a3b8"
        className={busy ? 'gtd-px-hand-l' : undefined}
      />
      <rect
        x="22"
        y="11"
        width="2"
        height="3"
        fill="#94a3b8"
        className={busy ? 'gtd-px-hand-r' : undefined}
      />
    </svg>
  );
}
