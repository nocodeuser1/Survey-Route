import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Home,
  Search,
  MapPin,
  X,
  Check,
  Loader2,
  LocateFixed,
  RefreshCw,
  ChevronRight,
  ExternalLink,
  Copy,
  AlertCircle,
  Info,
} from 'lucide-react';
import { geocodeAddress } from '../services/osrm';
import { supabase, type HomeBase } from '../lib/supabase';
import { requestMapLocation } from '../utils/mapLocation';

interface HomeBaseModalProps {
  userId: string;
  accountId: string;
  teamCount: number;
  onTeamCountChange: (count: number) => void;
  onSaved: () => void;
  onClose: () => void;
  contextMessage?: string;
}

interface HomeBaseForm {
  teamNumber: number;
  teamLabel: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  locating: 'address' | 'device' | null;
  error: string | null;
}

const TEAM_OPTIONS = [1, 2, 3, 4] as const;

const validLocation = (form: Pick<HomeBaseForm, 'latitude' | 'longitude'>) =>
  form.latitude !== null && Number.isFinite(form.latitude) && Math.abs(form.latitude) <= 90 &&
  form.longitude !== null && Number.isFinite(form.longitude) && Math.abs(form.longitude) <= 180;

function parseCoordinatePair(raw: string): { latitude: number; longitude: number } | null {
  const match = raw.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!match) return null;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!validLocation({ latitude, longitude })) return null;
  return { latitude, longitude };
}

function createForms(bases: HomeBase[] = []): HomeBaseForm[] {
  return TEAM_OPTIONS.map(teamNumber => {
    const base = bases.find(candidate => candidate.team_number === teamNumber);
    return {
      teamNumber,
      teamLabel: base?.team_label || `Team ${teamNumber}`,
      address: base?.address || '',
      latitude: base ? Number(base.latitude) : null,
      longitude: base ? Number(base.longitude) : null,
      locating: null,
      error: null,
    };
  });
}

function describeSaveError(err: unknown): string {
  const error = err as { code?: string; message?: string } | null;
  if (error?.code === '23505') return 'A home base already exists for this team. Close and reopen settings to load it before trying again.';
  return error?.message || 'Please check your connection and try again.';
}

