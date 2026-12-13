import { useState, useEffect } from 'react';
import { withWalkthroughDemoRecords } from '../utils/ldarWalkthroughDemo';
import {
  X,
  Wind,
  Calendar,
  CheckCircle2,
  Loader2,
  ShieldCheck,
  ChevronDown,
  AlertTriangle,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import {
  supabase,
  type Facility,
  type LDARSurvey,
  type LDARSurveyFrequency,
  type LDARSurveyMethod,
  type LDAREquipmentCertification,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAuth } from '../contexts/AuthContext';
import {
  LDAR_FREQUENCY_LABELS,
  LDAR_FREQUENCY_DAYS,
  LDAR_SURVEY_METHODS,
  LDAR_FACILITY_TYPES,
  LDAR_REGULATIONS_CATALOG,
  addDaysToIso,
  computeFacilityLdarScheduleDates,
  getTodayInAccountTimeZone,
  loadLdarShiftPrefs,
  saveLdarShiftPrefs,
} from '../utils/ldar';
import {
  enqueueFacilityPatch,
  enqueueLdarSurveySave,
  generateOfflineUuid,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';

interface LDARBulkActionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedFacilities: Facility[];
  accountId: string;
  initialTab?: 'survey' | 'schedule';
  onCompleted: () => void;
  onLdarRouteStopCompleted?: (facilityId: string, surveyId: string) => Promise<boolean>;
}

export default function LDARBulkActionsModal({
  isOpen,
  onClose,
  selectedFacilities,
  accountId,
  initialTab = 'survey',
  onCompleted,
  onLdarRouteStopCompleted,
}: LDARBulkActionsModalProps) {
  const { darkMode } = useDarkMode();
  const { user, supabaseUser } = useAuth();
  const fallbackName =
    user?.fullName?.trim() ||
    user?.email?.split('@')[0] ||
    supabaseUser?.email?.split('@')[0] ||
    'Field Inspector';

  const shiftPrefs = loadLdarShiftPrefs(accountId);
  const todayIso = getTodayInAccountTimeZone();

  const [activeTab, setActiveTab] = useState<'survey' | 'schedule'>(initialTab);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Tab 1: Bulk Log Clean Surveys state
  const [surveyDate, setSurveyDate] = useState(todayIso);
  const [surveyMethod, setSurveyMethod] = useState<LDARSurveyMethod>('OGI');
  const [inspectorName, setInspectorName] = useState(shiftPrefs.inspectorName || fallbackName);
  const [equipmentCatalog, setEquipmentCatalog] = useState<LDAREquipmentCertification[]>([]);
  const [equipmentId, setEquipmentId] = useState(shiftPrefs.equipmentId || '');
  const [cameraModel, setCameraModel] = useState(shiftPrefs.cameraModel || 'FLIR GF320');
  const [cameraSerial, setCameraSerial] = useState(shiftPrefs.cameraSerial || '');
  const [dailyQaCompleted, setDailyQaCompleted] = useState(true);
  const [surveyNotes, setSurveyNotes] = useState('');

  // Tab 2: Bulk Configure Schedule & Rules state
  const [frequency, setFrequency] = useState<LDARSurveyFrequency | '__keep__'>('__keep__');
  const [primaryMethod, setPrimaryMethod] = useState<LDARSurveyMethod | '__keep__'>('__keep__');
  const [facilityType, setFacilityType] = useState<string>('__keep__');
  const [regionBasin, setRegionBasin] = useState<string>('');
  const [updateRegulations, setUpdateRegulations] = useState(false);
  const [regulations, setRegulations] = useState<string[]>(['EPA NSPS OOOOb']);
  const [showAllRegulations, setShowAllRegulations] = useState(false);
  const [bulkLastSurveyDate, setBulkLastSurveyDate] = useState<string>('');

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab);
    setError(null);
    supabase
      .from('ldar_equipment_certifications')
      .select('*')
      .eq('account_id', accountId)
      .in('item_category', ['ogi_camera', 'method21_analyzer'])
      .order('name')
      .then(({ data }) => {
        if (data) {
          const items = withWalkthroughDemoRecords(
            accountId,
            'certifications',
            data as LDAREquipmentCertification[],
          ).filter(i => i.item_category === 'ogi_camera' || i.item_category === 'method21_analyzer');
          setEquipmentCatalog(items);
          if (!equipmentId && items.length > 0) {
            setEquipmentId(items[0].id);
            setCameraModel(items[0].model || items[0].name);
            setCameraSerial(items[0].serial_number || '');
          }
        }
      });
  }, [isOpen, accountId, initialTab, equipmentId]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, saving, onClose]);

  if (!isOpen || selectedFacilities.length === 0) return null;

  const handleBulkCleanSurveys = async () => {
    if (!inspectorName.trim()) {
      setError('Inspector name is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let authUid: string | null = supabaseUser?.id ?? user?.authUserId ?? null;
      if (!authUid && !isOfflineNow()) {
        try {
          const { data: authRes } = await supabase.auth.getUser();
          authUid = authRes?.user?.id ?? null;
        } catch {
          // Offline or unreachable — proceed with cached identity
        }
      }
      const nowIso = new Date().toISOString();
      const startedIso = new Date(`${surveyDate}T08:00:00`).toISOString();

      saveLdarShiftPrefs(accountId, {
        ...shiftPrefs,
        inspectorName: inspectorName.trim(),
        equipmentId,
        cameraModel: cameraModel.trim(),
        cameraSerial: cameraSerial.trim(),
      });

      const rows = selectedFacilities.map(fac => ({
        account_id: accountId,
        facility_id: fac.id,
        survey_method: surveyMethod,
        survey_reason: 'Routine' as const,
        status: 'completed' as const,
        inspector_name: inspectorName.trim(),
        additional_inspectors: [],
        survey_date: surveyDate,
        started_at: startedIso,
        ended_at: nowIso,
        equipment_id: surveyMethod === 'AVO' ? null : equipmentId || null,
        camera_model: surveyMethod === 'AVO' ? null : cameraModel.trim() || null,
        camera_serial: surveyMethod === 'AVO' ? null : cameraSerial.trim() || null,
        daily_qa_completed: surveyMethod === 'AVO' ? true : dailyQaCompleted,
        daily_qa_mode: 'operating_envelope' as const,
        sky_conditions: 'Clear',
        deviated_from_plan: false,
        leaks_found_count: 0,
        leaks_repaired_during_survey: 0,
        notes: surveyNotes.trim() || null,
        updated_at: nowIso,
        ...(authUid ? { created_by: authUid } : {}),
      }));

      const buildSchedulePatch = (fac: Facility): Partial<Facility> | undefined => {
        if (fac.ldar_last_survey_date && surveyDate < fac.ldar_last_survey_date) return undefined;
        const freq = fac.ldar_survey_frequency || 'quarterly';
        return freq === 'exempt'
          ? { ldar_last_survey_date: surveyDate }
          : {
              ldar_last_survey_date: surveyDate,
              ldar_next_survey_due: addDaysToIso(
                surveyDate,
                (LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly).dueDays,
              ),
              ldar_earliest_window_date: addDaysToIso(
                surveyDate,
                (LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly).windowOpenDays,
              ),
            };
      };

      const queueBulkSurveysOffline = async () => {
        const queuedSurveys: LDARSurvey[] = [];
        for (let idx = 0; idx < selectedFacilities.length; idx++) {
          const fac = selectedFacilities[idx];
          const row = rows[idx];
          const localId = generateOfflineUuid();
          const patch = buildSchedulePatch(fac);
          const snapshotSurvey: LDARSurvey = {
            ...(row as unknown as LDARSurvey),
            id: localId,
            created_at: nowIso,
            updated_at: nowIso,
          };
          await enqueueLdarSurveySave({
            accountId,
            userId: authUid,
            facilityId: fac.id,
            facilityName: fac.name,
            surveyId: localId,
            payload: row,
            snapshotSurvey,
            sessionLeakIds: [],
            facilityPatch: patch,
          });
          if (patch) {
            await enqueueFacilityPatch({
              accountId,
              facilityId: fac.id,
              facilityName: fac.name,
              patch,
              label: `LDAR schedule roll-forward · ${fac.name}`,
            });
          }
          queuedSurveys.push(snapshotSurvey);
        }
        if (onLdarRouteStopCompleted) {
          for (const surv of queuedSurveys) {
            await onLdarRouteStopCompleted(surv.facility_id, surv.id);
          }
        }
        onCompleted();
        onClose();
      };

      if (isOfflineNow()) {
        await queueBulkSurveysOffline();
        return;
      }

      try {
        const { data: inserted, error: insErr } = await supabase
          .from('ldar_surveys')
          .insert(rows)
          .select('*');
        if (insErr) throw insErr;

        const savedSurveys = (inserted || []) as LDARSurvey[];

        // Roll forward each facility's schedule window according to its configured frequency
        await Promise.all(
          selectedFacilities.map(async fac => {
            const patch = buildSchedulePatch(fac);
            if (!patch) return;
            await supabase.from('facilities').update(patch).eq('id', fac.id);
          }),
        );

        if (onLdarRouteStopCompleted) {
          for (const surv of savedSurveys) {
            await onLdarRouteStopCompleted(surv.facility_id, surv.id);
          }
        }

        onCompleted();
        onClose();
      } catch (bulkErr) {
        if (isOfflineOrNetworkError(bulkErr)) {
          await queueBulkSurveysOffline();
          return;
        }
        throw bulkErr;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log bulk LDAR surveys.');
    } finally {
      setSaving(false);
    }
  };

  const handleBulkScheduleApply = async () => {
    setSaving(true);
    setError(null);
    const buildPatch = (fac: Facility): Partial<Facility> => {
      const patch: Partial<Facility> = {};
      const nextFreq: LDARSurveyFrequency =
        frequency === '__keep__' ? fac.ldar_survey_frequency || 'quarterly' : frequency;

      if (frequency !== '__keep__') {
        patch.ldar_survey_frequency = frequency;
      }
      if (primaryMethod !== '__keep__') {
        patch.ldar_primary_method = primaryMethod;
      }
      if (bulkLastSurveyDate) {
        patch.ldar_last_survey_date = bulkLastSurveyDate;
      }

      if (frequency !== '__keep__' || bulkLastSurveyDate) {
        const effectiveLastDate = bulkLastSurveyDate || fac.ldar_last_survey_date || null;
        const schedule = computeFacilityLdarScheduleDates({
          frequency: nextFreq,
          lastSurveyDate: effectiveLastDate,
          // Preserve a manually scheduled initial due date when the pad has no last survey date
          manualNextSurveyDue:
            !effectiveLastDate && nextFreq !== 'exempt' ? fac.ldar_next_survey_due : null,
        });
        patch.ldar_next_survey_due = schedule.nextSurveyDue;
        patch.ldar_earliest_window_date = schedule.earliestWindowDate;
      }

      if (facilityType !== '__keep__') {
        patch.ldar_facility_type = facilityType;
      }
      if (regionBasin.trim()) {
        patch.ldar_region_basin = regionBasin.trim();
      }
      if (updateRegulations) {
        patch.ldar_applicable_regulations = regulations;
      }
      return patch;
    };

    const queueScheduleOffline = async () => {
      for (const fac of selectedFacilities) {
        const patch = buildPatch(fac);
        if (Object.keys(patch).length === 0) continue;
        await enqueueFacilityPatch({
          accountId,
          facilityId: fac.id,
          facilityName: fac.name,
          patch,
          label: `LDAR bulk schedule · ${fac.name}`,
        });
      }
      onCompleted();
      onClose();
    };

    try {
      const actionable = selectedFacilities
        .map(fac => ({ fac, patch: buildPatch(fac) }))
        .filter(item => Object.keys(item.patch).length > 0);

      if (actionable.length === 0) {
        setError('Select at least one schedule, classification, basin, or regulation field to update.');
        setSaving(false);
        return;
      }

      if (isOfflineNow()) {
        await queueScheduleOffline();
        return;
      }
      const BATCH_SIZE = 20;
      for (let i = 0; i < actionable.length; i += BATCH_SIZE) {
        const chunk = actionable.slice(i, i + BATCH_SIZE);
        await Promise.all(
          chunk.map(async ({ fac, patch }) => {
            const { error: upErr } = await supabase.from('facilities').update(patch).eq('id', fac.id);
            if (upErr) throw upErr;
          }),
        );
      }

      onCompleted();
      onClose();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await queueScheduleOffline();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to update LDAR schedules.');
    } finally {
      setSaving(false);
    }
  };

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 shadow-sm';

  const inputClass = darkMode
    ? 'w-full px-3 py-2 rounded-lg border border-white/[0.11] bg-[#182234] focus:bg-[#1E293B] text-slate-100 placeholder:text-slate-500 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors'
    : 'w-full px-3 py-2 rounded-lg border border-slate-300/90 bg-slate-50/70 focus:bg-white text-slate-900 placeholder:text-slate-400 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors';

  const labelClass = 'block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5';

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Bulk LDAR Actions"
        className="fixed inset-0 z-[1000005] flex items-center justify-center p-0 sm:p-4 bg-slate-950/75 backdrop-blur-md"
        onClick={() => {
          if (!saving) onClose();
        }}
      >
        <div
          data-tour="ldar-bulk"
          className={`relative w-full max-w-3xl h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
            darkMode
              ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
              : 'bg-slate-50 border-slate-200/90 text-slate-900'
          }`}
          onClick={e => e.stopPropagation()}
        >
          {/* Slim Top Header */}
          <div
            className={`px-5 py-3.5 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3.5 border-b flex items-center justify-between gap-3 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <Wind className="w-4 h-4 text-teal-500 shrink-0" />
                <h2 className="text-base font-bold tracking-tight">Bulk LDAR Actions</h2>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                  {selectedFacilities.length} facilit{selectedFacilities.length === 1 ? 'y' : 'ies'}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Log clean surveys or apply monitoring schedules across all selected sites at once
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Underline Mode Tabs */}
          <div
            className={`px-5 border-b flex gap-2 shrink-0 ${
              darkMode ? 'bg-[#0F1623] border-white/[0.07]' : 'bg-white border-slate-200/90'
            }`}
          >
            <button
              type="button"
              onClick={() => setActiveTab('survey')}
              className={`flex items-center gap-2 px-3.5 py-3 text-xs font-semibold border-b-2 transition-colors ${
                activeTab === 'survey'
                  ? 'border-teal-500 text-teal-600 dark:text-teal-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
              Log Clean Surveys (0 Leaks)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('schedule')}
              className={`flex items-center gap-2 px-3.5 py-3 text-xs font-semibold border-b-2 transition-colors ${
                activeTab === 'schedule'
                  ? 'border-teal-500 text-teal-600 dark:text-teal-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Calendar className="w-4 h-4" />
              Configure Schedule &amp; Regulations
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
            {error && (
              <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {activeTab === 'survey' ? (
              <div className="space-y-4">
                <div
                  className={`rounded-xl border p-3.5 text-xs ${
                    darkMode
                      ? 'bg-teal-500/[0.07] border-teal-500/25 text-slate-200'
                      : 'bg-teal-50/70 border-teal-200 text-slate-800'
                  }`}
                >
                  Records a completed, zero-leak Routine survey for each of the{' '}
                  <strong>{selectedFacilities.length}</strong> selected sites and automatically rolls each facility&apos;s next due date forward.
                </div>

                <section className={`${cardClass} space-y-4`}>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={labelClass}>Survey Date *</label>
                      <input
                        type="date"
                        value={surveyDate}
                        onChange={e => setSurveyDate(e.target.value)}
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <label className={labelClass}>Monitoring Method *</label>
                      <select
                        value={surveyMethod}
                        onChange={e => setSurveyMethod(e.target.value as LDARSurveyMethod)}
                        className={inputClass}
                      >
                        {LDAR_SURVEY_METHODS.map(m => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelClass}>Lead Inspector *</label>
                      <input
                        type="text"
                        value={inspectorName}
                        onChange={e => setInspectorName(e.target.value)}
                        className={inputClass}
                      />
                    </div>
                  </div>

                  <div>
                    <label className={labelClass}>Batch Survey Notes (Optional)</label>
                    <input
                      type="text"
                      value={surveyNotes}
                      onChange={e => setSurveyNotes(e.target.value)}
                      placeholder="e.g. Routine quarterly OGI route — zero fugitive plumes observed"
                      className={inputClass}
                    />
                  </div>
                </section>

                {surveyMethod !== 'AVO' && (
                  <section className={`${cardClass} space-y-4`}>
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100 pb-2 border-b border-slate-100 dark:border-white/[0.06]">
                      <ShieldCheck className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                      Monitoring Instrument &amp; Daily QA
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      {equipmentCatalog.length > 0 && (
                        <div>
                          <label className={labelClass}>Registered Camera</label>
                          <select
                            value={equipmentId}
                            onChange={e => {
                              const id = e.target.value;
                              setEquipmentId(id);
                              const found = equipmentCatalog.find(item => item.id === id);
                              if (found) {
                                setCameraModel(found.model || found.name);
                                setCameraSerial(found.serial_number || '');
                              }
                            }}
                            className={inputClass}
                          >
                            <option value="">Manual Entry</option>
                            {equipmentCatalog.map(eq => (
                              <option key={eq.id} value={eq.id}>
                                {eq.name} {eq.serial_number ? `(SN: ${eq.serial_number})` : ''}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      <div>
                        <label className={labelClass}>Instrument Model</label>
                        <input
                          type="text"
                          value={cameraModel}
                          onChange={e => setCameraModel(e.target.value)}
                          placeholder="FLIR GF320"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className={labelClass}>Serial Number</label>
                        <input
                          type="text"
                          value={cameraSerial}
                          onChange={e => setCameraSerial(e.target.value)}
                          placeholder="Optional"
                          className={inputClass}
                        />
                      </div>
                    </div>
                    <label className="inline-flex items-center gap-2.5 text-xs font-medium cursor-pointer text-slate-700 dark:text-slate-200">
                      <input
                        type="checkbox"
                        checked={dailyQaCompleted}
                        onChange={e => setDailyQaCompleted(e.target.checked)}
                        className="rounded border-slate-300 dark:border-white/20 text-teal-600 focus:ring-teal-500"
                      />
                      Daily camera calibration / Appendix K verification passed
                    </label>
                  </section>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <section className={`${cardClass} space-y-4`}>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={labelClass}>Monitoring Frequency</label>
                      <select
                        value={frequency}
                        onChange={e => setFrequency(e.target.value as LDARSurveyFrequency | '__keep__')}
                        className={inputClass}
                      >
                        <option value="__keep__">(Keep Existing Frequency)</option>
                        {Object.entries(LDAR_FREQUENCY_LABELS).map(([k, lbl]) => (
                          <option key={k} value={k}>
                            {lbl}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelClass}>Primary Survey Method</label>
                      <select
                        value={primaryMethod}
                        onChange={e => setPrimaryMethod(e.target.value as LDARSurveyMethod | '__keep__')}
                        className={inputClass}
                      >
                        <option value="__keep__">(Keep Existing Method)</option>
                        {LDAR_SURVEY_METHODS.map(m => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelClass}>Facility Classification</label>
                      <select
                        value={facilityType}
                        onChange={e => setFacilityType(e.target.value)}
                        className={inputClass}
                      >
                        <option value="__keep__">(Keep Existing Type)</option>
                        {LDAR_FACILITY_TYPES.map(ft => (
                          <option key={ft} value={ft}>
                            {ft}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className={labelClass}>Region / Basin (Leave blank to keep existing)</label>
                      <input
                        type="text"
                        value={regionBasin}
                        onChange={e => setRegionBasin(e.target.value)}
                        placeholder="e.g. Anadarko / SCOOP"
                        className={inputClass}
                      />
                    </div>
                    <div>
                      <label className={labelClass}>Set Baseline Last Survey Date (Optional)</label>
                      <input
                        type="date"
                        value={bulkLastSurveyDate}
                        onChange={e => setBulkLastSurveyDate(e.target.value)}
                        className={inputClass}
                      />
                    </div>
                  </div>
                </section>

                <section className={`${cardClass} space-y-3`}>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label className="inline-flex items-center gap-2.5 text-xs font-semibold cursor-pointer text-slate-800 dark:text-slate-100">
                      <input
                        type="checkbox"
                        checked={updateRegulations}
                        onChange={e => setUpdateRegulations(e.target.checked)}
                        className="rounded border-slate-300 dark:border-white/20 text-teal-600 focus:ring-teal-500"
                      />
                      Apply Applicable Federal &amp; State LDAR Programs ({regulations.length})
                    </label>
                    {updateRegulations && (
                      <button
                        type="button"
                        onClick={() => setShowAllRegulations(prev => !prev)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                      >
                        <span>{showAllRegulations ? 'Done' : 'Edit programs'}</span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform ${showAllRegulations ? 'rotate-180' : ''}`}
                        />
                      </button>
                    )}
                  </div>

                  {updateRegulations && (
                    !showAllRegulations ? (
                      <div className="flex flex-wrap gap-1.5">
                        {regulations.map(code => (
                          <span
                            key={code}
                            className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium bg-teal-500/12 text-teal-700 dark:text-teal-300 border border-teal-500/25"
                          >
                            {code}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {LDAR_REGULATIONS_CATALOG.map(reg => {
                          const selected = regulations.includes(reg.code);
                          return (
                            <button
                              key={reg.code}
                              type="button"
                              onClick={() =>
                                setRegulations(prev =>
                                  prev.includes(reg.code)
                                    ? prev.filter(r => r !== reg.code)
                                    : [...prev, reg.code],
                                )
                              }
                              className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                                selected
                                  ? 'bg-teal-600 text-white border-teal-600'
                                  : darkMode
                                    ? 'bg-[#182234] text-slate-300 border-white/[0.1] hover:border-white/[0.22]'
                                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                              }`}
                            >
                              {reg.code}
                            </button>
                          );
                        })}
                      </div>
                    )
                  )}
                </section>
              </div>
            )}
          </div>

          {/* Footer */}
          <div
            className={`px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pb-3.5 border-t flex items-center justify-between gap-2 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() =>
                activeTab === 'survey' ? void handleBulkCleanSurveys() : void handleBulkScheduleApply()
              }
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              {activeTab === 'survey'
                ? `Log ${selectedFacilities.length} Clean Survey${selectedFacilities.length === 1 ? '' : 's'}`
                : `Update ${selectedFacilities.length} Facilit${selectedFacilities.length === 1 ? 'y' : 'ies'}`}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
