import { useState, useEffect, useRef } from 'react';
import { Clock, MapPin, ChevronDown, ChevronUp, RefreshCw, Zap, Home, Coffee, Navigation, X as XIcon } from 'lucide-react';
import { supabase, UserSettings } from '../lib/supabase';
import { convertTo12Hour } from '../utils/timeFormat';
import { getDefaultReturnByTime, minutesTo12Hour, getSunTimes, getSeasonLabel } from '../utils/sunset';
import { useAuth } from '../contexts/AuthContext';
import { canUserAccessLdarMode } from '../utils/ldar';

interface RoutePlanningSettingsProps {
  accountId: string;
  authUserId: string;
  // Sets every existing facility's visit duration for the account. Must reject
  // (throw) on failure so Apply can report it and stay retryable.
  onVisitDurationChange?: (duration: number) => Promise<void>;
  onApplyWithTimeRefresh?: () => void;
  onApplyWithFullOptimization?: () => void;
}

const MIN_VISIT_DURATION = 5;
const MAX_VISIT_DURATION = 480;

const defaultRouteSettings = (accountId: string): UserSettings => ({
    id: '',
    user_id: accountId,
    account_id: accountId,
    max_facilities_per_day: 8,
    max_hours_per_day: 8,
    default_visit_duration_minutes: 30,
    use_facilities_constraint: false,
    use_hours_constraint: true,
    map_preference: 'google',
    include_google_earth: false,
    location_permission_granted: false,
    clustering_tightness: 0.75,
    cluster_balance_weight: 0.35,
    start_time: '08:00',
    team_count: 1,
    inspection_visit_duration_minutes: 30,
    plan_visit_duration_minutes: 60,
    ldar_visit_duration_minutes: 45,
    updated_at: '',
});

