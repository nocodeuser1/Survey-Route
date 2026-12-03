import { useState, useEffect, useRef } from 'react';
import { Settings, MapPin } from 'lucide-react';
import { supabase, UserSettings } from '../lib/supabase';

interface RoutePlanningControlsProps {
  userId: string;
  accountId?: string;
  authUserId?: string;
  // Awaited so the Generate button stays locked until the run settles.
  onGenerate: (settings: UserSettings) => Promise<unknown> | void;
  /** @deprecated Unused; Default Visit Duration is applied from Route Planning Settings. */
  onVisitDurationChange?: (duration: number) => void;
  isGenerating: boolean;
  disabled?: boolean;
  lastUsedSettings?: UserSettings | null;
}

export default function RoutePlanningControls({
  userId,
  accountId,
  authUserId,
  onGenerate,
  isGenerating,
  disabled = false,
  lastUsedSettings,
}: RoutePlanningControlsProps) {
  const effectiveAccountId = accountId || userId;
  const effectiveAuthUserId = authUserId || userId;
  const [settings, setSettings] = useState<UserSettings>({
    id: '',
    user_id: effectiveAuthUserId,
    max_facilities_per_day: 8,
    max_hours_per_day: 8,
    default_visit_duration_minutes: 30,
    use_facilities_constraint: false,
    use_hours_constraint: true,
    map_preference: 'google',
    include_google_earth: false,
    location_permission_granted: false,
    updated_at: '',
  });
  // True once `settings` holds real saved values (lastUsedSettings or a DB
  // row), never the placeholder above.
  const [hasSavedSettings, setHasSavedSettings] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  // Set synchronously on the first tap so a double tap can't start two runs.
  const startingRef = useRef(false);

  useEffect(() => {
    // If lastUsedSettings is provided, use that instead of loading from database
    if (lastUsedSettings) {
      setSettings(lastUsedSettings);
      setHasSavedSettings(true);
    } else {
      setHasSavedSettings(false);
      loadSettings();
    }
  }, [effectiveAccountId, lastUsedSettings]);

  const loadSettings = async () => {
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', effectiveAccountId)
        .maybeSingle();

      if (error) throw error;

      if (data) {
        setSettings({
          ...data,
          max_hours_per_day: Number(data.max_hours_per_day),
        });
        setHasSavedSettings(true);
      } else {
        const defaultSettings = {
          user_id: effectiveAuthUserId,
          account_id: effectiveAccountId,
          max_facilities_per_day: 8,
          max_hours_per_day: 8,
          default_visit_duration_minutes: 30,
          use_facilities_constraint: false,
          use_hours_constraint: true,
          map_preference: 'google' as const,
          include_google_earth: false,
          location_permission_granted: false,
        };

        const { data: newSettings, error: insertError } = await supabase
          .from('user_settings')
          .upsert(defaultSettings, {
            onConflict: 'account_id',
            ignoreDuplicates: false,
          })
          .select()
          .single();

        if (insertError && insertError.code !== '23505') throw insertError;

        if (newSettings) {
          setSettings({
            ...newSettings,
            max_hours_per_day: Number(newSettings.max_hours_per_day),
          });
          setHasSavedSettings(true);
        } else {
          setSettings({
            id: '',
            ...defaultSettings,
            updated_at: '',
          });
        }
      }
    } catch (err) {
      console.error('Error loading settings:', err);
    }
  };

  // Re-read the account's saved settings right before generating, so a change
  // made in Settings (or on another device) since this panel loaded is used.
  // Bounded at 10s; null on any failure or missing row.
  const fetchSavedSettings = async (): Promise<UserSettings | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', effectiveAccountId)
        .abortSignal(controller.signal)
        .maybeSingle();
      if (error || controller.signal.aborted || !data) return null;
      return { ...data, max_hours_per_day: Number(data.max_hours_per_day) };
    } catch (err) {
      console.error('Error re-reading settings before generating:', err);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const handleGenerate = async () => {
    if (startingRef.current || isGenerating || disabled) return;
    startingRef.current = true;
    setIsStarting(true);
    setStartError(null);
    try {
      const saved = await fetchSavedSettings();
      if (saved) setSettings(saved);
      const settingsToUse = saved ?? (hasSavedSettings ? settings : null);
      if (!settingsToUse) {
        setStartError("Couldn't load your route settings. Check your connection and try again.");
        return;
      }
      await onGenerate(settingsToUse);
    } finally {
      startingRef.current = false;
      setIsStarting(false);
    }
  };

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-6 transition-colors duration-200">
      <div className="flex items-center gap-2 mb-4">
        <Settings className="w-5 h-5 text-blue-600 dark:text-blue-400" />
        <h2 className="text-xl font-semibold text-gray-800 dark:text-white">Generate Routes</h2>
      </div>

      <div className="space-y-4">
        <div className="bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700 rounded-lg p-4 transition-colors duration-200">
          <h3 className="text-sm font-semibold text-blue-900 dark:text-blue-200 mb-3">Current Settings</h3>
          <div className="space-y-2 text-sm text-blue-800 dark:text-blue-200">
            <div className="flex justify-between">
              <span>Visit Duration:</span>
              <span className="font-medium">{settings.default_visit_duration_minutes} mins</span>
            </div>
            <div className="flex justify-between">
              <span>Max Facilities/Day:</span>
              <span className="font-medium">
                {settings.use_facilities_constraint ? settings.max_facilities_per_day : 'Unlimited'}
              </span>
            </div>
            <div className="flex justify-between">
              <span>Max Hours/Day:</span>
              <span className="font-medium">
                {settings.use_hours_constraint ? `${settings.max_hours_per_day}h` : 'Unlimited'}
              </span>
            </div>
          </div>
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('navigate-to-settings'))}
            className="mt-3 text-xs text-blue-700 dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-100 underline font-medium"
          >
            Change settings →
          </button>
        </div>

        <button
          onClick={handleGenerate}
          disabled={disabled || isGenerating || isStarting}
          className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed transition-colors font-medium"
        >
          {isGenerating || isStarting ? (
            <>
              <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
              Generating Routes...
            </>
          ) : (
            <>
              <MapPin className="w-5 h-5" />
              Generate Optimized Routes
            </>
          )}
        </button>
        {startError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">{startError}</p>
        )}
      </div>
    </div>
  );
}
