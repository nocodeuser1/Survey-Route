import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import { ChevronDown, ChevronRight, ClipboardList } from 'lucide-react';
import type { SurveyType } from '../lib/supabase';
import { resolveSurveyTypeIcon } from '../utils/surveyTypeIcons';

export interface GlobalModeOption {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  accent: 'blue' | 'teal';
  isSystem: boolean;
}

interface GlobalModeSwitcherProps {
  options: GlobalModeOption[];
  activeId: string;
  onSelect: (id: string) => void;
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  /** 'desktop-inline' renders the expandable capsule inline on the right of the nav bar;
   *  'chip-only' renders only the compact clickable trigger chip (used for tablet/mobile top row);
   *  'sub-bar' renders only the smooth drop-down pill track underneath the nav bar. */
  variant: 'desktop-inline' | 'chip-only' | 'sub-bar';
}

export function buildGlobalModeOptions(
  dbSurveyTypes: SurveyType[],
  canAccessLdarMode: boolean,
  allowedModes?: string[] | null,
): GlobalModeOption[] {
  const isModeAllowed = (t: SurveyType) => {
    if (t.system_kind === 'ldar' && !canAccessLdarMode) return false;
    if (allowedModes == null) return true;
    const key = t.system_kind || t.id;
    return allowedModes.includes(key) || allowedModes.includes(t.id);
  };

  const ordered = dbSurveyTypes
    .filter(
      (t) =>
        t.enabled &&
        (t.show_as_route_mode || !t.is_system) &&
        isModeAllowed(t),
    )
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order);

  const ldarFallbackAllowed =
    canAccessLdarMode &&
    !ordered.some((t) => t.system_kind === 'ldar') &&
    (allowedModes == null || allowedModes.includes('ldar'));

  const result: GlobalModeOption[] = [];

  // Only include the combined "All" mode when the user has unrestricted mode access.
  // Restricted users (e.g. LDAR-only or SPCC-excluded) stay cleanly within their
  // enabled modes so disallowed domains never bleed into an "All" view.
  if (allowedModes == null) {
    result.push({
      id: 'all',
      label: 'All',
      icon: ClipboardList,
      accent: 'blue',
      isSystem: true,
    });
  }

  for (const t of ordered) {
    const isLdar = t.system_kind === 'ldar';
    const label =
      t.system_kind === 'spcc_plan'
        ? 'SPCC Plan'
        : t.system_kind === 'spcc_inspection'
          ? 'Inspection'
          : isLdar
            ? 'LDAR'
            : t.name;
    result.push({
      id: t.id,
      label,
      icon: resolveSurveyTypeIcon(t.icon),
      accent: isLdar ? 'teal' : 'blue',
      isSystem: Boolean(t.is_system),
    });
  }

  if (ldarFallbackAllowed) {
    result.push({
      id: 'ldar',
      label: 'LDAR',
      icon: resolveSurveyTypeIcon('wind'),
      accent: 'teal',
      isSystem: true,
    });
  }

  return result;
}

interface PillTrackProps {
  options: GlobalModeOption[];
  activeIndex: number;
  onSelect: (id: string) => void;
  expanded?: boolean;
  fullWidthOnMobile?: boolean;
}

/**
 * Interactive iOS Liquid Glass draggable segmented control.
 * - Tap/click any segment to spring-glide and click into place (silent tactile motion).
 * - Press & drag horizontally anywhere on the track to lift the thumb into a
 *   translucent frosted glass lens that slides smoothly across options and snaps on release.
 */