export default function RoutePlanningSettings({ accountId, authUserId, onVisitDurationChange, onApplyWithTimeRefresh, onApplyWithFullOptimization }: RoutePlanningSettingsProps) {
  const { user: authUser, supabaseUser } = useAuth();
  const canAccessLdarMode = canUserAccessLdarMode(authUser?.email || supabaseUser?.email);
  const [settings, setSettings] = useState<UserSettings>(() => defaultRouteSettings(accountId));
  const [isSaving, setIsSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // 'loaded' only after the saved row (or a confirmed "no row yet") came back.
  // Until then Apply stays off so placeholder defaults can never be saved over
  // the account's real settings.
  const [loadState, setLoadState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const settingsLoaded = loadState === 'loaded';
  const loadAbortRef = useRef<AbortController | null>(null);
  // Default Visit Duration is edited as a raw string draft and only written
  // (to user_settings and to every facility) on Apply. appliedDefaultRef is the
  // value last known to be on the facilities, so Apply only rewrites them when
  // the default actually changed.
  const [visitDurationDraft, setVisitDurationDraft] = useState('30');
  const appliedDefaultRef = useRef(30);
  const [pendingApply, setPendingApply] = useState<'refresh' | 'reoptimize' | null>(null);
  const applyingRef = useRef(false);
  // Home base coordinates, used only to compute the seasonal sunset default
  // for "Return to Home Base By". Same default the Update Route Settings
  // modal seeds — see utils/sunset.ts.
  const [homeBaseCoords, setHomeBaseCoords] = useState<{ latitude: number; longitude: number } | null>(null);

  const seasonalReturnBy = homeBaseCoords
    ? getDefaultReturnByTime(
        homeBaseCoords.latitude,
        homeBaseCoords.longitude,
        settings.sunset_offset_minutes ?? 0
      )
    : '';
  const seasonalReturnByLabel = homeBaseCoords
    ? minutesTo12Hour(
        getSunTimes(homeBaseCoords.latitude, homeBaseCoords.longitude).sunsetMinutes +
        (settings.sunset_offset_minutes ?? 0)
      )
    : '';

  // Today's sunset is offered as a one-tap suggestion, never saved on its
  // own: an account-wide deadline seeded from one day's sunset would stick
  // for every season after it.
  useEffect(() => {
    void loadSettings();
    loadHomeBaseCoords();
    return () => {
      const controller = loadAbortRef.current;
      loadAbortRef.current = null;
      controller?.abort();
    };
  }, [accountId]);

  // Apply runs the parent's handler after the next commit, so a facilities
  // update made by onVisitDurationChange has reached the App (and the handler
  // passed down here) before the refresh / re-optimize reads it.
  useEffect(() => {
    if (!pendingApply) return;
    setPendingApply(null);
    if (pendingApply === 'refresh') onApplyWithTimeRefresh?.();
    else onApplyWithFullOptimization?.();
  }, [pendingApply, onApplyWithTimeRefresh, onApplyWithFullOptimization]);

  const loadHomeBaseCoords = async () => {
    try {
      const { data, error } = await supabase
        .from('home_base')
        .select('latitude, longitude')
        .eq('account_id', accountId)
        .order('team_number', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (data?.latitude != null && data?.longitude != null) {
        setHomeBaseCoords({ latitude: Number(data.latitude), longitude: Number(data.longitude) });
      }
    } catch (err) {
      console.error('Error loading home base for sunset default:', err);
    }
  };

  const loadSettings = async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoadState('loading');
    setSaveMessage(null);
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', accountId)
        .abortSignal(controller.signal)
        .maybeSingle();

      // A newer load (retry, account switch, unmount) superseded this one.
      if (loadAbortRef.current !== controller) return;
      if (error || controller.signal.aborted) throw error || new Error('Timed out');

      // No row yet (new account) is a successful load: the defaults are right.
      const loaded: UserSettings = data
        ? {
            ...data,
            max_hours_per_day: Number(data.max_hours_per_day),
            clustering_tightness: data.clustering_tightness ?? 0.75,
            cluster_balance_weight: data.cluster_balance_weight ?? 0.35,
            start_time: data.start_time ?? '08:00',
            team_count: data.team_count ?? 1,
          }
        : defaultRouteSettings(accountId);
      setSettings(loaded);
      const loadedDefault = loaded.default_visit_duration_minutes ?? 30;
      appliedDefaultRef.current = loadedDefault;
      setVisitDurationDraft(String(loadedDefault));
      // Gates the seasonal seed — otherwise a fast home-base fetch can seed
      // before the saved settings land, and they then overwrite the seed.
      setLoadState('loaded');
    } catch (err) {
      if (loadAbortRef.current !== controller) return;
      console.error('Error loading settings:', err);
      setLoadState('error');
    } finally {
      clearTimeout(timeout);
    }
  };

  const saveSettingsToDb = async (settings: UserSettings) => {
    if (loadState !== 'loaded') {
      throw new Error('Saved route settings have not loaded yet. Tap Try again once you have signal.');
    }
    const payloadWithLdar = {
      user_id: authUserId,
      account_id: accountId,
      max_facilities_per_day: settings.max_facilities_per_day,
      max_hours_per_day: settings.max_hours_per_day,
      default_visit_duration_minutes: settings.default_visit_duration_minutes,
      use_facilities_constraint: settings.use_facilities_constraint,
      use_hours_constraint: settings.use_hours_constraint,
      clustering_tightness: settings.clustering_tightness,
      cluster_balance_weight: settings.cluster_balance_weight,
      start_time: settings.start_time,
      sunset_offset_minutes: settings.sunset_offset_minutes ?? 0,
      auto_refresh_route: settings.auto_refresh_route ?? false,
      exclude_completed_facilities: settings.exclude_completed_facilities ?? false,
      exclude_externally_completed: settings.exclude_externally_completed ?? false,
      team_count: settings.team_count,
      inspection_visit_duration_minutes: settings.inspection_visit_duration_minutes ?? 30,
      plan_visit_duration_minutes: settings.plan_visit_duration_minutes ?? 60,
      ldar_visit_duration_minutes: settings.ldar_visit_duration_minutes ?? 45,
      // Time-budget fields — parity with the Update Route Settings modal so
      // editing in either surface persists to the same row and both UIs
      // reflect the same value on next mount.
      lunch_break_minutes: settings.lunch_break_minutes ?? 0,
      max_drive_time_minutes: settings.max_drive_time_minutes ?? 0,
      return_by_time: settings.return_by_time || null,
      updated_at: new Date().toISOString(),
    };

    let { error } = await supabase
      .from('user_settings')
      .upsert(payloadWithLdar, {
        onConflict: 'account_id',
        ignoreDuplicates: false,
      });

    if (error && /ldar_visit_duration_minutes|PGRST204/i.test(error.message)) {
      const { ldar_visit_duration_minutes: _omit, ...legacyPayload } = payloadWithLdar;
      void _omit;
      ({ error } = await supabase
        .from('user_settings')
        .upsert(legacyPayload, {
          onConflict: 'account_id',
          ignoreDuplicates: false,
        }));
    }

    if (error) throw error;
  };

  const applySettings = async (kind: 'refresh' | 'reoptimize') => {
    if (applyingRef.current || isSaving) return;
    setSaveMessage(null);

    const draft = visitDurationDraft.trim();
    const nextDefault = Number(draft);
    if (!/^\d+$/.test(draft) || nextDefault < MIN_VISIT_DURATION || nextDefault > MAX_VISIT_DURATION) {
      setSaveMessage(`Default Visit Duration must be a whole number from ${MIN_VISIT_DURATION} to ${MAX_VISIT_DURATION} minutes.`);
      return;
    }
    const defaultChanged = nextDefault !== appliedDefaultRef.current;
    if (defaultChanged && onVisitDurationChange && !window.confirm(
      `Set the visit duration for every facility in this account to ${nextDefault} min?\n\nThis replaces each facility's current duration (used in "All Facilities" mode).`
    )) {
      return;
    }

    applyingRef.current = true;
    setIsSaving(true);
    const settingsToSave = { ...settings, default_visit_duration_minutes: nextDefault };

    try {
      await saveSettingsToDb(settingsToSave);
      setSettings(prev => ({ ...prev, default_visit_duration_minutes: nextDefault }));
    } catch (err) {
      const errorMsg = (err as { message?: string } | null)?.message || JSON.stringify(err);
      console.error('Error saving settings:', err);
      setSaveMessage(`Failed to save settings: ${errorMsg}`);
      applyingRef.current = false;
      setIsSaving(false);
      return;
    }

    if (defaultChanged && onVisitDurationChange) {
      try {
        await onVisitDurationChange(nextDefault);
      } catch (err) {
        // Leave appliedDefaultRef alone so the next Apply retries the
        // (idempotent) facilities update, and don't refresh with old durations.
        console.error('Error applying default visit duration to facilities:', err);
        setSaveMessage("Settings saved, but existing facilities weren't updated. Tap Apply again.");
        applyingRef.current = false;
        setIsSaving(false);
        return;
      }
    }
    appliedDefaultRef.current = nextDefault;
    applyingRef.current = false;
    setIsSaving(false);
    setPendingApply(kind);
  };

  const handleApplyAndRefreshTimes = () => applySettings('refresh');

  const handleApplyAndReoptimize = () => applySettings('reoptimize');

  if (loadState !== 'loaded') {
    return loadState === 'loading' ? (
      <p role="status" className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <RefreshCw className="w-4 h-4 animate-spin" />
        Loading saved route settings...
      </p>
    ) : (
      <div role="alert" className="space-y-2 rounded-lg border border-red-300 p-3 text-sm text-red-700 dark:border-red-800 dark:text-red-300">
        <p>Couldn't load your saved route settings. Apply stays off so they aren't overwritten.</p>
        <button
          type="button"
          onClick={() => { void loadSettings(); loadHomeBaseCoords(); }}
          title="Reload saved route settings"
          className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-blue-600 px-3 font-medium text-white hover:bg-blue-700"
        >
          <RefreshCw className="w-4 h-4" />
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
          <Clock className="inline w-4 h-4 mr-1" />
          Route Start Time
        </label>
        <input
          type="time"
          value={settings.start_time || '08:00'}
          onChange={(e) => {
            setSettings({
              ...settings,
              start_time: e.target.value,
            });
          }}
          className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          Time when daily routes should begin (displayed as {convertTo12Hour(settings.start_time || '08:00')})
        </p>
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
          <Clock className="inline w-4 h-4 mr-1" />
          Default Visit Duration (minutes)
        </label>
        <input
          type="number"
          min="5"
          max="480"
          step="1"
          value={visitDurationDraft}
          onChange={(e) => setVisitDurationDraft(e.target.value)}
          className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          Applied to newly imported facilities. Changing it and pressing Apply sets every existing facility's duration (used in "All Facilities" mode; SPCC and LDAR modes use their own durations below).
        </p>
      </div>

      <div className={`grid grid-cols-1 gap-4 ${canAccessLdarMode ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
            <Clock className="inline w-4 h-4 mr-1" />
            SPCC Inspection Duration (min)
          </label>
          <input
            type="number"
            min="5"
            max="480"
            value={settings.inspection_visit_duration_minutes ?? 30}
            onChange={(e) => {
              setSettings({
                ...settings,
                inspection_visit_duration_minutes: parseInt(e.target.value) || 30,
              });
            }}
            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
          />
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
            Onsite time per facility in SPCC Inspections mode
          </p>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
            <Clock className="inline w-4 h-4 mr-1" />
            SPCC Plan Duration (min)
          </label>
          <input
            type="number"
            min="5"
            max="480"
            value={settings.plan_visit_duration_minutes ?? 60}
            onChange={(e) => {
              setSettings({
                ...settings,
                plan_visit_duration_minutes: parseInt(e.target.value) || 60,
              });
            }}
            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
          />
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
            Onsite time per facility in SPCC Plans mode
          </p>
        </div>
        {canAccessLdarMode && (
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
              <Clock className="inline w-4 h-4 mr-1" />
              LDAR Survey Duration (min)
            </label>
            <input
              type="number"
              min="5"
              max="480"
              value={settings.ldar_visit_duration_minutes ?? 45}
              onChange={(e) => {
                setSettings({
                  ...settings,
                  ldar_visit_duration_minutes: parseInt(e.target.value) || 45,
                });
              }}
              className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
            />
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              Onsite time per facility in LDAR mode (OGI / AVO)
            </p>
          </div>
        )}
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
          <Clock className="inline w-4 h-4 mr-1" />
          Sunset Time Offset (minutes)
        </label>
        <input
          type="number"
          min="-120"
          max="120"
          value={settings.sunset_offset_minutes ?? 0}
          onChange={(e) => {
            setSettings({
              ...settings,
              sunset_offset_minutes: parseInt(e.target.value) || 0,
            });
          }}
          className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          Adjust sunset time for route indicators (positive = later, negative = earlier)
        </p>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.auto_refresh_route ?? false}
            onChange={(e) => {
              setSettings({
                ...settings,
                auto_refresh_route: e.target.checked,
              });
            }}
            className="w-4 h-4 text-blue-600 rounded"
          />
          <div>
            <div className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200">
              Refresh Route When Updating Facilities
            </div>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              When checked, updating facility durations will recalculate routes. When unchecked, only times are updated while keeping facilities on their assigned days.
            </div>
          </div>
        </label>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.exclude_completed_facilities ?? false}
            onChange={(e) => {
              setSettings({
                ...settings,
                exclude_completed_facilities: e.target.checked,
              });
            }}
            className="w-4 h-4 text-blue-600 rounded"
          />
          <div>
            <div className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200">
              Ignore Completed Facilities
            </div>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              When checked, facilities with completed inspections or marked as internally completed will not be included in route optimization.
            </div>
          </div>
        </label>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={settings.exclude_externally_completed ?? false}
            onChange={(e) => {
              setSettings({
                ...settings,
                exclude_externally_completed: e.target.checked,
              });
            }}
            className="w-4 h-4 text-blue-600 rounded"
          />
          <div>
            <div className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200">
              Ignore Externally Completed Facilities
            </div>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              When checked, facilities marked as externally completed will not be included in route optimization. This setting works independently from the above option.
            </div>
          </div>
        </label>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
          <MapPin className="inline w-4 h-4 mr-1" />
          Number of Field Teams
        </label>
        <select
          value={settings.team_count || 1}
          onChange={(e) => {
            setSettings({
              ...settings,
              team_count: parseInt(e.target.value) || 1,
            });
          }}
          className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
        >
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(num => (
            <option key={num} value={num}>
              {num} {num === 1 ? 'Team' : 'Teams'}
            </option>
          ))}
        </select>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          Optimized routes will be distributed across this many teams. Each team will see only their assigned facilities.
        </p>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <h4 className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-4">Daily Constraints</h4>

        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <input
              type="checkbox"
              id="settings-use-facilities"
              checked={settings.use_facilities_constraint}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  use_facilities_constraint: e.target.checked,
                })
              }
              className="mt-1 w-4 h-4 text-blue-600 rounded"
            />
            <div className="flex-1">
              <label htmlFor="settings-use-facilities" className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 cursor-pointer">
                <MapPin className="inline w-4 h-4 mr-1" />
                Maximum Facilities Per Day
              </label>
              <input
                type="number"
                min="1"
                max="50"
                value={settings.max_facilities_per_day}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    max_facilities_per_day: parseInt(e.target.value) || 8,
                  })
                }
                disabled={!settings.use_facilities_constraint}
                className="w-full mt-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:bg-gray-100 dark:disabled:bg-gray-800 transition-colors duration-200"
              />
            </div>
          </div>

          <div className="flex items-start gap-3">
            <input
              type="checkbox"
              id="settings-use-hours"
              checked={settings.use_hours_constraint}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  use_hours_constraint: e.target.checked,
                })
              }
              className="mt-1 w-4 h-4 text-blue-600 rounded"
            />
            <div className="flex-1">
              <label htmlFor="settings-use-hours" className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 cursor-pointer">
                <Clock className="inline w-4 h-4 mr-1" />
                Maximum Hours Per Day
              </label>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Total drive time + visit time combined</p>
              <input
                type="number"
                min="1"
                max="24"
                step="0.5"
                value={settings.max_hours_per_day}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    max_hours_per_day: parseFloat(e.target.value) || 8,
                  })
                }
                disabled={!settings.use_hours_constraint}
                className="w-full mt-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:bg-gray-100 dark:disabled:bg-gray-800 transition-colors duration-200"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Time-budget fields — kept in sync with the Update Route Settings
          modal (RouteResults.tsx). Editing either surface writes the same
          user_settings row, so the values are identical on next mount. */}
      <div className="border-t dark:border-gray-700 pt-6">
        <h4 className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-4">Day Time Budget</h4>

        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex-1">
              <label className="text-sm font-medium text-gray-700 dark:text-gray-200 cursor-pointer">
                <Coffee className="inline w-4 h-4 mr-1" />
                Lunch Break (minutes)
              </label>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Inserted near the midpoint of each day. 0 = no lunch break.</p>
              <input
                type="number"
                min="0"
                max="180"
                step="5"
                value={settings.lunch_break_minutes ?? 0}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    lunch_break_minutes: parseInt(e.target.value) || 0,
                  })
                }
                className="w-full mt-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
              />
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="flex-1">
              <label className="text-sm font-medium text-gray-700 dark:text-gray-200 cursor-pointer">
                <Navigation className="inline w-4 h-4 mr-1" />
                Max Drive Time per Day (minutes)
              </label>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Caps total driving time per day, including the return drive home. 0 = no cap.</p>
              <div className="relative mt-2">
                <input
                  type="number"
                  min="0"
                  max="720"
                  step="15"
                  value={settings.max_drive_time_minutes ?? 0}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      max_drive_time_minutes: parseInt(e.target.value) || 0,
                    })
                  }
                  className="w-full px-4 py-2 pr-8 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
                />
                {(settings.max_drive_time_minutes ?? 0) > 0 && (
                  <button
                    onClick={() => setSettings({ ...settings, max_drive_time_minutes: 0 })}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                    title="Clear"
                  >
                    <XIcon className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-start gap-3">
            <div className="flex-1">
              <label className="text-sm font-medium text-gray-700 dark:text-gray-200 cursor-pointer">
                <Home className="inline w-4 h-4 mr-1" />
                Return to Home Base By
              </label>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Hard deadline for arriving back at home base — return drive is included. Leave empty for no limit.</p>
              {seasonalReturnBy && (
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  Today's sunset at your home base is {seasonalReturnByLabel} ({getSeasonLabel()}).{' '}
                  {settings.return_by_time !== seasonalReturnBy && (
                    <button
                      type="button"
                      onClick={() => setSettings(prev => ({ ...prev, return_by_time: seasonalReturnBy }))}
                      className="font-medium text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                    >
                      Use sunset
                    </button>
                  )}
                </p>
              )}
              <div className="relative mt-2">
                <input
                  type="time"
                  value={settings.return_by_time ?? ''}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      return_by_time: e.target.value || '',
                    })
                  }
                  className="w-full px-4 py-2 pr-8 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
                />
                {(settings.return_by_time ?? '') !== '' && (
                  <button
                    onClick={() => setSettings({ ...settings, return_by_time: '' })}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                    title="Clear"
                  >
                    <XIcon className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="border-t dark:border-gray-700 pt-6">
        <button
          onClick={() => setShowAdvanced(!showAdvanced)}
          className="flex items-center justify-between w-full text-left mb-4 hover:text-blue-600 transition-colors"
        >
          <h4 className="text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200">Advanced Route Optimization</h4>
          {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>

        {showAdvanced && (
          <div className="space-y-6">
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg p-4 transition-colors duration-200">
              <p className="text-sm text-blue-800 dark:text-blue-200 mb-2">
                <strong>How it works:</strong> Routes are optimized by grouping nearby facilities together into geographic clusters, then creating daily routes within each area.
              </p>
              <p className="text-sm text-blue-800 dark:text-blue-200 mt-2">
                <strong>Tightness:</strong> Controls how strictly facilities must be near each other. Higher = visits facilities in tight loops within areas.<br/>
                <strong>Balance:</strong> Controls whether to keep geographic groups intact or split them for even day sizes.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
                Geographic Clustering Tightness: {((settings.clustering_tightness ?? 0.75) * 100).toFixed(0)}%
              </label>
              <input
                type="range"
                min="0"
                max="1"
                step="0.1"
                value={settings.clustering_tightness ?? 0.75}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    clustering_tightness: parseFloat(e.target.value),
                  })
                }
                className="w-full h-2 bg-gray-200 dark:bg-gray-600 rounded-lg appearance-none cursor-pointer transition-colors duration-200"
              />
              <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mt-1">
                <span>Looser (0%)</span>
                <span>Balanced (50%)</span>
                <span>Tighter (100%)</span>
              </div>
              <p className="text-xs text-gray-600 mt-2">
                <strong>Recommended: 70-80%</strong> - Higher values prevent long straight-line routes. Routes will loop through geographic areas instead of passing by nearby facilities.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-2">
                Cluster Balance Weight: {((settings.cluster_balance_weight ?? 0.35) * 100).toFixed(0)}%
              </label>
              <input
                type="range"
                min="0"
                max="1"
                step="0.1"
                value={settings.cluster_balance_weight ?? 0.35}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    cluster_balance_weight: parseFloat(e.target.value),
                  })
                }
                className="w-full h-2 bg-gray-200 dark:bg-gray-600 rounded-lg appearance-none cursor-pointer transition-colors duration-200"
              />
              <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mt-1">
                <span>Geography Priority (0%)</span>
                <span>Balanced (50%)</span>
                <span>Even Days Priority (100%)</span>
              </div>
              <p className="text-xs text-gray-600 mt-2">
                <strong>Recommended: 30-40%</strong> - Lower values keep geographic areas together (better for tight routes). Higher values split areas to balance day sizes.
              </p>
            </div>

            <div className="bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg p-4 transition-colors duration-200">
              <h5 className="text-sm font-semibold text-gray-800 dark:text-white mb-2">Quick Presets</h5>
              <div className="flex gap-2 flex-wrap">
                <button
                  onClick={() =>
                    setSettings({
                      ...settings,
                      clustering_tightness: 0.8,
                      cluster_balance_weight: 0.3,
                    })
                  }
                  className="px-3 py-1 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 transition-colors font-medium"
                >
                  Tight Geographic Loops (Recommended)
                </button>
                <button
                  onClick={() =>
                    setSettings({
                      ...settings,
                      clustering_tightness: 0.65,
                      cluster_balance_weight: 0.5,
                    })
                  }
                  className="px-3 py-1 text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-900 dark:text-white rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                >
                  Balanced
                </button>
                <button
                  onClick={() =>
                    setSettings({
                      ...settings,
                      clustering_tightness: 0.3,
                      cluster_balance_weight: 0.8,
                    })
                  }
                  className="px-3 py-1 text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-900 dark:text-white rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                >
                  Even Day Sizes
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="pt-6 space-y-3">
        <div className="bg-blue-50 dark:bg-blue-900 border border-blue-200 dark:border-blue-700 rounded-lg p-3 text-sm text-gray-700 dark:text-gray-200 dark:text-gray-200 transition-colors duration-200">
          <p className="font-medium text-blue-900 dark:text-blue-200 mb-1">Choose how to apply settings:</p>
          <ul className="space-y-1 text-xs">
            <li className="flex items-start gap-2">
              <RefreshCw className="w-3 h-3 mt-0.5 text-blue-600 flex-shrink-0" />
              <span><strong>Refresh Times:</strong> Update times while keeping current route assignments</span>
            </li>
            <li className="flex items-start gap-2">
              <Zap className="w-3 h-3 mt-0.5 text-green-600 flex-shrink-0" />
              <span><strong>Re-optimize:</strong> Completely rebuild route for best optimization</span>
            </li>
          </ul>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            onClick={handleApplyAndRefreshTimes}
            disabled={isSaving || !settingsLoaded}
            className="flex items-center justify-center gap-2 px-4 py-3 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed transition-colors font-medium text-sm"
            title="Apply settings and refresh route times without reassigning facilities to different days"
          >
            <RefreshCw className="w-4 h-4" />
            {isSaving ? 'Applying...' : 'Apply & Refresh Times'}
          </button>
          <button
            onClick={handleApplyAndReoptimize}
            disabled={isSaving || !settingsLoaded}
            className="flex items-center justify-center gap-2 px-4 py-3 bg-green-600 text-white rounded-md hover:bg-green-700 disabled:bg-gray-400 disabled:cursor-not-allowed transition-colors font-medium text-sm"
            title="Apply settings and fully re-optimize route, reassigning facilities for best results"
          >
            <Zap className="w-4 h-4" />
            {isSaving ? 'Applying...' : 'Apply & Re-optimize'}
          </button>
        </div>

        {saveMessage && (
          <p className={`mt-2 text-sm text-center font-medium ${saveMessage.includes('success') || saveMessage.includes('refreshing') || saveMessage.includes('optimizing') ? 'text-green-600' : 'text-red-600'}`}>
            {saveMessage}
          </p>
        )}
      </div>
    </div>
  );
}
