import * as React from 'react';
import type { RoleKind } from '@/types';
import { cn } from '@/lib/utils';

export type RoleWorkstationSize = 'xs' | 'sm' | 'md';

interface RoleWorkstationSvgProps {
  role: RoleKind;
  busy?: boolean;
  size?: RoleWorkstationSize;
  className?: string;
}

const SIZE_CLASSES: Record<RoleWorkstationSize, string> = {
  xs: 'h-6 aspect-[32/20]',
  sm: 'h-7 aspect-[32/20]',
  md: 'h-11 aspect-[32/20]',
};

function PixelViewportFrame({ accent }: { accent: string }) {
  return (
    <>
      <rect x="1" y="17" width="30" height="1" fill="currentColor" opacity="0.18" />
      <rect x="2" y="17" width="28" height="1" fill={accent} opacity="0.12" />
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
    'shrink-0 overflow-hidden rounded-md bg-transparent',
    className
  );
  const svgMeta = {
    'data-role': role,
    'data-busy': busy ? 'true' : 'false',
    'data-size': size,
  };

  if (role === 'control') {
    if (!busy) {
      // Idle control: relaxing with a steaming coffee mug
      return (
        <svg
          viewBox="0 0 32 20"
          shapeRendering="crispEdges"
          className={frameClass}
          aria-hidden="true"
          {...svgMeta}
        >
          <PixelViewportFrame accent="#6366f1" />
          {/* Dimmed signal tower */}
          <rect x="4" y="9" width="2" height="8" fill="#64748b" opacity="0.65" />
          <rect x="3" y="15" width="4" height="2" fill="#475569" opacity="0.7" />
          <rect x="4" y="7" width="2" height="2" fill="#6366f1" opacity="0.6" />
          {/* Rising pixel coffee steam */}
          <g className="gtd-px-idle-steam-1">
            <rect x="11" y="7" width="1" height="2" fill="#94a3b8" />
            <rect x="12" y="5" width="1" height="2" fill="#64748b" />
          </g>
          <g className="gtd-px-idle-steam-2">
            <rect x="14" y="6" width="1" height="2" fill="#94a3b8" />
            <rect x="13" y="4" width="1" height="1" fill="#64748b" />
          </g>
          {/* Coffee mug + commander relaxing */}
          <g className="gtd-px-idle-bob">
            <rect x="11" y="10" width="4" height="4" fill="#cbd5e1" />
            <rect x="11" y="10" width="4" height="1" fill="#78350f" />
            <rect x="10" y="11" width="1" height="2" fill="#94a3b8" />
            <rect x="20" y="4" width="5" height="1" fill="#6366f1" />
            <rect x="24" y="5" width="2" height="3" fill="#4f46e5" />
            <rect x="19" y="5" width="1" height="3" fill="#1e293b" />
            <rect x="20" y="5" width="4" height="4" fill="#f5b864" />
            <rect x="21" y="6" width="1" height="1" fill="#0f172a" />
            <rect x="19" y="9" width="6" height="6" fill="#4338ca" />
            <rect x="20" y="11" width="1" height="1" fill="#fde047" />
            <rect x="15" y="11" width="4" height="1" fill="#d97706" />
            <rect x="20" y="15" width="2" height="2" fill="#334155" />
            <rect x="23" y="15" width="2" height="2" fill="#334155" />
          </g>
        </svg>
      );
    }

    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#6366f1" />
        {/* Signal tower */}
        <rect x="5" y="7" width="2" height="10" fill="#64748b" />
        <rect x="3" y="15" width="6" height="2" fill="#475569" />
        <rect
          x="5"
          y="5"
          width="2"
          height="2"
          fill={busy ? '#6366f1' : '#4f46e5'}
          className={busy ? 'gtd-px-node-1' : undefined}
        />
        {/* Expanding pixel radio waves */}
        <g className={busy ? 'gtd-px-wave-1' : undefined} opacity={busy ? 1 : 0.45}>
          <rect x="3" y="4" width="1" height="2" fill="#6366f1" />
          <rect x="8" y="4" width="1" height="2" fill="#6366f1" />
          <rect x="4" y="3" width="4" height="1" fill="#6366f1" />
        </g>
        {busy && (
          <g className="gtd-px-wave-2">
            <rect x="1" y="3" width="1" height="3" fill="#4f46e5" />
            <rect x="10" y="3" width="1" height="3" fill="#4f46e5" />
            <rect x="3" y="1" width="6" height="1" fill="#4f46e5" />
          </g>
        )}
        {/* Control console & indicator LEDs */}
        <rect x="10" y="11" width="10" height="6" fill="#475569" />
        <rect x="10" y="15" width="10" height="2" fill="#334155" />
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
          fill={busy ? '#f43f5e' : '#94a3b8'}
          className={busy ? 'gtd-px-cursor' : undefined}
        />
        {/* Pixel commander with headset */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="22" y="4" width="5" height="1" fill="#6366f1" />
          <rect x="26" y="6" width="2" height="3" fill="#4f46e5" />
          <rect x="20" y="8" width="2" height="1" fill="#4338ca" />
          <rect x="21" y="5" width="1" height="3" fill="#1e293b" />
          <rect x="22" y="5" width="4" height="4" fill="#f5b864" />
          <rect x="23" y="6" width="1" height="1" fill="#0f172a" />
          <rect x="21" y="9" width="6" height="6" fill="#4338ca" />
          <rect x="22" y="11" width="1" height="1" fill="#fde047" />
          <rect x="22" y="15" width="2" height="2" fill="#334155" />
          <rect x="25" y="15" width="2" height="2" fill="#334155" />
          <rect
            x="19"
            y="11"
            width="2"
            height="1"
            fill="#d97706"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'planner') {
    if (!busy) {
      // Idle planner: resting chin on hand, daydreaming with floating "..." bubble
      return (
        <svg
          viewBox="0 0 32 20"
          shapeRendering="crispEdges"
          className={frameClass}
          aria-hidden="true"
          {...svgMeta}
        >
          <PixelViewportFrame accent="#0ea5e9" />
          {/* Dimmed blueprint board */}
          <rect x="2" y="5" width="10" height="9" fill="#0c4a6e" opacity="0.65" />
          <rect x="2" y="5" width="10" height="1" fill="#0284c7" opacity="0.7" />
          <rect x="4" y="14" width="1" height="3" fill="#475569" opacity="0.7" />
          <rect x="9" y="14" width="1" height="3" fill="#475569" opacity="0.7" />
          <rect x="4" y="8" width="5" height="1" fill="#38bdf8" opacity="0.55" />
          {/* Daydreaming "..." thought bubble */}
          <g className="gtd-px-idle-dots">
            <rect x="22" y="2" width="8" height="4" fill="#0284c7" />
            <rect x="23" y="3" width="1" height="1" fill="#bae6fd" />
            <rect x="25" y="3" width="1" height="1" fill="#bae6fd" />
            <rect x="27" y="3" width="1" height="1" fill="#bae6fd" />
            <rect x="21" y="6" width="1" height="1" fill="#38bdf8" />
          </g>
          {/* Pixel planner resting chin on hand */}
          <g className="gtd-px-idle-bob">
            <rect x="15" y="5" width="5" height="2" fill="#0284c7" />
            <rect x="19" y="7" width="1" height="3" fill="#1e293b" />
            <rect x="15" y="7" width="4" height="3" fill="#f5b864" />
            <rect x="16" y="8" width="1" height="1" fill="#0f172a" />
            <rect x="14" y="10" width="6" height="5" fill="#0369a1" />
            <rect x="16" y="10" width="2" height="1" fill="#bae6fd" />
            <rect x="13" y="10" width="2" height="2" fill="#d97706" />
            <rect x="14" y="9" width="1" height="1" fill="#f5b864" />
            <rect x="15" y="15" width="2" height="2" fill="#334155" />
            <rect x="18" y="15" width="2" height="2" fill="#334155" />
          </g>
        </svg>
      );
    }

    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#0ea5e9" />
        {/* Blueprint / Kanban board */}
        <rect x="2" y="2" width="16" height="12" fill="#0c4a6e" />
        <rect x="2" y="2" width="16" height="1" fill="#0284c7" />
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
          <rect x="26" y="6" width="1" height="3" fill="#1e293b" />
          <rect x="22" y="6" width="4" height="3" fill="#f5b864" />
          <rect x="23" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="21" y="9" width="6" height="6" fill="#0369a1" />
          <rect x="23" y="9" width="2" height="1" fill="#bae6fd" />
          <rect x="22" y="15" width="2" height="2" fill="#334155" />
          <rect x="25" y="15" width="2" height="2" fill="#334155" />
          <rect
            x="18"
            y="10"
            width="2"
            height="1"
            fill="#d97706"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
          <rect
            x="20"
            y="10"
            width="1"
            height="1"
            fill="#0284c7"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'sensor') {
    if (!busy) {
      // Idle sensor: dozing off with gentle head nod and floating "z" pixels
      return (
        <svg
          viewBox="0 0 32 20"
          shapeRendering="crispEdges"
          className={frameClass}
          aria-hidden="true"
          {...svgMeta}
        >
          <PixelViewportFrame accent="#d97706" />
          {/* Quiet radar monitor */}
          <rect x="2" y="6" width="10" height="9" fill="#475569" opacity="0.7" />
          <rect x="5" y="15" width="4" height="2" fill="#334155" opacity="0.7" />
          <rect x="3" y="7" width="8" height="7" fill="#052e16" />
          <rect x="6" y="7" width="1" height="7" fill="#14532d" />
          <rect x="3" y="10" width="8" height="1" fill="#14532d" />
          {/* Floating Zzz pixels */}
          <g className="gtd-px-idle-zzz-1">
            <rect x="23" y="5" width="3" height="1" fill="#f59e0b" />
            <rect x="24" y="6" width="1" height="1" fill="#f59e0b" />
            <rect x="23" y="7" width="3" height="1" fill="#d97706" />
          </g>
          <g className="gtd-px-idle-zzz-2">
            <rect x="27" y="2" width="3" height="1" fill="#fbbf24" />
            <rect x="28" y="3" width="1" height="1" fill="#fbbf24" />
            <rect x="27" y="4" width="3" height="1" fill="#f59e0b" />
          </g>
          {/* Dozing pixel scout */}
          <g className="gtd-px-idle-nod">
            <rect x="16" y="5" width="6" height="2" fill="#d97706" />
            <rect x="21" y="7" width="1" height="3" fill="#78350f" />
            <rect x="16" y="7" width="5" height="3" fill="#f5b864" />
            <rect x="15" y="7" width="2" height="1" fill="#f59e0b" />
            {/* Closed sleepy eye */}
            <rect x="17" y="8" width="2" height="1" fill="#0f172a" />
          </g>
          <rect x="15" y="10" width="6" height="5" fill="#b45309" />
          <rect x="17" y="10" width="2" height="5" fill="#f59e0b" />
          <rect x="16" y="15" width="2" height="2" fill="#78350f" />
          <rect x="19" y="15" width="2" height="2" fill="#78350f" />
        </svg>
      );
    }

    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#d97706" />
        {/* Radar monitor */}
        <rect x="2" y="3" width="15" height="12" fill="#475569" />
        <rect x="7" y="15" width="5" height="2" fill="#334155" />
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
          <rect x="26" y="6" width="1" height="3" fill="#78350f" />
          <rect x="21" y="6" width="5" height="3" fill="#f5b864" />
          <rect x="20" y="6" width="2" height="1" fill="#f59e0b" />
          <rect x="22" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="20" y="9" width="6" height="6" fill="#b45309" />
          <rect x="22" y="9" width="2" height="6" fill="#f59e0b" />
          <rect x="21" y="15" width="2" height="2" fill="#78350f" />
          <rect x="24" y="15" width="2" height="2" fill="#78350f" />
          <rect
            x="18"
            y="11"
            width="2"
            height="1"
            fill="#d97706"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'worker') {
    if (!busy) {
      // Idle worker: leaning back playing a pixel handheld game console
      return (
        <svg
          viewBox="0 0 32 20"
          shapeRendering="crispEdges"
          className={frameClass}
          aria-hidden="true"
          {...svgMeta}
        >
          <PixelViewportFrame accent="#10b981" />
          {/* Standby desk & dimmed monitor */}
          <rect x="2" y="14" width="28" height="2" fill="#475569" opacity="0.65" />
          <rect x="2" y="6" width="9" height="7" fill="#475569" opacity="0.7" />
          <rect x="3" y="7" width="7" height="5" fill="#06281e" />
          <rect x="8" y="11" width="1" height="1" fill="#f59e0b" />
          {/* Handheld gaming console */}
          <rect x="11" y="10" width="8" height="4" fill="#334155" />
          <rect x="13" y="11" width="4" height="2" fill="#0f172a" />
          <g className="gtd-px-idle-game">
            <rect x="13" y="12" width="1" height="1" fill="#34d399" />
            <rect x="15" y="11" width="1" height="1" fill="#fbbf24" />
            <rect x="16" y="12" width="1" height="1" fill="#f43f5e" />
          </g>
          {/* Thumbs pressing console buttons */}
          <rect x="11" y="12" width="2" height="1" fill="#f5b864" className="gtd-px-idle-press" />
          <rect x="17" y="12" width="2" height="1" fill="#d97706" className="gtd-px-idle-press" />
          {/* Pixel developer leaning over handheld */}
          <g className="gtd-px-idle-bob">
            <rect x="21" y="4" width="5" height="2" fill="#10b981" />
            <rect x="20" y="5" width="1" height="2" fill="#047857" />
            <rect x="26" y="5" width="1" height="4" fill="#047857" />
            <rect x="21" y="6" width="5" height="3" fill="#f5b864" />
            <rect x="22" y="7" width="1" height="1" fill="#0f172a" />
            <rect x="20" y="9" width="6" height="5" fill="#059669" />
            <rect x="21" y="10" width="4" height="3" fill="#10b981" />
          </g>
        </svg>
      );
    }

    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#10b981" />
        {/* Desk */}
        <rect x="2" y="14" width="28" height="2" fill="#475569" />
        <rect x="3" y="16" width="2" height="1" fill="#334155" />
        <rect x="27" y="16" width="2" height="1" fill="#334155" />
        {/* Glowing monitor */}
        <rect x="3" y="4" width="13" height="9" fill="#475569" />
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
        <rect x="12" y="13" width="6" height="1" fill="#64748b" />
        {/* Busy spark pixels */}
        {busy && (
          <>
            <rect x="15" y="3" width="1" height="1" fill="#d97706" className="gtd-px-spark" />
            <rect x="17" y="4" width="1" height="1" fill="#059669" className="gtd-px-spark" />
          </>
        )}
        {/* Pixel developer */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="21" y="4" width="5" height="2" fill="#10b981" />
          <rect x="20" y="5" width="1" height="2" fill="#047857" />
          <rect x="26" y="5" width="1" height="4" fill="#047857" />
          <rect x="21" y="6" width="5" height="3" fill="#f5b864" />
          <rect x="22" y="7" width="1" height="1" fill="#0f172a" />
          <rect x="20" y="9" width="6" height="5" fill="#059669" />
          <rect x="21" y="10" width="4" height="3" fill="#10b981" />
          <rect
            x="17"
            y="12"
            width="2"
            height="1"
            fill="#d97706"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
          <rect
            x="19"
            y="13"
            width="2"
            height="1"
            fill="#b45309"
            className={busy ? 'gtd-px-hand-r' : undefined}
          />
        </g>
      </svg>
    );
  }

  if (role === 'judge') {
    if (!busy) {
      // Idle judge: casually tossing a small pixel wooden gavel up and down
      return (
        <svg
          viewBox="0 0 32 20"
          shapeRendering="crispEdges"
          className={frameClass}
          aria-hidden="true"
          {...svgMeta}
        >
          <PixelViewportFrame accent="#e11d48" />
          {/* Resting balance scale */}
          <rect x="6" y="7" width="2" height="9" fill="#64748b" opacity="0.65" />
          <rect x="4" y="15" width="6" height="2" fill="#475569" opacity="0.7" />
          <rect x="2" y="8" width="10" height="1" fill="#64748b" opacity="0.7" />
          <rect x="2" y="9" width="3" height="2" fill="#f43f5e" opacity="0.65" />
          <rect x="9" y="9" width="3" height="2" fill="#a855f7" opacity="0.65" />
          {/* Tossed wooden gavel */}
          <g className="gtd-px-idle-toss">
            <rect x="14" y="5" width="4" height="2" fill="#b45309" />
            <rect x="15" y="7" width="1" height="3" fill="#d97706" />
          </g>
          {/* Relaxed pixel judge */}
          <g className="gtd-px-idle-bob">
            <rect x="22" y="3" width="5" height="2" fill="#e11d48" />
            <rect x="26" y="5" width="1" height="3" fill="#881337" />
            <rect x="22" y="5" width="4" height="3" fill="#f5b864" />
            <rect x="23" y="6" width="1" height="1" fill="#0f172a" />
            <rect x="21" y="8" width="6" height="7" fill="#9f1239" />
            <rect x="23" y="8" width="2" height="2" fill="#fecdd3" />
            <rect x="18" y="11" width="3" height="1" fill="#f5b864" />
            <rect x="22" y="15" width="2" height="2" fill="#334155" />
            <rect x="25" y="15" width="2" height="2" fill="#334155" />
          </g>
        </svg>
      );
    }

    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#e11d48" />
        {/* Scale pillar & base */}
        <rect x="9" y="5" width="2" height="11" fill="#64748b" />
        <rect x="6" y="15" width="8" height="2" fill="#475569" />
        {/* Tilting pixel balance scale */}
        <g className={busy ? 'gtd-px-scale' : undefined}>
          <rect x="4" y="6" width="12" height="1" fill="#64748b" />
          <rect x="4" y="7" width="1" height="3" fill="#475569" />
          <rect x="2" y="10" width="5" height="2" fill="#f43f5e" />
          <rect x="15" y="7" width="1" height="3" fill="#475569" />
          <rect x="13" y="10" width="5" height="2" fill="#a855f7" />
        </g>
        {/* Verification checkmark */}
        <g className={busy ? 'gtd-px-node-1' : undefined} opacity={busy ? 1 : 0.55}>
          <rect x="17" y="6" width="1" height="1" fill="#16a34a" />
          <rect x="18" y="7" width="1" height="1" fill="#16a34a" />
          <rect x="19" y="6" width="1" height="1" fill="#16a34a" />
          <rect x="20" y="5" width="1" height="1" fill="#16a34a" />
        </g>
        {/* Pixel judge */}
        <g className={busy ? 'gtd-px-bob' : undefined}>
          <rect x="23" y="3" width="5" height="2" fill="#e11d48" />
          <rect x="27" y="5" width="1" height="3" fill="#881337" />
          <rect x="23" y="5" width="4" height="3" fill="#f5b864" />
          <rect x="24" y="6" width="1" height="1" fill="#0f172a" />
          <rect x="22" y="8" width="6" height="7" fill="#9f1239" />
          <rect x="24" y="8" width="2" height="2" fill="#fecdd3" />
          <rect x="23" y="15" width="2" height="2" fill="#334155" />
          <rect x="26" y="15" width="2" height="2" fill="#334155" />
          <rect
            x="19"
            y="10"
            width="2"
            height="1"
            fill="#d97706"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
          <rect
            x="21"
            y="10"
            width="1"
            height="1"
            fill="#9f1239"
            className={busy ? 'gtd-px-hand-l' : undefined}
          />
        </g>
      </svg>
    );
  }

  // Custom role: idle robot gently swaying & blinking with floating music note; busy robot alert
  if (!busy) {
    return (
      <svg
        viewBox="0 0 32 20"
        shapeRendering="crispEdges"
        className={frameClass}
        aria-hidden="true"
        {...svgMeta}
      >
        <PixelViewportFrame accent="#0891b2" />
        <rect x="4" y="15" width="24" height="2" fill="#475569" opacity="0.7" />
        <g className="gtd-px-idle-sway">
          <rect x="12" y="3" width="2" height="2" fill="#64748b" />
          <rect x="12" y="1" width="2" height="2" fill="#0891b2" />
          <rect x="7" y="5" width="12" height="6" fill="#475569" />
          <rect x="8" y="6" width="10" height="4" fill="#0f172a" />
          <g className="gtd-px-idle-blink">
            <rect x="10" y="7" width="2" height="2" fill="#38bdf8" />
            <rect x="14" y="7" width="2" height="2" fill="#38bdf8" />
          </g>
          <rect x="8" y="11" width="10" height="4" fill="#64748b" />
          <rect x="11" y="12" width="4" height="2" fill="#334155" />
          <rect x="5" y="11" width="2" height="3" fill="#475569" />
          <rect x="19" y="11" width="2" height="3" fill="#475569" />
        </g>
        {/* Floating pixel music note */}
        <g className="gtd-px-idle-note">
          <rect x="24" y="4" width="3" height="1" fill="#0891b2" />
          <rect x="24" y="5" width="1" height="3" fill="#22d3ee" />
          <rect x="26" y="5" width="1" height="3" fill="#22d3ee" />
          <rect x="23" y="7" width="2" height="2" fill="#0891b2" />
          <rect x="25" y="7" width="2" height="2" fill="#0891b2" />
        </g>
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 32 20"
      shapeRendering="crispEdges"
      className={frameClass}
      aria-hidden="true"
      {...svgMeta}
    >
      <PixelViewportFrame accent="#0891b2" />
      <rect x="4" y="15" width="24" height="2" fill="#475569" />
      <g className={busy ? 'gtd-px-antenna' : undefined}>
        <rect x="15" y="3" width="2" height="2" fill="#64748b" />
        <rect x="15" y="1" width="2" height="2" fill={busy ? '#0891b2' : '#475569'} />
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
        fill="#475569"
        className={busy ? 'gtd-px-hand-l' : undefined}
      />
      <rect
        x="22"
        y="11"
        width="2"
        height="3"
        fill="#475569"
        className={busy ? 'gtd-px-hand-r' : undefined}
      />
    </svg>
  );
}