function LiquidGlassPillTrack({
  options,
  activeIndex,
  onSelect,
  expanded = true,
  fullWidthOnMobile = false,
}: PillTrackProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [rects, setRects] = useState<Array<{ left: number; width: number }>>([]);
  const [dragging, setDragging] = useState(false);
  const [dragLeft, setDragLeft] = useState(0);
  const [dragWidth, setDragWidth] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number>(activeIndex);
  const [clicking, setClicking] = useState(false);

  const clickTimerRef = useRef<number | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    offsetInThumb: number;
    hasMoved: boolean;
    initialIndex: number;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  const measure = useCallback(() => {
    const next = options.map((_, i) => {
      const el = btnRefs.current[i];
      return el ? { left: el.offsetLeft, width: el.offsetWidth } : { left: 0, width: 0 };
    });
    setRects(next);
  }, [options]);

  useLayoutEffect(() => {
    measure();
    if (!expanded) return;
    const raf = requestAnimationFrame(() => measure());
    return () => cancelAnimationFrame(raf);
  }, [measure, activeIndex, expanded]);

  useEffect(() => {
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  useEffect(() => {
    if (!dragging) setHoverIdx(activeIndex);
  }, [activeIndex, dragging]);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    };
  }, []);

  const triggerClickBounce = () => {
    setClicking(true);
    if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    clickTimerRef.current = window.setTimeout(() => setClicking(false), 110);
  };

  const findNearestIndex = (centerX: number): number => {
    if (rects.length === 0) return activeIndex;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < rects.length; i++) {
      const segCenter = rects[i].left + rects[i].width / 2;
      const d = Math.abs(centerX - segCenter);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const track = trackRef.current;
    if (!track || rects.length === 0) return;

    const trackBox = track.getBoundingClientRect();
    const relX = e.clientX - trackBox.left + track.scrollLeft;
    const activeRect = rects[activeIndex] ?? rects[0];
    const pointerInsideActive =
      relX >= activeRect.left && relX <= activeRect.left + activeRect.width;

    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      offsetInThumb: pointerInsideActive
        ? relX - activeRect.left
        : activeRect.width / 2,
      hasMoved: false,
      initialIndex: activeIndex,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    const track = trackRef.current;
    if (!st || !track || st.pointerId !== e.pointerId || rects.length === 0) return;

    const dx = Math.abs(e.clientX - st.startX);
    if (!st.hasMoved) {
      if (dx < 5) return;
      st.hasMoved = true;
      setDragging(true);
      try {
        track.setPointerCapture(e.pointerId);
      } catch {
        /* ignore if capture not supported */
      }
    }

    const trackBox = track.getBoundingClientRect();
    const relX = e.clientX - trackBox.left + track.scrollLeft;
    const firstRect = rects[0];
    const lastRect = rects[rects.length - 1];
    const minLeft = firstRect.left;
    const maxRight = lastRect.left + lastRect.width;

    const nearest = findNearestIndex(relX);
    setHoverIdx(nearest);

    const targetWidth = rects[nearest]?.width ?? rects[activeIndex]?.width ?? 70;
    const rawLeft = relX - Math.min(st.offsetInThumb, targetWidth * 0.75);
    const clampedLeft = Math.max(minLeft, Math.min(maxRight - targetWidth, rawLeft));

    setDragLeft(clampedLeft);
    setDragWidth(targetWidth);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    const track = trackRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    dragStateRef.current = null;

    if (st.hasMoved) {
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 60);

      try {
        track?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }

      const targetOpt = options[hoverIdx];
      setDragging(false);
      triggerClickBounce();
      if (targetOpt && targetOpt.id !== options[st.initialIndex]?.id) {
        onSelect(targetOpt.id);
      }
    }
  };

  const displayIdx = dragging ? hoverIdx : activeIndex;
  const activeOpt = options[displayIdx] ?? options[0];
  const restingRect = rects[activeIndex] ?? { left: 0, width: 0 };
  const thumbLeft = dragging ? dragLeft : restingRect.left;
  const thumbWidth = dragging ? dragWidth : restingRect.width;

  const isTeal = activeOpt?.accent === 'teal';

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label="Survey mode"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      className={`scrollbar-hide relative inline-flex select-none touch-none items-center gap-0.5 overflow-x-auto rounded-xl border border-gray-200/90 bg-gray-100/90 p-0.5 shadow-inner dark:border-white/[0.09] dark:bg-gray-900/80 ${
        fullWidthOnMobile ? 'w-full sm:w-auto' : 'max-w-full'
      } ${dragging ? 'cursor-grabbing' : 'cursor-pointer'}`}
    >
      {/* Sliding tactile / iOS Liquid Glass thumb */}
      {thumbWidth > 0 && (
        <span
          aria-hidden="true"
          style={{
            width: `${thumbWidth}px`,
            transform: `translate3d(${thumbLeft}px, 0, 0) ${
              dragging
                ? 'scale(1.06, 1.12)'
                : clicking
                  ? 'scale(0.96, 0.93)'
                  : 'scale(1, 1)'
            }`,
            transition: dragging
              ? 'width 120ms ease-out, background-color 140ms ease, box-shadow 140ms ease'
              : 'transform 260ms cubic-bezier(0.32, 1.32, 0.56, 1), width 240ms cubic-bezier(0.32, 1.32, 0.56, 1), background-color 180ms ease, box-shadow 180ms ease',
          }}
          className={`pointer-events-none absolute bottom-0.5 left-0 top-0.5 z-0 rounded-[9px] will-change-transform ${
            dragging
              ? isTeal
                ? 'border border-teal-200/70 bg-teal-400/30 backdrop-blur-md shadow-[0_6px_20px_rgba(13,148,136,0.35),inset_0_1px_1px_rgba(255,255,255,0.65)] dark:border-teal-300/50 dark:bg-teal-400/20'
                : 'border border-white/70 bg-blue-400/30 backdrop-blur-md shadow-[0_6px_20px_rgba(37,99,235,0.35),inset_0_1px_1px_rgba(255,255,255,0.65)] dark:border-white/40 dark:bg-blue-400/20'
              : isTeal
                ? 'bg-teal-600 shadow-[0_1px_4px_rgba(13,148,136,0.38),inset_0_1px_0_rgba(255,255,255,0.22)]'
                : 'bg-blue-600 shadow-[0_1px_4px_rgba(37,99,235,0.38),inset_0_1px_0_rgba(255,255,255,0.22)]'
          }`}
        />
      )}

      {options.map((opt, idx) => {
        const Icon = opt.icon;
        const isHighlighted = idx === displayIdx;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={idx === activeIndex}
            data-no-tooltip="true"
            onClick={() => {
              if (suppressNextClickRef.current) return;
              triggerClickBounce();
              onSelect(opt.id);
            }}
            className={`relative z-10 inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-2.5 text-xs font-medium transition-colors duration-150 ${
              fullWidthOnMobile ? 'h-8 flex-1 sm:flex-none' : 'h-7'
            } ${
              isHighlighted
                ? dragging
                  ? 'text-gray-950 dark:text-white font-semibold'
                  : 'text-white font-semibold'
                : 'text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export default function GlobalModeSwitcher({
  options,
  activeId,
  onSelect,
  expanded,
  onExpandedChange,
  variant,
}: GlobalModeSwitcherProps) {
  const activeIndex = useMemo(() => {
    const idx = options.findIndex((o) => o.id === activeId);
    return idx >= 0 ? idx : 0;
  }, [options, activeId]);

  const activeOpt = options[activeIndex] ?? options[0];
  const ActiveIcon = activeOpt.icon;
  const isTeal = activeOpt.accent === 'teal';
  const isAll = activeOpt.id === 'all';

  const triggerChip = (
    <button
      type="button"
      data-no-tooltip="true"
      aria-expanded={expanded}
      aria-label={`Survey mode: ${activeOpt.label}`}
      onClick={() => onExpandedChange(!expanded)}
      className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold shadow-sm transition-all duration-200 active:scale-[0.96] ${
        isTeal
          ? 'border-teal-500/40 bg-teal-50 text-teal-800 hover:bg-teal-100 dark:border-teal-400/35 dark:bg-teal-950/60 dark:text-teal-200 dark:hover:bg-teal-900/60'
          : !isAll
            ? 'border-blue-500/40 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-400/35 dark:bg-blue-950/60 dark:text-blue-200 dark:hover:bg-blue-900/60'
            : 'border-gray-200 bg-gray-100/90 text-gray-700 hover:bg-gray-200/80 dark:border-gray-700 dark:bg-gray-900/80 dark:text-gray-200 dark:hover:bg-gray-700/90'
      }`}
    >
      <ActiveIcon className="h-3.5 w-3.5 shrink-0" />
      <span className="max-w-[115px] truncate">{activeOpt.label}</span>
      <ChevronDown
        className={`h-3.5 w-3.5 shrink-0 opacity-70 transition-transform duration-200 ${
          expanded ? 'rotate-180' : ''
        }`}
      />
    </button>
  );

  if (variant === 'chip-only') {
    return triggerChip;
  }

  if (variant === 'sub-bar') {
    return (
      <div
        className="grid transition-[grid-template-rows,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{
          gridTemplateRows: expanded ? '1fr' : '0fr',
          opacity: expanded ? 1 : 0,
        }}
        aria-hidden={!expanded}
      >
        <div className="overflow-hidden">
          <div className="border-t border-gray-100 py-2 dark:border-gray-700/70">
            <LiquidGlassPillTrack
              options={options}
              activeIndex={activeIndex}
              onSelect={onSelect}
              expanded={expanded}
              fullWidthOnMobile
            />
          </div>
        </div>
      </div>
    );
  }

  // variant === 'desktop-inline': smooth horizontal springy unfurl right inside the top nav bar
  return (
    <div className="flex items-center justify-end">
      {/* Collapsed chip fades/shrinks out smoothly when expanded */}
      <div
        className="grid transition-[grid-template-columns,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{
          gridTemplateColumns: expanded ? '0fr' : '1fr',
          opacity: expanded ? 0 : 1,
          pointerEvents: expanded ? 'none' : 'auto',
        }}
        aria-hidden={expanded}
      >
        <div className="overflow-hidden">{triggerChip}</div>
      </div>

      {/* Expanded Liquid Glass draggable pill bar smoothly slides open */}
      <div
        className="grid transition-[grid-template-columns,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{
          gridTemplateColumns: expanded ? '1fr' : '0fr',
          opacity: expanded ? 1 : 0,
          transform: expanded ? 'translateX(0)' : 'translateX(10px)',
          pointerEvents: expanded ? 'auto' : 'none',
        }}
        aria-hidden={!expanded}
      >
        <div className="overflow-hidden py-0.5 pl-0.5">
          <div className="flex items-center gap-1">
            <LiquidGlassPillTrack
              options={options}
              activeIndex={activeIndex}
              onSelect={onSelect}
              expanded={expanded}
            />
            <button
              type="button"
              data-no-tooltip="true"
              aria-label="Collapse survey mode"
              onClick={() => onExpandedChange(false)}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
