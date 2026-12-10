import { useEffect, useRef, useState } from 'react';
import { Lock, X } from 'lucide-react';

export interface GateCodeValue {
  has_gate_lock: boolean;
  gate_code: string | null;
}

interface GateCodeFieldProps {
  hasGateLock: boolean;
  gateCode: string | null | undefined;
  onChange: (next: GateCodeValue) => Promise<void> | void;
  size?: 'compact' | 'default';
  className?: string;
}

/**
 * Subtle inline control for tracking whether a facility has a gate lock and,
 * if so, its gate code.
 *
 * - When disabled (`!hasGateLock`), renders as a muted, grayed-out pill.
 * - Clicking it enables the lock and immediately focuses the code input.
 * - When enabled, shows the lock icon + code (or "Locked · Add code" if blank);
 *   clicking the code edits it inline, and clicking × turns the gate lock off.
 */
export function GateCodeField({
  hasGateLock,
  gateCode,
  onChange,
  size = 'default',
  className = '',
}: GateCodeFieldProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(gateCode ?? '');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEditing) {
      setDraft(gateCode ?? '');
    }
  }, [gateCode, isEditing]);

  useEffect(() => {
    if (isEditing) {
      // Focus on next frame so the input is mounted after toggling on.
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [isEditing]);

  const isCompact = size === 'compact';

  const handleEnable = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setDraft('');
    setIsEditing(true);
    setSaving(true);
    try {
      await onChange({ has_gate_lock: true, gate_code: null });
    } finally {
      setSaving(false);
    }
  };

  const handleDisable = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsEditing(false);
    setDraft('');
    setSaving(true);
    try {
      await onChange({ has_gate_lock: false, gate_code: null });
    } finally {
      setSaving(false);
    }
  };

  const commitDraft = async () => {
    const normalized = draft.trim() || null;
    const current = (gateCode ?? '').trim() || null;
    setIsEditing(false);
    if (normalized === current) return;
    setSaving(true);
    try {
      await onChange({ has_gate_lock: true, gate_code: normalized });
    } finally {
      setSaving(false);
    }
  };

  if (!hasGateLock && !isEditing) {
    return (
      <button
        type="button"
        onClick={handleEnable}
        disabled={saving}
        style={{ minHeight: 0, minWidth: 0 }}
        title="Click to enable gate lock and enter a gate code"
        className={`inline-flex items-center gap-1 rounded-full border border-dashed border-gray-200 dark:border-gray-700 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:border-gray-300 dark:hover:border-gray-600 hover:bg-gray-50/80 dark:hover:bg-gray-800/60 transition-colors select-none ${
          isCompact ? 'px-1.5 py-0.5 text-[11px] leading-tight' : 'px-2.5 py-1 text-xs leading-tight'
        } ${className}`}
      >
        <Lock className={isCompact ? 'w-2.5 h-2.5 opacity-65 shrink-0' : 'w-3 h-3 opacity-65 shrink-0'} />
        <span>Gate code</span>
      </button>
    );
  }

  if (isEditing) {
    return (
      <div
        onClick={(e) => e.stopPropagation()}
        className={`inline-flex items-center gap-1 rounded-full border border-amber-300 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-900/25 text-amber-900 dark:text-amber-100 ${
          isCompact ? 'pl-1.5 pr-1 py-0.5 text-[11px]' : 'pl-2.5 pr-1.5 py-0.5 text-xs'
        } ${className}`}
      >
        <Lock className={isCompact ? 'w-2.5 h-2.5 text-amber-600 dark:text-amber-400 shrink-0' : 'w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0'} />
        <input
          ref={inputRef}
          type="text"
          inputMode="tel"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commitDraft()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitDraft();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setDraft(gateCode ?? '');
              setIsEditing(false);
            }
          }}
          placeholder="Code…"
          aria-label="Gate code"
          style={{ minHeight: 0, minWidth: 0 }}
          className={`bg-transparent font-mono font-medium text-amber-950 dark:text-amber-100 placeholder:text-amber-600/50 dark:placeholder:text-amber-400/50 focus:outline-none ${
            isCompact ? 'w-20 text-[11px] leading-tight' : 'w-24 text-xs leading-tight'
          }`}
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleDisable}
          style={{ minHeight: 0, minWidth: 0 }}
          title="Remove gate lock"
          aria-label="Remove gate lock"
          className="p-0.5 rounded-full text-amber-600/70 dark:text-amber-400/70 hover:text-amber-900 dark:hover:text-amber-100 hover:bg-amber-200/60 dark:hover:bg-amber-800/50 transition-colors"
        >
          <X className={isCompact ? 'w-2.5 h-2.5' : 'w-3 h-3'} />
        </button>
      </div>
    );
  }

  const trimmedCode = (gateCode ?? '').trim();

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={`group/gate inline-flex items-center gap-1 rounded-full border border-amber-300/80 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-900/25 text-amber-900 dark:text-amber-200 ${
        isCompact ? 'pl-1.5 pr-1 py-0.5 text-[11px] leading-tight' : 'pl-2.5 pr-1.5 py-1 text-xs leading-tight'
      } ${className}`}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setDraft(gateCode ?? '');
          setIsEditing(true);
        }}
        disabled={saving}
        style={{ minHeight: 0, minWidth: 0 }}
        title={trimmedCode ? `Gate code: ${trimmedCode} (click to edit)` : 'Gate locked — click to enter code'}
        className="inline-flex items-center gap-1 focus:outline-none hover:underline"
      >
        <Lock className={isCompact ? 'w-2.5 h-2.5 text-amber-600 dark:text-amber-400 shrink-0' : 'w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0'} />
        {trimmedCode ? (
          <span className="font-mono font-semibold">{trimmedCode}</span>
        ) : (
          <span className="italic opacity-80">Locked · Add code</span>
        )}
      </button>
      <button
        type="button"
        onClick={handleDisable}
        disabled={saving}
        style={{ minHeight: 0, minWidth: 0 }}
        title="Remove gate lock"
        aria-label="Remove gate lock"
        className="p-0.5 rounded-full text-amber-600/60 dark:text-amber-400/60 hover:text-amber-900 dark:hover:text-amber-100 hover:bg-amber-200/60 dark:hover:bg-amber-800/50 transition-colors"
      >
        <X className={isCompact ? 'w-2.5 h-2.5' : 'w-3 h-3'} />
      </button>
    </div>
  );
}

/**
 * Compact read-only badge shown on field cards / map popups when a facility
 * has a gate lock enabled. Renders nothing when `hasGateLock` is false.
 */
export function GateCodeBadge({
  hasGateLock,
  gateCode,
  className = '',
}: {
  hasGateLock?: boolean;
  gateCode?: string | null;
  className?: string;
}) {
  if (!hasGateLock) return null;
  const trimmedCode = (gateCode ?? '').trim();
  return (
    <span
      title={trimmedCode ? `Gate code: ${trimmedCode}` : 'Facility has a locked gate'}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 ${className}`}
    >
      <Lock className="w-2.5 h-2.5 shrink-0" />
      {trimmedCode ? <span className="font-mono">{trimmedCode}</span> : <span>Locked</span>}
    </span>
  );
}
