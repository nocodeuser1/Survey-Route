import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const LONG_PRESS_MS = 650;
const HOVER_DELAY_MS = 450;
const MOVE_TOLERANCE_PX = 10;
const TOOLTIP_ID = 'contextual-button-help';

type ActiveHelp = {
  button: HTMLButtonElement;
  text: string;
  left?: number;
  right?: number;
  top: number;
  align: 'left' | 'center' | 'right';
};

type TouchTracking = {
  button: HTMLButtonElement;
  pointerId: number;
  startX: number;
  startY: number;
  timer: number;
  shown: boolean;
};

const ICON_HELP: Record<string, string> = {
  'arrow-down': 'Move down',
  'arrow-left': 'Go back',
  'arrow-right': 'Continue',
  'arrow-up': 'Move up',
  'activity': 'View activity',
  'building-2': 'Manage facility',
  'calendar': 'Choose date',
  'camera': 'Take photo',
  'check': 'Confirm',
  'check-circle': 'Mark complete',
  'chevron-down': 'Show options',
  'chevron-left': 'Previous',
  'chevron-right': 'Next',
  'chevron-up': 'Hide options',
  'circle-x': 'Close',
  'columns': 'Choose visible columns',
  'copy': 'Copy',
  'download': 'Download',
  'edit': 'Edit',
  'edit-2': 'Edit',
  'edit-3': 'Edit',
  'eye': 'Show',
  'eye-off': 'Hide',
  'filter': 'Filter',
  'file-text': 'View document',
  'folder-open': 'Choose file',
  'globe': 'Open website',
  'history': 'View history',
  'image': 'View photos',
  'list': 'View list',
  'log-out': 'Sign out',
  'map-pin': 'View on map',
  'menu': 'Open menu',
  'minus': 'Remove',
  'more-horizontal': 'More options',
  'more-vertical': 'More options',
  'pencil': 'Edit',
  'plus': 'Add',
  'qr-code': 'Generate QR code',
  'refresh-cw': 'Refresh',
  'rotate-ccw': 'Undo',
  'save': 'Save changes',
  'search': 'Search',
  'settings': 'Settings',
  'smartphone': 'Open mobile view',
  'star': 'Set rating',
  'trash': 'Delete',
  'trash-2': 'Delete',
  'undo-2': 'Undo',
  'upload': 'Upload',
  'user-cog': 'Manage account',
  'user-plus': 'Add user',
  'x': 'Close',
  'x-circle': 'Close',
};

function getButton(target: EventTarget | null): HTMLButtonElement | null {
  if (!(target instanceof Element)) return null;
  const button = target.closest('button');
  if (!button) return null;
  // Full-screen scrims are <button> elements so the backdrop is clickable and
  // keyboard-reachable, but they are not controls a tooltip should describe —
  // labelling one puts "Close facility actions" in a floating bubble pinned to
  // the bottom of the screen. Anything covering most of the viewport is a
  // backdrop, not a button the user is pointing at.
  const r = button.getBoundingClientRect();
  const coversViewport =
    r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9;
  return coversViewport ? null : button;
}

function getIconHelp(button: HTMLButtonElement): string | null {
  const icon = button.querySelector('svg[class*="lucide-"]');
  const iconClass = Array.from(icon?.classList ?? []).find((name) => name.startsWith('lucide-'));
  if (!iconClass) return null;

  const iconName = iconClass.slice('lucide-'.length);
  return ICON_HELP[iconName] ?? `Use ${iconName.replace(/-/g, ' ')}`;
}

function getHelpText(button: HTMLButtonElement): string | null {
  if (button.getAttribute('data-no-tooltip') === 'true') return null;
  const explicit = button.getAttribute('data-contextual-help') || button.getAttribute('title');
  if (explicit) return explicit.trim();

  // An icon-only button may already have a good accessible name. Surface that
  // same name visually without adding redundant help to visible text buttons.
  if (!button.innerText.trim()) {
    return button.getAttribute('aria-label')?.trim() || getIconHelp(button);
  }

  return null;
}

function hasAccessibleName(button: HTMLButtonElement): boolean {
  return Boolean(
    button.getAttribute('aria-label') ||
    button.getAttribute('aria-labelledby') ||
    button.innerText.trim()
  );
}

function ensureAccessibleName(button: HTMLButtonElement) {
  const text = getHelpText(button);
  if (text && !hasAccessibleName(button)) button.setAttribute('aria-label', text);
}