export default function HomeBaseModal({
  userId, accountId, teamCount, onTeamCountChange, onSaved, onClose, contextMessage,
}: HomeBaseModalProps) {
  const [localTeamCount, setLocalTeamCount] = useState(Math.max(1, Math.min(4, teamCount || 1)));
  const [homeBases, setHomeBases] = useState<HomeBase[]>([]);
  const [forms, setForms] = useState<HomeBaseForm[]>(() => createForms());
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const requestVersions = useRef<number[]>([0, 0, 0, 0]);
  const locationCancels = useRef<Array<(() => void) | undefined>>([]);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>();
  const savingRef = useRef(false);

  const loadHomeBases = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setIsLoading(true);
    setLoadError(null);
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const { data, error } = await supabase.from('home_base').select('*')
        .eq('account_id', accountId).order('team_number', { ascending: true })
        .abortSignal(controller.signal);
      if (loadAbortRef.current !== controller) return;
      if (error || controller.signal.aborted) throw error || new Error('Timed out');
      setHomeBases(data || []);
      setForms(createForms(data || []));
    } catch {
      if (loadAbortRef.current === controller) {
        setLoadError('Could not load saved home bases. Try again before making changes.');
      }
    } finally {
      clearTimeout(timeout);
      if (loadAbortRef.current === controller) setIsLoading(false);
    }
  }, [accountId]);

  useEffect(() => {
    void loadHomeBases();
    const cancelsRef = locationCancels;
    const versionsRef = requestVersions;
    const closeTimerRef = closeTimer;
    return () => {
      const controller = loadAbortRef.current;
      loadAbortRef.current = null;
      controller?.abort();
      cancelsRef.current.forEach(cancel => cancel?.());
      versionsRef.current = versionsRef.current.map(version => version + 1);
      clearTimeout(closeTimerRef.current);
    };
  }, [loadHomeBases]);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    modalRef.current?.focus();
    return () => previousFocus?.focus();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingRef.current) onClose();
      if (event.key !== 'Tab') return;
      const focusable = Array.from(modalRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), a[href], summary, [tabindex="0"]',
      ) || []).filter(element => element.getClientRects().length > 0 && !element.closest('fieldset:disabled'));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === modalRef.current)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === modalRef.current)) {
        event.preventDefault(); first?.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const updateForm = (index: number, updates: Partial<HomeBaseForm>) => {
    setSaveError(null);
    setForms(previous => previous.map((form, i) => i === index ? { ...form, ...updates } : form));
  };
  const cancelLocation = (index: number) => {
    locationCancels.current[index]?.();
    return ++requestVersions.current[index];
  };
  const editAddress = (index: number, address: string) => {
    cancelLocation(index);
    updateForm(index, { address, latitude: null, longitude: null, locating: null, error: null });
  };
  const handleGeocode = async (index: number) => {
    const address = forms[index].address.trim();
    if (!address) return;

    const directCoords = parseCoordinatePair(address);
    if (directCoords) {
      cancelLocation(index);
      updateForm(index, {
        ...directCoords,
        address: `Coordinates (${directCoords.latitude.toFixed(5)}, ${directCoords.longitude.toFixed(5)})`,
        locating: null,
        error: null,
      });
      return;
    }

    const version = cancelLocation(index);
    updateForm(index, { locating: 'address', error: null, latitude: null, longitude: null });
    // Bound a stalled address lookup, and ignore responses after edits or close.
    const timeout = setTimeout(() => {
      if (requestVersions.current[index] !== version) return;
      requestVersions.current[index]++;
      updateForm(index, { locating: null, error: 'Finding that address took too long. Try again or use coordinates.' });
    }, 12000);
    locationCancels.current[index] = () => clearTimeout(timeout);
    try {
      const location = await geocodeAddress(address);
      if (requestVersions.current[index] !== version) return;
      if (!location || !validLocation(location)) {
        updateForm(index, { locating: null, error: 'Could not find that address. Include the city and state, or use coordinates.' });
      } else {
        updateForm(index, { ...location, locating: null, error: null });
      }
    } catch {
      if (requestVersions.current[index] === version) {
        updateForm(index, { locating: null, error: 'Could not find that address. Please try again.' });
      }
    } finally { clearTimeout(timeout); }
  };
  const handleCurrentLocation = (index: number) => {
    const version = cancelLocation(index);
    updateForm(index, { locating: 'device', error: null });
    locationCancels.current[index] = requestMapLocation(navigator.geolocation,
      ({ coords: { latitude, longitude } }) => {
        if (requestVersions.current[index] !== version) return;
        updateForm(index, { latitude, longitude, address: `Current location (${latitude.toFixed(5)}, ${longitude.toFixed(5)})`, locating: null, error: null });
      },
      message => {
        if (requestVersions.current[index] === version) updateForm(index, { locating: null, error: message });
      });
  };
  const handleCopyFromPrimary = (index: number) => {
    const primary = forms[0];
    if (!validLocation(primary)) return;
    cancelLocation(index);
    updateForm(index, {
      address: primary.address,
      latitude: primary.latitude,
      longitude: primary.longitude,
      locating: null,
      error: null,
    });
  };

  const activeForms = forms.slice(0, localTeamCount);
  const readyCount = activeForms.filter(validLocation).length;
  const busy = isLoading || isSaving || saveSuccess;
  const canSave = !busy && !loadError && activeForms.every(form => validLocation(form) && !form.locating);

  const handleSave = async () => {
    if (!canSave || savingRef.current) return;
    savingRef.current = true;
    setIsSaving(true);
    setSaveError(null);
    try {
      for (const form of activeForms) {
        const values = {
          address: form.address.trim() || `Coordinates (${form.latitude}, ${form.longitude})`,
          latitude: form.latitude!, longitude: form.longitude!,
          team_label: form.teamLabel.trim() || `Team ${form.teamNumber}`,
        };
        const existing = homeBases.find(base => base.team_number === form.teamNumber);
        const query = existing
          ? supabase.from('home_base').update({ ...values, updated_at: new Date().toISOString() })
            .eq('id', existing.id).eq('account_id', accountId)
          : supabase.from('home_base').insert({ ...values, user_id: userId, account_id: accountId, team_number: form.teamNumber });
        const { data, error } = await query.select('*').single();
        if (error) throw error;
        if (!data) throw new Error('The home base was not saved. Please try again.');
        // Keep successful teams available for a retry if another team fails.
        setHomeBases(previous => [...previous.filter(base => base.team_number !== form.teamNumber), data]);
      }
      const staleBases = homeBases.filter(base => base.team_number > localTeamCount);
      if (staleBases.length > 0) {
        for (const stale of staleBases) {
          const tbl = supabase.from('home_base') as unknown as {
            delete?: () => { eq: (k: string, v: unknown) => { eq: (k2: string, v2: unknown) => PromiseLike<{ error: unknown }> } };
          };
          if (typeof tbl.delete === 'function') {
            const { error: deleteErr } = await tbl.delete().eq('id', stale.id).eq('account_id', accountId);
            if (deleteErr) throw deleteErr;
          }
        }
        setHomeBases(previous => previous.filter(base => base.team_number <= localTeamCount));
      }
      setSaveSuccess(true);
      onTeamCountChange(localTeamCount);
      onSaved();
      closeTimer.current = setTimeout(onClose, 600);
    } catch (error) {
      setSaveError(`Could not save home base. ${describeSaveError(error)}`);
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const inputClass =
    'w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3.5 py-2.5 text-sm text-gray-900 placeholder-gray-400 shadow-sm transition-colors focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900/90 dark:text-white dark:placeholder-gray-500 dark:focus:border-blue-400 disabled:opacity-60';

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={event => { if (event.target === event.currentTarget && !savingRef.current && !saveSuccess) onClose(); }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="home-base-title"
        aria-describedby="home-base-description"
        tabIndex={-1}
        className="flex max-h-[100dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-gray-200/80 bg-white shadow-2xl outline-none dark:border-white/10 dark:bg-gray-900 sm:max-h-[90dvh] sm:max-w-lg sm:rounded-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-gray-200/80 bg-gray-50/70 px-5 py-4 dark:border-gray-800 dark:bg-gray-800/50">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 ring-1 ring-blue-600/15 dark:bg-blue-500/15 dark:text-blue-400 dark:ring-blue-400/25">
              <Home className="h-5 w-5" />
            </div>
            <div>
              <h2 id="home-base-title" className="text-base font-semibold tracking-tight text-gray-900 dark:text-white sm:text-lg">
                Home base settings
              </h2>
              <p id="home-base-description" className="text-xs text-gray-500 dark:text-gray-400">
                Choose where each team's routes start and end.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving || saveSuccess}
            aria-label="Close home base settings"
            title="Close without saving"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-gray-400 transition-colors hover:bg-gray-200/70 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700/70 dark:hover:text-white disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
          {contextMessage && (
            <div className="flex items-start gap-2.5 rounded-xl border border-blue-200/80 bg-blue-50/80 px-3.5 py-2.5 text-xs text-blue-900 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-200">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
              <p className="leading-relaxed">{contextMessage}</p>
            </div>
          )}

          {isLoading && (
            <div
              role="status"
              className="flex items-center gap-2.5 rounded-xl border border-gray-200/70 bg-gray-50/80 px-3.5 py-2.5 text-xs font-medium text-gray-600 dark:border-gray-800 dark:bg-gray-800/50 dark:text-gray-300"
            >
              <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />
              <span>Loading saved home bases...</span>
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="space-y-2.5 rounded-xl border border-red-300/80 bg-red-50/80 p-3.5 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                <p>{loadError}</p>
              </div>
              <button
                type="button"
                onClick={() => void loadHomeBases()}
                title="Reload saved home bases"
                className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-red-500"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Try again
              </button>
            </div>
          )}

          <fieldset disabled={busy || !!loadError} className="min-w-0 space-y-4 disabled:opacity-60">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <legend className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Number of teams
                </legend>
                {localTeamCount > 1 && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      readyCount === localTeamCount
                        ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/25'
                        : 'bg-amber-50 text-amber-700 ring-1 ring-amber-600/20 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-400/25'
                    }`}
                  >
                    {readyCount} of {localTeamCount} ready
                  </span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1 rounded-xl bg-gray-100 p-1 ring-1 ring-inset ring-gray-200/80 dark:bg-gray-800/90 dark:ring-white/[0.06]">
                {TEAM_OPTIONS.map(count => {
                  const active = localTeamCount === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      aria-pressed={active}
                      title={`Set up ${count === 1 ? 'one team' : `${count} teams`}`}
                      onClick={() => setLocalTeamCount(count)}
                      className={`min-h-10 rounded-lg px-1.5 text-xs font-semibold transition-all sm:text-sm ${
                        active
                          ? 'bg-white text-gray-900 shadow-sm ring-1 ring-gray-900/5 dark:bg-blue-600 dark:text-white dark:ring-blue-400/30'
                          : 'text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white'
                      }`}
                    >
                      {count} {count === 1 ? 'Team' : 'Teams'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-3.5">
              {activeForms.map((form, index) => {
                const isReady = validLocation(form);
                const needsGeocode = Boolean(form.address.trim()) && !isReady && !form.locating && !form.error;
                const canCopyTeamOne = index > 0 && validLocation(forms[0]);

                return (
                  <div
                    key={form.teamNumber}
                    className="space-y-3.5 rounded-2xl border border-gray-200/90 bg-gray-50/60 p-4 dark:border-gray-800 dark:bg-gray-800/45"
                  >
                    {localTeamCount > 1 && (
                      <div className="space-y-2 border-b border-gray-200/70 pb-3 dark:border-gray-700/60">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-blue-600/10 text-xs font-bold text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
                              {form.teamNumber}
                            </span>
                            <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                              Team {form.teamNumber}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            {canCopyTeamOne && (
                              <button
                                type="button"
                                onClick={() => handleCopyFromPrimary(index)}
                                aria-label={`Copy Team 1 home base to Team ${form.teamNumber}`}
                                title="Use the same location as Team 1"
                                className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2 py-1 text-[11px] font-medium text-gray-600 transition-colors hover:border-blue-300 hover:text-blue-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:border-blue-500/40 dark:hover:text-blue-300"
                              >
                                <Copy className="h-3 w-3" />
                                Same as Team 1
                              </button>
                            )}
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                isReady
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                  : 'bg-gray-200/70 text-gray-600 dark:bg-gray-700/70 dark:text-gray-300'
                              }`}
                            >
                              {isReady ? 'Ready' : 'Needs location'}
                            </span>
                          </div>
                        </div>
                        <label className="block text-xs font-medium text-gray-700 dark:text-gray-300">
                          Team {form.teamNumber} name
                          <input
                            value={form.teamLabel}
                            onChange={event => updateForm(index, { teamLabel: event.target.value })}
                            placeholder={`Team ${form.teamNumber}`}
                            className={`${inputClass} mt-1`}
                          />
                        </label>
                      </div>
                    )}

                    {/* Street Address Lookup (Primary Input) */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor={`home-address-${index}`}
                          className="text-xs font-semibold text-gray-700 dark:text-gray-200"
                        >
                          Home base address
                        </label>
                        <span className="text-[11px] text-gray-400 dark:text-gray-500">
                          Address or lat, lng
                        </span>
                      </div>
                      <div className="flex gap-2">
                        <div className="relative min-w-0 flex-1">
                          <MapPin className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 dark:text-gray-500" />
                          <input
                            id={`home-address-${index}`}
                            value={form.address}
                            onChange={event => editAddress(index, event.target.value)}
                            placeholder="Street address, city, state"
                            className={`${inputClass} pl-9 ${form.address ? 'pr-8' : ''}`}
                            autoComplete="street-address"
                            onKeyDown={event => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                void handleGeocode(index);
                              }
                            }}
                          />
                          {form.address && !form.locating && (
                            <button
                              type="button"
                              onClick={() => editAddress(index, '')}
                              aria-label={`Clear Team ${form.teamNumber} address`}
                              title="Clear address"
                              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleGeocode(index)}
                          disabled={!!form.locating || !form.address.trim()}
                          title="Find the coordinates for this address"
                          className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl bg-gray-900 px-3.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-gray-800 dark:bg-gray-700 dark:ring-1 dark:ring-white/10 dark:hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {form.locating === 'address' ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Search className="h-4 w-4" />
                          )}
                          Find
                        </button>
                      </div>
                    </div>

                    {/* Device GPS Quick Action (Secondary Tint — doesn't compete with primary Save CTA) */}
                    <button
                      type="button"
                      onClick={() => handleCurrentLocation(index)}
                      disabled={!!form.locating}
                      title="Use this device's location for this home base"
                      className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-xl border border-blue-200/90 bg-blue-50/70 px-3 py-2 text-xs font-semibold text-blue-700 transition-colors hover:bg-blue-100/80 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300 dark:hover:bg-blue-500/20 sm:text-sm disabled:cursor-wait disabled:opacity-60"
                    >
                      {form.locating === 'device' ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <LocateFixed className="h-4 w-4" />
                      )}
                      {form.locating === 'device' ? 'Finding your location...' : 'Use my current location'}
                    </button>

                    {/* Verification / Readiness Banner */}
                    {isReady ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200/90 bg-emerald-50/80 px-3 py-2 dark:border-emerald-500/25 dark:bg-emerald-500/10">
                        <p
                          role="status"
                          className="flex min-w-0 items-center gap-2 text-xs font-medium text-emerald-800 dark:text-emerald-300"
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/20 dark:text-emerald-300">
                            <Check className="h-3.5 w-3.5" />
                          </span>
                          <span className="truncate tabular-nums">
                            Location ready: {form.latitude!.toFixed(5)}, {form.longitude!.toFixed(5)}
                          </span>
                        </p>
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${form.latitude},${form.longitude}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Preview pin in Google Maps"
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                        >
                          Map
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    ) : needsGeocode ? (
                      <div className="flex items-center gap-2 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
                        <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>Press Enter or click Find to verify coordinates before saving.</span>
                      </div>
                    ) : (
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Search an address above, use your GPS location, or enter coordinates manually.
                      </p>
                    )}

                    {/* Manual Coordinates Disclosure */}
                    <details className="group rounded-xl border border-gray-200/80 bg-white/80 dark:border-gray-700/70 dark:bg-gray-900/50">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 text-xs font-semibold text-gray-600 select-none hover:text-gray-900 dark:text-gray-300 dark:hover:text-white [&::-webkit-details-marker]:hidden">
                        <span>Enter or edit coordinates</span>
                        <ChevronRight className="h-4 w-4 text-gray-400 transition-transform duration-150 group-open:rotate-90" />
                      </summary>
                      <div className="grid grid-cols-2 gap-3 border-t border-gray-200/70 px-3 py-3 dark:border-gray-800">
                        {(['latitude', 'longitude'] as const).map(coordinate => (
                          <label key={coordinate} className="min-w-0 text-xs font-medium text-gray-700 dark:text-gray-300">
                            <span className="flex items-baseline justify-between gap-1">
                              <span className="capitalize">{coordinate}</span>
                              <span className="text-[10px] font-normal text-gray-400 dark:text-gray-500">
                                {coordinate === 'latitude' ? '±90°' : '±180°'}
                              </span>
                            </span>
                            <input
                              type="number"
                              step="any"
                              min={coordinate === 'latitude' ? -90 : -180}
                              max={coordinate === 'latitude' ? 90 : 180}
                              placeholder={coordinate === 'latitude' ? '35.66032' : '-97.46326'}
                              value={form[coordinate] ?? ''}
                              onChange={event => {
                                cancelLocation(index);
                                updateForm(index, {
                                  [coordinate]: event.target.value === '' ? null : Number(event.target.value),
                                  locating: null,
                                  error: null,
                                });
                              }}
                              className={`${inputClass} mt-1 tabular-nums`}
                            />
                          </label>
                        ))}
                      </div>
                    </details>

                    {form.error && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-xs font-medium text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
                      >
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                        <span>{form.error}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-300/80 bg-red-50/90 px-3.5 py-2.5 text-xs font-medium text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
              <span>{saveError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 space-y-3 border-t border-gray-200/80 bg-gray-50/70 px-5 py-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] dark:border-gray-800 dark:bg-gray-800/50">
          <p className="text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
            Changes apply when you save. Update your route afterward to recalculate legs from the new home base.
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving || saveSuccess}
              title="Close without saving changes"
              className="min-h-11 flex-1 rounded-xl border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 dark:hover:text-white disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={!canSave}
              title="Save home bases for the selected teams"
              className="inline-flex min-h-11 flex-[1.35] items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saveSuccess ? (
                <Check className="h-4 w-4" />
              ) : isSaving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              {saveSuccess ? 'Saved' : isSaving ? 'Saving...' : 'Save home base'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
