import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, List, X } from 'lucide-react';
import type { Facility } from '../../lib/supabase';
import LDAROverviewModal from '../LDAROverviewModal';
import LDARFacilityDetailModal from '../LDARFacilityDetailModal';
import LDARSurveyModal from '../LDARSurveyModal';
import LDARLeakModal from '../LDARLeakModal';
import LDARBulkActionsModal from '../LDARBulkActionsModal';
import LDARReportsModal from '../LDARReportsModal';
import LDARImportModal from '../LDARImportModal';
import { getLdarWalkthroughDemoData } from '../../utils/ldarWalkthroughDemo';
import { setWalkthroughActive } from '../../lib/walkthroughMode';
import {
  LDAR_WALKTHROUGH_STEPS,
  findWalkthroughStepIndex,
  type WalkthroughScene,
  type WalkthroughStep,
} from './ldarWalkthroughSteps';

/** sessionStorage key holding the current step id, so a reload resumes. */
export const LDAR_WALKTHROUGH_STEP_KEY = 'sr_walkthrough_ldar_step';

// Above every LDAR modal (highest is the import modal at 1000015) and below
// the shared tooltip layer (2147483000).
const Z_DIM = 1000020;
const Z_CARD = 1000030;
const HOLE_PAD = 8;
const CARD_WIDTH = 380;

interface Rect { top: number; left: number; width: number; height: number }

interface LdarWalkthroughProps {
  accountId: string;
  userId: string;
  inspectorName: string;
  /** The account's real facilities. Never modified by the tour. */
  facilities: Facility[];
  /** App switches view/mode to match the step (LDAR facilities or settings). */
  onSceneChange: (scene: WalkthroughScene) => void;
  onExit: () => void;
}

const noop = () => {};

function isVisible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
}

/** Visible elements for a step. A list of selectors is joined into one box;
 *  `firstMatch` steps use only the first selector that finds something. */
function findTargets(step: WalkthroughStep): Element[] {
  if (!step.target) return [];
  const selectors = Array.isArray(step.target) ? step.target : [step.target];
  const out: Element[] = [];
  for (const sel of selectors) {
    let found: Element[] = [];
    try {
      found = Array.from(document.querySelectorAll(sel)).filter(isVisible);
    } catch {
      found = [];
    }
    if (found.length && step.id === 'mode-switch') return [found[0]];
    out.push(...found.slice(0, 1));
  }
  return out;
}

function unionRect(els: Element[]): Rect | null {
  if (!els.length) return null;
  let top = Infinity, left = Infinity, right = -Infinity, bottom = -Infinity;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    top = Math.min(top, r.top);
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  // Keep the box on screen: a tall table should not push the hole past the edges.
  const vw = window.innerWidth, vh = window.innerHeight;
  top = Math.max(top - HOLE_PAD, 4);
  left = Math.max(left - HOLE_PAD, 4);
  right = Math.min(right + HOLE_PAD, vw - 4);
  bottom = Math.min(bottom + HOLE_PAD, vh - 4);
  if (right <= left || bottom <= top) return null;
  return { top, left, width: right - left, height: bottom - top };
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.top - b.top) < 0.5 && Math.abs(a.left - b.left) < 0.5
    && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

function initialIndex(): number {
  try {
    const saved = sessionStorage.getItem(LDAR_WALKTHROUGH_STEP_KEY);
    if (saved) {
      const idx = findWalkthroughStepIndex(saved);
      if (idx >= 0) return idx;
    }
  } catch { /* storage unavailable */ }
  return 0;
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
}