/**
 * Adds one consistent help surface for compact and icon-only buttons.
 *
 * Existing `title` attributes become accessible hover/focus tooltips. On
 * touch screens the same text appears only after a deliberate press-and-hold;
 * a regular tap remains an immediate activation. Pointer movement and scroll
 * cancel the hold, and no pointer defaults are cancelled, so scrolling,
 * dragging, and native selection remain untouched.
 */
export default function ContextualHelpProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<ActiveHelp | null>(null);
  const activeRef = useRef<ActiveHelp | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const suppressedTitlesRef = useRef(new WeakMap<HTMLButtonElement, string>());
  const touchRef = useRef<TouchTracking | null>(null);
  const suppressClickRef = useRef<HTMLButtonElement | null>(null);
  const lastTouchAtRef = useRef(0);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const restoreNativeTitle = (button: HTMLButtonElement) => {
    const title = suppressedTitlesRef.current.get(button);
    if (!title) return;

    suppressedTitlesRef.current.delete(button);
    if (button.isConnected && !button.hasAttribute('title')) button.setAttribute('title', title);
  };

  const suppressNativeTitle = (button: HTMLButtonElement) => {
    const title = button.getAttribute('title');
    if (!title) return;

    suppressedTitlesRef.current.set(button, title);
    button.removeAttribute('title');
  };

  const hide = () => {
    clearHoverTimer();
    const current = activeRef.current;
    activeRef.current = null;
    if (current) restoreNativeTitle(current.button);
    setActive(null);
  };

  const show = (button: HTMLButtonElement) => {
    clearHoverTimer();
    if (activeRef.current?.button === button) {
      // React can re-apply a title attribute while the same button remains
      // hovered. Keep it suppressed so the browser cannot open a second,
      // native tooltip alongside this provider's help bubble.
      suppressNativeTitle(button);
      return;
    }

    const previous = activeRef.current;
    if (previous) {
      activeRef.current = null;
      restoreNativeTitle(previous.button);
    }

    const text = getHelpText(button) || suppressedTitlesRef.current.get(button)?.trim() || null;
    if (!text || button.disabled) {
      if (previous) setActive(null);
      return;
    }

    ensureAccessibleName(button);
    suppressNativeTitle(button);

    const rect = button.getBoundingClientRect();
    const EST_H = 38;
    const GAP = 8;
    const EDGE_GUTTER = 12;
    const EDGE_SNAP_PX = 140;
    const below = rect.bottom + GAP;
    const fitsBelow = below + EST_H <= window.innerHeight - EDGE_GUTTER;
    const top = fitsBelow
      ? below
      : Math.max(EDGE_GUTTER, Math.min(rect.top - GAP - EST_H, window.innerHeight - EST_H - EDGE_GUTTER));

    const centerX = rect.left + rect.width / 2;
    let next: ActiveHelp;
    if (centerX > window.innerWidth - EDGE_SNAP_PX) {
      next = {
        button,
        text,
        right: Math.max(EDGE_GUTTER, window.innerWidth - rect.right),
        top,
        align: 'right',
      };
    } else if (centerX < EDGE_SNAP_PX) {
      next = {
        button,
        text,
        left: Math.max(EDGE_GUTTER, rect.left),
        top,
        align: 'left',
      };
    } else {
      next = {
        button,
        text,
        left: centerX,
        top,
        align: 'center',
      };
    }
    activeRef.current = next;
    setActive(next);
  };

  useEffect(() => {
    if (!active) return;

    const previousDescription = active.button.getAttribute('aria-describedby');
    const descriptions = new Set((previousDescription || '').split(/\s+/).filter(Boolean));
    descriptions.add(TOOLTIP_ID);
    active.button.setAttribute('aria-describedby', Array.from(descriptions).join(' '));

    return () => {
      if (previousDescription) active.button.setAttribute('aria-describedby', previousDescription);
      else active.button.removeAttribute('aria-describedby');
    };
  }, [active]);

  useEffect(() => {
    const sync = (root: ParentNode) => {
      root.querySelectorAll<HTMLButtonElement>('button').forEach(ensureAccessibleName);
    };
    sync(document);

    // New rows, dialogs, and dynamic toolbar actions receive the same explicit
    // screen-reader label as soon as they are rendered.
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes' && record.target instanceof HTMLButtonElement) {
          ensureAccessibleName(record.target);
          if (activeRef.current?.button === record.target) suppressNativeTitle(record.target);
        }
        record.addedNodes.forEach((node) => {
          if (node instanceof HTMLButtonElement) ensureAccessibleName(node);
          if (node instanceof Element) sync(node);
        });
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['title', 'data-contextual-help'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const clearTouch = () => {
      const tracking = touchRef.current;
      if (!tracking) return;
      window.clearTimeout(tracking.timer);
      touchRef.current = null;
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const button = getButton(event.target);
      if (!button) return;
      if (activeRef.current?.button === button) return;
      const text = getHelpText(button);
      if (!text || button.disabled) return;
      // Suppress native browser title immediately while waiting for our subtle delay
      suppressNativeTitle(button);
      clearHoverTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        if (button.isConnected && button.matches(':hover')) {
          show(button);
        }
      }, HOVER_DELAY_MS);
    };

    const onPointerOut = (event: PointerEvent) => {
      const button = getButton(event.target);
      if (button && (!event.relatedTarget || !button.contains(event.relatedTarget as Node))) {
        clearHoverTimer();
        restoreNativeTitle(button);
        if (activeRef.current?.button === button) hide();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      // Tapping a button also focuses it on many mobile browsers. That focus
      // must not bypass the intentional press-and-hold requirement.
      if (Date.now() - lastTouchAtRef.current < 900) return;
      const button = getButton(event.target);
      // Only show tooltip on keyboard focus-visible, never on mouse click focus.
      if (button && button.matches(':focus-visible')) show(button);
    };

    const onFocusOut = (event: FocusEvent) => {
      const button = getButton(event.target);
      if (button && (!event.relatedTarget || !button.contains(event.relatedTarget as Node))) hide();
    };

    const onPointerDown = (event: PointerEvent) => {
      hide();
      if (event.pointerType !== 'touch') return;
      lastTouchAtRef.current = Date.now();
      clearTouch();

      const button = getButton(event.target);
      if (!button || button.disabled || !getHelpText(button)) return;

      const tracking: TouchTracking = {
        button,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        timer: window.setTimeout(() => {
          if (!touchRef.current || touchRef.current.pointerId !== event.pointerId) return;
          touchRef.current.shown = true;
          suppressClickRef.current = button;
          show(button);
        }, LONG_PRESS_MS),
        shown: false,
      };
      touchRef.current = tracking;
    };

    const onPointerMove = (event: PointerEvent) => {
      const tracking = touchRef.current;
      if (!tracking || event.pointerId !== tracking.pointerId) return;
      if (Math.hypot(event.clientX - tracking.startX, event.clientY - tracking.startY) > MOVE_TOLERANCE_PX) {
        clearTouch();
      }
    };

    const onPointerUpOrCancel = (event: PointerEvent) => {
      if (touchRef.current?.pointerId === event.pointerId) clearTouch();
    };

    const onClick = (event: MouseEvent) => {
      const button = getButton(event.target);
      if (button && suppressClickRef.current === button) {
        // A completed hold is help-only. This happens after the hold has
        // already been shown; ordinary taps never reach this branch.
        event.preventDefault();
        event.stopPropagation();
        suppressClickRef.current = null;
      }
    };

    const onScroll = () => {
      clearTouch();
      hide();
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointermove', onPointerMove, true);
    document.addEventListener('pointerup', onPointerUpOrCancel, true);
    document.addEventListener('pointercancel', onPointerUpOrCancel, true);
    document.addEventListener('click', onClick, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);

    return () => {
      clearTouch();
      const current = activeRef.current;
      activeRef.current = null;
      if (current) restoreNativeTitle(current.button);
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerup', onPointerUpOrCancel, true);
      document.removeEventListener('pointercancel', onPointerUpOrCancel, true);
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, []);

  return (
    <>
      {children}
      {active && createPortal(
        <div
          id={TOOLTIP_ID}
          role="tooltip"
          className={`fixed z-[2147483000] w-max max-w-[min(17rem,calc(100vw-1.5rem))] whitespace-normal rounded-lg border border-white/10 bg-gray-900/95 px-2.5 py-1.5 text-xs font-medium leading-snug text-white shadow-xl backdrop-blur-sm dark:bg-gray-700/95 ${
            active.align === 'center' ? '-translate-x-1/2 text-center' : 'text-left'
          }`}
          style={{
            left: active.left !== undefined ? active.left : undefined,
            right: active.right !== undefined ? active.right : undefined,
            top: active.top,
            pointerEvents: 'none',
          }}
        >
          {active.text}
        </div>,
        document.body
      )}
    </>
  );
}