export default function LdarWalkthrough({
  accountId,
  userId,
  inspectorName,
  facilities,
  onSceneChange,
  onExit,
}: LdarWalkthroughProps) {
  const steps = LDAR_WALKTHROUGH_STEPS;
  // Turn read-only mode on before any child modal mounts and fetches, so
  // their example rows are merged in and nothing they do can save.
  useState(() => { setWalkthroughActive(true); return true; });
  useEffect(() => {
    setWalkthroughActive(true);
    return () => setWalkthroughActive(false);
  }, []);
  const [index, setIndex] = useState<number>(initialIndex);
  const [rect, setRect] = useState<Rect | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const step = steps[index];
  const demo = useMemo(() => getLdarWalkthroughDemoData(accountId), [accountId]);

  const hubFacilities = useMemo(
    () => [...facilities.filter(f => f.status !== 'sold'), ...demo.facilities],
    [facilities, demo],
  );

  const goTo = useCallback((next: number) => {
    setMenuOpen(false);
    setIndex(Math.max(0, Math.min(steps.length - 1, next)));
  }, [steps.length]);

  // Persist, tell the app which view to show, and announce the step so a
  // teleprompter or presentation can follow along.
  useEffect(() => {
    try { sessionStorage.setItem(LDAR_WALKTHROUGH_STEP_KEY, step.id); } catch { /* ignore */ }
    onSceneChange(step.scene);
    window.dispatchEvent(new CustomEvent('sr:walkthrough-step', {
      detail: { tour: 'ldar', id: step.id, index, total: steps.length, section: step.section, title: step.title },
    }));
    setRect(null);
    // onSceneChange is a fresh closure on every App render; only re-run on step change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  // External control: { id } | { index } | { action: 'next' | 'back' | 'exit' }.
  useEffect(() => {
    const onGoto = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      if (typeof d.id === 'string') {
        const idx = findWalkthroughStepIndex(d.id);
        if (idx >= 0) goTo(idx);
      } else if (typeof d.index === 'number') {
        goTo(d.index);
      } else if (d.action === 'next') {
        setIndex(i => Math.min(steps.length - 1, i + 1));
      } else if (d.action === 'back') {
        setIndex(i => Math.max(0, i - 1));
      } else if (d.action === 'exit') {
        onExit();
      }
    };
    window.addEventListener('sr:walkthrough-goto', onGoto);
    return () => window.removeEventListener('sr:walkthrough-goto', onGoto);
  }, [goTo, onExit, steps.length]);

  // Keyboard: arrows / Page keys step the tour; N toggles presenter notes.
  // Captured first so the modals underneath don't act on the same keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault(); e.stopPropagation();
        setIndex(i => Math.min(steps.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault(); e.stopPropagation();
        setIndex(i => Math.max(0, i - 1));
      } else if (e.key === 'Escape') {
        // Tour-owned modals ignore close; keep Escape from reaching app modals.
        e.stopPropagation();
        setMenuOpen(false);
      } else if ((e.key === 'n' || e.key === 'N') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        setNotesOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [steps.length]);

  // Find the target, scroll it into view once, then follow it every frame
  // (modals animate in and lists load after the step starts).
  const scrolledFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!step.target) { setRect(null); return; }
    let raf = 0;
    let last: Rect | null = null;
    const tick = () => {
      const els = findTargets(step);
      if (els.length && scrolledFor.current !== step.id) {
        scrolledFor.current = step.id;
        try { els[0].scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ }
      }
      const next = unionRect(els);
      if (!sameRect(next, last)) {
        last = next;
        setRect(next);
      }
      // Keep tracking for the life of the step; one rect read per frame is cheap.
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [step]);

  const scene = step.scene;
  const facilityForScene = scene.kind === 'facility'
    ? (scene.pad === 'primary' ? demo.primaryFacility : demo.sitePlanFacility)
    : null;

  // --- Card placement -------------------------------------------------
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const cardWidth = Math.min(CARD_WIDTH, vw - 24);
  let cardStyle: CSSProperties;
  if (!rect) {
    cardStyle = { left: (vw - cardWidth) / 2, top: Math.max(24, vh / 2 - 160), width: cardWidth };
  } else {
    const spaceBelow = vh - (rect.top + rect.height);
    const spaceRight = vw - (rect.left + rect.width);
    const estHeight = 260;
    if (spaceRight >= cardWidth + 24) {
      cardStyle = { left: rect.left + rect.width + 16, top: Math.min(Math.max(16, rect.top), vh - estHeight - 16), width: cardWidth };
    } else if (rect.left >= cardWidth + 24) {
      cardStyle = { left: rect.left - cardWidth - 16, top: Math.min(Math.max(16, rect.top), vh - estHeight - 16), width: cardWidth };
    } else if (spaceBelow >= estHeight + 24) {
      cardStyle = { left: Math.min(Math.max(12, rect.left), vw - cardWidth - 12), top: rect.top + rect.height + 12, width: cardWidth };
    } else if (rect.top >= estHeight + 24) {
      cardStyle = { left: Math.min(Math.max(12, rect.left), vw - cardWidth - 12), top: rect.top - estHeight - 12, width: cardWidth };
    } else {
      // Target fills the screen: dock the card in the bottom-right corner.
      cardStyle = { right: 16, bottom: 16, width: cardWidth };
    }
  }

  const dimColor = 'rgba(15, 23, 42, 0.62)';
  const blocker = (style: CSSProperties, key: string) => (
    <div
      key={key}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      style={{ position: 'fixed', zIndex: Z_DIM, pointerEvents: 'auto', ...style }}
    />
  );

  const overlay = (
    <>
      {rect ? (
        <>
          {/* Dim everything but the spotlight; the four blockers catch clicks
              outside it, the spotlight itself stays usable. */}
          <div
            aria-hidden
            style={{
              position: 'fixed', zIndex: Z_DIM, pointerEvents: 'none',
              top: rect.top, left: rect.left, width: rect.width, height: rect.height,
              borderRadius: 12,
              boxShadow: `0 0 0 9999px ${dimColor}`,
              outline: '3px solid rgba(59, 130, 246, 0.95)',
              outlineOffset: 0,
              transition: 'top 180ms ease, left 180ms ease, width 180ms ease, height 180ms ease',
            }}
          />
          {blocker({ top: 0, left: 0, width: '100vw', height: rect.top }, 'b-top')}
          {blocker({ top: rect.top + rect.height, left: 0, width: '100vw', bottom: 0 }, 'b-bottom')}
          {blocker({ top: rect.top, left: 0, width: rect.left, height: rect.height }, 'b-left')}
          {blocker({ top: rect.top, left: rect.left + rect.width, right: 0, height: rect.height }, 'b-right')}
        </>
      ) : (
        blocker({ inset: 0, background: dimColor }, 'b-full')
      )}

      <div
        role="dialog"
        aria-label={`LDAR walkthrough: ${step.title}`}
        data-walkthrough-card
        className="fixed rounded-xl shadow-2xl border border-blue-200 dark:border-blue-800 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100"
        style={{ zIndex: Z_CARD, ...cardStyle }}
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-blue-600 dark:text-blue-400">
            {step.section}
          </span>
          <div className="flex items-center gap-1">
            <span className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">{index + 1} / {steps.length}</span>
            <button
              type="button"
              onClick={() => setMenuOpen(v => !v)}
              className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800"
              aria-label="Jump to a step"
              title="Jump to a step"
            >
              <List className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onExit}
              className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800"
              aria-label="End walkthrough"
              title="End walkthrough"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {menuOpen ? (
          <ol className="max-h-72 overflow-y-auto px-2 py-2 text-sm">
            {steps.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => goTo(i)}
                  className={`w-full text-left px-2 py-1 rounded ${i === index ? 'bg-blue-50 dark:bg-blue-900/40 font-medium' : 'hover:bg-gray-100 dark:hover:bg-gray-800'}`}
                >
                  <span className="tabular-nums text-gray-500 dark:text-gray-400 mr-2">{i + 1}.</span>
                  {s.title}
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <div className="px-4 pb-1 pt-1">
            <h2 className="text-base font-semibold leading-snug">{step.title}</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-gray-700 dark:text-gray-300">{step.body}</p>
            {step.example && (
              <p className="mt-2 inline-block rounded-full bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                Example record
              </p>
            )}
            {notesOpen && (
              <ul className="mt-3 list-disc space-y-1 rounded-lg bg-gray-50 dark:bg-gray-800 px-5 py-2 text-xs text-gray-600 dark:text-gray-300">
                {step.say.map((line, i) => <li key={i}>{line}</li>)}
              </ul>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-2">
          <span className="text-[11px] text-gray-400 dark:text-gray-500">Guided demo. Nothing is saved.</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => goTo(index - 1)}
              disabled={index === 0}
              className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-700 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-gray-800"
            >
              <ChevronLeft className="w-4 h-4" /> Back
            </button>
            {index < steps.length - 1 ? (
              <button
                type="button"
                onClick={() => goTo(index + 1)}
                className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm font-medium bg-blue-600 text-white hover:bg-blue-700"
              >
                Next <ChevronRight className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onExit}
                className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm font-medium bg-blue-600 text-white hover:bg-blue-700"
              >
                Finish
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      {/* Tour-owned modals. Example records live only in memory; closing,
          saving and routing are no-ops, and the Supabase guard blocks writes. */}
      {scene.kind === 'hub' && (
        <LDAROverviewModal
          isOpen
          onClose={noop}
          facilities={hubFacilities}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={inspectorName}
          initialTab={scene.tab}
          onOpenFacilityLdar={noop}
          onCreateLdarRoute={noop}
          onFacilitiesChanged={noop}
        />
      )}
      {facilityForScene && scene.kind === 'facility' && (
        <LDARFacilityDetailModal
          key={facilityForScene.id}
          facility={facilityForScene}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={inspectorName}
          initialTab={scene.tab}
          onClose={noop}
          onFacilityUpdated={noop}
        />
      )}
      {scene.kind === 'survey' && (
        <LDARSurveyModal
          isOpen
          onClose={noop}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={inspectorName}
          facility={demo.primaryFacility}
          facilities={demo.facilities}
          onSaved={noop}
        />
      )}
      {scene.kind === 'leak' && (
        <LDARLeakModal
          isOpen
          onClose={noop}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={inspectorName}
          facility={demo.primaryFacility}
          facilities={demo.facilities}
          existingLeak={demo.featuredLeak}
          initialSection="repair"
          onSaved={noop}
        />
      )}
      {scene.kind === 'bulk' && (
        <LDARBulkActionsModal
          isOpen
          onClose={noop}
          selectedFacilities={demo.facilities}
          accountId={accountId}
          initialTab="survey"
          onCompleted={noop}
        />
      )}
      {scene.kind === 'reports' && (
        <LDARReportsModal
          isOpen
          onClose={noop}
          scopedFacilities={facilities.filter(f => f.status !== 'sold')}
          allFacilities={facilities}
          usingSelection={false}
          accountId={accountId}
        />
      )}
      {scene.kind === 'import' && (
        <LDARImportModal
          isOpen
          onClose={noop}
          accountId={accountId}
          facilities={facilities}
          onImported={noop}
        />
      )}
      {typeof document !== 'undefined' ? createPortal(overlay, document.body) : null}
    </>
  );
}
