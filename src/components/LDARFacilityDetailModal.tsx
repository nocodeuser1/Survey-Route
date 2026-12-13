import { useState, useEffect, useMemo } from 'react';
import { isDemoLdarId, withWalkthroughDemoRecords } from '../utils/ldarWalkthroughDemo';
import {
  X,
  Wind,
  Flame,
  Plus,
  Calendar,
  ShieldCheck,
  Navigation,
  Cpu,
  ExternalLink,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Trash2,
  Building2,
  ChevronDown,
  ChevronRight,
  SlidersHorizontal,
  MapPin,
  Pencil,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import LDARSitePlanSection from './LDARSitePlanSection';
import LDARObservationPathSection from './LDARObservationPathSection';
import LDARSurveyModal from './LDARSurveyModal';
import LDARLeakModal from './LDARLeakModal';
import {
  supabase,
  type Facility,
  type FacilityStatus,
  type LDARSurvey,
  type LDARLeak,
  type LDARSurveyFrequency,
  type LDARAvoFrequency,
  type LDARSurveyMethod,
  type LDAREquipmentUnit,
  type LDARSubFacility,
  type LDARComponentCounts,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAccount } from '../contexts/AccountContext';
import { useAuth } from '../contexts/AuthContext';
import { useFacilityIdLabel } from '../hooks/useFacilityIdLabel';
import {
  LDAR_REGULATIONS_CATALOG,
  LDAR_FREQUENCY_LABELS,
  LDAR_FREQUENCY_DAYS,
  LDAR_AVO_FREQUENCY_OPTIONS,
  LDAR_SURVEY_METHODS,
  LDAR_FACILITY_TYPES,
  getFacilityLdarCompliance,
  calculateStrictestLeakDeadlines,
  computeFacilityLdarScheduleDates,
  getLdarPlanFileHref,
  getLeakStatusMeta,
  getNextActionDeadlineForLeak,
  addDaysToIso,
  getTodayInAccountTimeZone,
  normalizeLdarInventory,
} from '../utils/ldar';
import { formatDate } from '../utils/dateUtils';
import {
  FACILITY_STATUS_OPTIONS,
  normalizeFacilityStatus,
  buildFacilityStatusPatch,
} from '../utils/facilityStatus';
import {
  enqueueFacilityPatch,
  getCachedAccountLdarLeaks,
  getCachedAccountLdarSurveys,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeLdarLeaksWithOfflineQueue,
  mergeLdarSurveysWithOfflineQueue,
} from '../lib/offlineSyncEngine';

interface LDARFacilityDetailModalProps {
  facility: Facility;
  accountId: string;
  userId: string;
  defaultInspectorName?: string;
  initialTab?: 'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory';
  onClose: () => void;
  onFacilityUpdated: (updated?: Partial<Facility>) => void;
  onLdarSurveyCompleted?: (facilityId: string, surveyId: string) => void;
  onOpenGeneralFacilityModal?: (facility: Facility) => void;
}

const DEFAULT_COUNTS: LDARComponentCounts = {
  valves: 24,
  connectors: 68,
  flanges: 16,
  thief_hatches: 4,
  prvs: 2,
  pneumatics: 4,
  pumps_compressors: 1,
  open_ended_lines: 0,
};

const SUB_FACILITY_TYPES = [
  'Compressor',
  'Closed Vent System',
  'Tank Battery',
  'Separator',
  'Wellhead',
  'Flare / Combustor',
  'Pneumatic / Pump',
  'Other',
] as const;

function parseOptionalSubCoordinates(
  rawLat: string,
  rawLng: string,
): { ok: true; latitude: number | null; longitude: number | null } | { ok: false; error: string } {
  const latStr = rawLat.trim();
  const lngStr = rawLng.trim();
  if (!latStr && !lngStr) {
    return { ok: true, latitude: null, longitude: null };
  }
  if (!latStr || !lngStr) {
    return { ok: false, error: 'Enter both latitude and longitude, or leave both blank.' };
  }
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    return { ok: false, error: 'Coordinates must be valid (latitude -90 to 90, longitude -180 to 180).' };
  }
  return { ok: true, latitude: lat, longitude: lng };
}

export default function LDARFacilityDetailModal({
  facility,
  accountId,
  userId,
  defaultInspectorName = '',
  initialTab = 'schedule',
  onClose,
  onFacilityUpdated,
  onLdarSurveyCompleted,
  onOpenGeneralFacilityModal,
}: LDARFacilityDetailModalProps) {
  const { darkMode } = useDarkMode();
  const { isAgencyAdmin, accountRole } = useAccount();
  const { supabaseUser, user: authProfile } = useAuth();
  const isAccountAdmin = isAgencyAdmin || accountRole === 'account_admin';
  const authUserId = supabaseUser?.id ?? authProfile?.authUserId ?? null;
  const facilityIdLabel = useFacilityIdLabel();

  const [activeTab, setActiveTab] = useState<'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory'>(
    initialTab,
  );
  const [, setRenderBump] = useState(0);
  // Follow initialTab when a caller (the guided walkthrough) changes it.
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // Schedule & Regulations form state
  const [frequency, setFrequency] = useState<LDARSurveyFrequency>(
    facility.ldar_survey_frequency || 'quarterly',
  );
  const [primaryMethod, setPrimaryMethod] = useState<LDARSurveyMethod>(
    facility.ldar_primary_method || 'OGI',
  );
  const [facilityType, setFacilityType] = useState(
    facility.ldar_facility_type || 'Well Site',
  );
  const [regionBasin, setRegionBasin] = useState(facility.ldar_region_basin || '');
  const [lastSurveyDate, setLastSurveyDate] = useState(facility.ldar_last_survey_date || '');
  const [nextSurveyDue, setNextSurveyDue] = useState(facility.ldar_next_survey_due || '');
  const [avoFrequency, setAvoFrequency] = useState<'' | LDARAvoFrequency>(
    facility.ldar_avo_frequency ?? '',
  );
  const [lastAvoDate, setLastAvoDate] = useState(facility.ldar_last_avo_date || '');
  const [nextAvoDue, setNextAvoDue] = useState(facility.ldar_next_avo_due || '');
  const [plannedShutdownDate, setPlannedShutdownDate] = useState(
    facility.ldar_planned_shutdown_date || '',
  );
  const [regulations, setRegulations] = useState<string[]>(
    facility.ldar_applicable_regulations && facility.ldar_applicable_regulations.length > 0
      ? facility.ldar_applicable_regulations
      : ['EPA NSPS OOOOb'],
  );
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [savingFacilityStatus, setSavingFacilityStatus] = useState(false);
  const [scheduleSavedToast, setScheduleSavedToast] = useState(false);
  const [showAllRegulations, setShowAllRegulations] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Inventory state
  const normalizedInitialInv = normalizeLdarInventory(facility.ldar_equipment_inventory);
  const [subFacilities, setSubFacilities] = useState<LDARSubFacility[]>(
    normalizedInitialInv.sub_facilities || [],
  );
  const [equipmentUnits, setEquipmentUnits] = useState<LDAREquipmentUnit[]>(
    normalizedInitialInv.equipment_units || [],
  );
  const [componentCounts, setComponentCounts] = useState<LDARComponentCounts>(
    normalizedInitialInv.component_counts || DEFAULT_COUNTS,
  );
  const [hasSavedCounts, setHasSavedCounts] = useState<boolean>(
    Boolean(normalizedInitialInv.component_counts),
  );
  const [newUnitTag, setNewUnitTag] = useState('');
  const [newUnitType, setNewUnitType] = useState('Separator');
  const [newSubName, setNewSubName] = useState('');
  const [newSubType, setNewSubType] = useState<string>('Compressor');
  const [newSubFreq, setNewSubFreq] = useState<LDARSurveyFrequency>('monthly');
  const [newSubMethod, setNewSubMethod] = useState<LDARSurveyMethod>('OGI');
  const [newSubDueDate, setNewSubDueDate] = useState('');
  const [newSubLat, setNewSubLat] = useState('');
  const [newSubLng, setNewSubLng] = useState('');
  const [newSubError, setNewSubError] = useState<string | null>(null);
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [editSubName, setEditSubName] = useState('');
  const [editSubType, setEditSubType] = useState<string>('Compressor');
  const [editSubFreq, setEditSubFreq] = useState<LDARSurveyFrequency>('monthly');
  const [editSubMethod, setEditSubMethod] = useState<LDARSurveyMethod>('OGI');
  const [editSubDueDate, setEditSubDueDate] = useState('');
  const [editSubLat, setEditSubLat] = useState('');
  const [editSubLng, setEditSubLng] = useState('');
  const [editSubError, setEditSubError] = useState<string | null>(null);
  const [savingInventory, setSavingInventory] = useState(false);
  const [inventorySavedToast, setInventorySavedToast] = useState(false);

  // Surveys & Leaks lists
  const [surveys, setSurveys] = useState<LDARSurvey[]>([]);
  const [leaks, setLeaks] = useState<LDARLeak[]>([]);
  const [loadingRecords, setLoadingRecords] = useState(true);
  const [leakFilter, setLeakFilter] = useState<'open' | 'all' | 'dor'>('open');

  // Child Modals
  const [showSurveyModal, setShowSurveyModal] = useState(false);
  const [editingSurvey, setEditingSurvey] = useState<LDARSurvey | null>(null);
  const [showLeakModal, setShowLeakModal] = useState(false);
  const [editingLeak, setEditingLeak] = useState<LDARLeak | null>(null);
  const [leakInitialSection, setLeakInitialSection] = useState<'details' | 'repair' | 'confirm' | 'dor'>('details');

  const loadRecords = async () => {
    setLoadingRecords(true);
    if (isDemoLdarId(facility.id)) {
      // Walkthrough example pad: its records live only in memory.
      setSurveys(withWalkthroughDemoRecords(accountId, 'surveys', [], facility.id));
      setLeaks(withWalkthroughDemoRecords(accountId, 'leaks', [], facility.id));
      setLoadingRecords(false);
      return;
    }
    try {
      const canSeeSurvey = (s: LDARSurvey) =>
        s.status !== 'draft' || isAccountAdmin || !s.created_by || s.created_by === authUserId;
      const [cachedSurveys, cachedLeaks] = await Promise.all([
        getCachedAccountLdarSurveys(accountId),
        getCachedAccountLdarLeaks(accountId),
      ]);
      const [localSurveys, localLeaks] = await Promise.all([
        mergeLdarSurveysWithOfflineQueue(accountId, cachedSurveys.filter(s => s.facility_id === facility.id), facility.id),
        mergeLdarLeaksWithOfflineQueue(accountId, cachedLeaks.filter(l => l.facility_id === facility.id), facility.id),
      ]);
      if (localSurveys.length > 0 || isOfflineNow()) setSurveys(localSurveys.filter(canSeeSurvey));
      if (localLeaks.length > 0 || isOfflineNow()) setLeaks(localLeaks);

      if (isOfflineNow()) return;

      const [survRes, leakRes] = await Promise.all([
        supabase
          .from('ldar_surveys')
          .select('*')
          .eq('facility_id', facility.id)
          .order('survey_date', { ascending: false }),
        supabase
          .from('ldar_leaks')
          .select('*')
          .eq('facility_id', facility.id)
          .order('detected_at', { ascending: false }),
      ]);
      if (survRes.data) {
        const merged = await mergeLdarSurveysWithOfflineQueue(accountId, survRes.data as LDARSurvey[], facility.id);
        setSurveys(merged.filter(canSeeSurvey));
      }
      if (leakRes.data) {
        setLeaks(await mergeLdarLeaksWithOfflineQueue(accountId, leakRes.data as LDARLeak[], facility.id));
      }
    } catch {
      // Keep local cached records already hydrated above.
    } finally {
      setLoadingRecords(false);
    }
  };

  useEffect(() => {
    void loadRecords();
  }, [facility.id]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || showSurveyModal || showLeakModal) return;
      // Yield if LDARObservationPathEditor / LDARSourceSelector is open above us
      if (document.querySelector('[data-ldar-editor-overlay="true"], [style*="1000001"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [showSurveyModal, showLeakModal, onClose]);

  const compliance = useMemo(
    () =>
      getFacilityLdarCompliance({
        ...facility,
        ldar_survey_frequency: frequency,
        ldar_primary_method: primaryMethod,
        ldar_last_survey_date: lastSurveyDate || null,
        ldar_next_survey_due: nextSurveyDue || null,
        ldar_avo_frequency: avoFrequency || null,
        ldar_last_avo_date: lastAvoDate || null,
        ldar_next_avo_due: nextAvoDue || null,
        ldar_applicable_regulations: regulations,
        ldar_open_leaks_count: leaks.filter(l => l.status !== 'repaired').length,
        ldar_dor_leaks_count: leaks.filter(
          l => l.status === 'dor_pending' || l.status === 'dor_approved',
        ).length,
      }),
    [facility, frequency, primaryMethod, lastSurveyDate, nextSurveyDue, avoFrequency, lastAvoDate, nextAvoDue, regulations, leaks],
  );

  const strictestRules = useMemo(
    () =>
      calculateStrictestLeakDeadlines({
        detectedAt: getTodayInAccountTimeZone(),
        applicableRegulations: regulations,
        plannedShutdownDate: plannedShutdownDate || null,
      }),
    [regulations, plannedShutdownDate],
  );

  const openLeaks = useMemo(() => leaks.filter(l => l.status !== 'repaired'), [leaks]);

  const filteredLeaks = useMemo(() => {
    if (leakFilter === 'open') return openLeaks;
    if (leakFilter === 'dor') {
      return leaks.filter(l => l.status === 'dor_pending' || l.status === 'dor_approved');
    }
    return leaks;
  }, [leaks, openLeaks, leakFilter]);

  const handleFrequencyChange = (nextFreq: LDARSurveyFrequency) => {
    setFrequency(nextFreq);
    if (nextFreq === 'exempt') {
      setNextSurveyDue('');
    } else if (lastSurveyDate) {
      const cfg = LDAR_FREQUENCY_DAYS[nextFreq] || LDAR_FREQUENCY_DAYS.quarterly;
      setNextSurveyDue(addDaysToIso(lastSurveyDate, cfg.dueDays));
    }
  };

  const handleLastSurveyDateChange = (nextDate: string) => {
    setLastSurveyDate(nextDate);
    if (!nextDate) {
      setNextSurveyDue('');
    } else if (frequency !== 'exempt') {
      const cfg = LDAR_FREQUENCY_DAYS[frequency] || LDAR_FREQUENCY_DAYS.quarterly;
      setNextSurveyDue(addDaysToIso(nextDate, cfg.dueDays));
    }
  };

  const buildSchedulePatch = (): Partial<Facility> => {
    const schedule = computeFacilityLdarScheduleDates({
      frequency,
      lastSurveyDate: lastSurveyDate || null,
      manualNextSurveyDue: nextSurveyDue || null,
    });
    if (schedule.nextSurveyDue && schedule.nextSurveyDue !== nextSurveyDue) {
      setNextSurveyDue(schedule.nextSurveyDue);
    }
    return {
      ldar_survey_frequency: frequency,
      ldar_primary_method: primaryMethod,
      ldar_facility_type: facilityType,
      ldar_region_basin: regionBasin.trim() || null,
      ldar_last_survey_date: schedule.lastSurveyDate,
      ldar_next_survey_due: schedule.nextSurveyDue,
      ldar_earliest_window_date: schedule.earliestWindowDate,
      ldar_avo_frequency: avoFrequency || null,
      ldar_last_avo_date: lastAvoDate || null,
      ldar_next_avo_due: nextAvoDue || null,
      ldar_planned_shutdown_date: plannedShutdownDate || null,
      ldar_applicable_regulations: regulations,
    };
  };

  const handleFacilityStatusChange = async (newStatus: FacilityStatus) => {
    const currentStatus = normalizeFacilityStatus(facility.status);
    if (newStatus === currentStatus || savingFacilityStatus) return;

    setSavingFacilityStatus(true);
    setSaveError(null);
    const patch = buildFacilityStatusPatch(newStatus);

    const applyLocal = () => {
      Object.assign(facility, patch);
      setRenderBump(n => n + 1);
      onFacilityUpdated(patch);
    };

    try {
      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Facility status · ${facility.name}`,
        });
        applyLocal();
        return;
      }

      const { error } = await supabase.from('facilities').update(patch).eq('id', facility.id);
      if (error) throw error;
      applyLocal();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Facility status · ${facility.name}`,
        });
        applyLocal();
        return;
      }
      setSaveError(err instanceof Error ? err.message : 'Unable to update facility status.');
    } finally {
      setSavingFacilityStatus(false);
    }
  };

  const handleSaveSchedule = async () => {
    setSavingSchedule(true);
    setSaveError(null);
    const patch = buildSchedulePatch();
    try {
      const applyScheduleSaved = () => {
        Object.assign(facility, patch);
        onFacilityUpdated(patch);
        setScheduleSavedToast(true);
        setTimeout(() => setScheduleSavedToast(false), 2500);
      };

      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `LDAR schedule · ${facility.name}`,
        });
        applyScheduleSaved();
        return;
      }

      const { error } = await supabase.from('facilities').update(patch).eq('id', facility.id);
      if (error) throw error;
      applyScheduleSaved();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `LDAR schedule · ${facility.name}`,
        });
        Object.assign(facility, patch);
        onFacilityUpdated(patch);
        setScheduleSavedToast(true);
        setTimeout(() => setScheduleSavedToast(false), 2500);
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to save LDAR schedule.';
      setSaveError(
        /column .*ldar_.* does not exist|PGRST204/i.test(msg)
          ? 'LDAR schedule columns are not initialized yet. Please run the LDAR SQL migration in Supabase.'
          : msg,
      );
    } finally {
      setSavingSchedule(false);
    }
  };

  const handleSaveInventory = async () => {
    setSavingInventory(true);
    setSaveError(null);
    const inv = {
      sub_facilities: subFacilities,
      equipment_units: equipmentUnits,
      component_counts: componentCounts,
    };
    const applyInvSaved = () => {
      facility.ldar_equipment_inventory = inv;
      setHasSavedCounts(true);
      onFacilityUpdated({ ldar_equipment_inventory: inv });
      setInventorySavedToast(true);
      setTimeout(() => setInventorySavedToast(false), 2500);
    };
    try {
      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch: { ldar_equipment_inventory: inv },
          label: `LDAR inventory · ${facility.name}`,
        });
        applyInvSaved();
        return;
      }
      const { error } = await supabase
        .from('facilities')
        .update({ ldar_equipment_inventory: inv })
        .eq('id', facility.id);
      if (error) throw error;
      applyInvSaved();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId,
          facilityId: facility.id,
          facilityName: facility.name,
          patch: { ldar_equipment_inventory: inv },
          label: `LDAR inventory · ${facility.name}`,
        });
        applyInvSaved();
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to save LDAR inventory.';
      setSaveError(
        /column .*ldar_equipment_inventory.* does not exist|PGRST204/i.test(msg)
          ? 'LDAR inventory column is not initialized yet. Please run the LDAR SQL migration in Supabase.'
          : msg,
      );
    } finally {
      setSavingInventory(false);
    }
  };

  const statusBadgeTone =
    compliance.status === 'overdue'
      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
      : compliance.status === 'due_soon_30' || compliance.status === 'pending_initial'
        ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
        : compliance.status === 'due_60'
          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
          : compliance.status === 'exempt'
            ? 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
            : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';

  const publishedWalkingPathUrl = getLdarPlanFileHref(facility);

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 sm:p-6 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm';

  const inputClass = darkMode
    ? 'w-full px-3 py-2 rounded-lg border border-white/[0.11] bg-[#182234] focus:bg-[#1E293B] text-slate-100 placeholder:text-slate-500 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors'
    : 'w-full px-3 py-2 rounded-lg border border-slate-300/90 bg-slate-50/70 focus:bg-white text-slate-900 placeholder:text-slate-400 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors';

  const labelClass = 'block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5';

  const navItems = [
    { id: 'schedule' as const, label: 'Schedule & Rules', icon: Calendar, badge: null, alert: false },
    { id: 'surveys' as const, label: 'Surveys', icon: ShieldCheck, badge: surveys.length, alert: false },
    {
      id: 'leaks' as const,
      label: 'Leaks & Repairs',
      icon: Flame,
      badge: openLeaks.length > 0 ? openLeaks.length : leaks.length > 0 ? leaks.length : null,
      alert: openLeaks.length > 0,
    },
    { id: 'site_plan' as const, label: 'Site Plan & Path', icon: Navigation, badge: null, alert: false },
    {
      id: 'inventory' as const,
      label: 'Equipment & Units',
      icon: Cpu,
      badge: equipmentUnits.length > 0 ? equipmentUnits.length : null,
      alert: false,
    },
  ];

  return (
    <>
      <ModalPortal>
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`LDAR Details for ${facility.name}`}
          className="fixed inset-0 z-[1000000] flex items-center justify-center p-0 sm:p-3 lg:p-5 bg-slate-950/75 backdrop-blur-md"
          onClick={onClose}
        >
          <div
            className={`relative w-full max-w-[1480px] h-[100dvh] sm:h-[calc(100dvh-1.5rem)] lg:h-[calc(100dvh-2.5rem)] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
              darkMode
                ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
                : 'bg-slate-50 border-slate-200/90 text-slate-900'
            }`}
            onClick={e => e.stopPropagation()}
          >
            {/* Slim Top Workspace Bar */}
            <div
              className={`px-4 sm:px-6 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0 ${
                darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={onClose}
                  title="Close facility workspace"
                  className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
                <div className="h-4 w-px bg-slate-200 dark:bg-white/[0.1] hidden sm:block shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                    <span>LDAR Facilities</span>
                    <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                    <span className="truncate">{facility.county || 'Site Workspace'}</span>
                    {facility.camino_facility_id && (
                      <>
                        <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                        <span className="truncate">
                          {facilityIdLabel.short}: {facility.camino_facility_id}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap mt-0.5">
                    <Wind className="w-4 h-4 text-teal-500 shrink-0" />
                    <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                      {facility.name}
                    </h2>
                    {(() => {
                      const currentStatus = normalizeFacilityStatus(facility.status);
                      const pillClasses =
                        currentStatus === 'shut_in'
                          ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25'
                          : currentStatus === 'sold'
                            ? 'bg-slate-200/80 border-slate-300 text-slate-700 dark:bg-white/[0.08] dark:border-white/[0.16] dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-white/[0.12]'
                            : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25';
                      const dotClass =
                        currentStatus === 'shut_in'
                          ? 'bg-amber-500'
                          : currentStatus === 'sold'
                            ? 'bg-slate-500'
                            : 'bg-emerald-500';
                      return (
                        <div className="relative inline-flex items-center">
                          <span
                            className={`pointer-events-none absolute left-2 w-1.5 h-1.5 rounded-full ${dotClass}`}
                            aria-hidden="true"
                          />
                          <select
                            aria-label="Facility status"
                            title="Change facility status"
                            value={currentStatus}
                            disabled={savingFacilityStatus}
                            onChange={e => handleFacilityStatusChange(e.target.value as FacilityStatus)}
                            className={`appearance-none cursor-pointer rounded-md border pl-5 pr-6 py-0.5 text-[11px] font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-teal-500/50 disabled:opacity-60 ${pillClasses}`}
                          >
                            {FACILITY_STATUS_OPTIONS.map(opt => (
                              <option
                                key={opt.value}
                                value={opt.value}
                                className="text-slate-900 bg-white dark:bg-slate-900 dark:text-slate-100"
                              >
                                {opt.label}
                              </option>
                            ))}
                          </select>
                          <ChevronDown
                            className="pointer-events-none absolute right-1.5 w-3 h-3 opacity-75"
                            aria-hidden="true"
                          />
                        </div>
                      );
                    })()}
                    <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${statusBadgeTone}`}>
                      {compliance.label}
                    </span>
                    {openLeaks.length > 0 && (
                      <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-600 text-white">
                        {openLeaks.length} Open Leak{openLeaks.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                {onOpenGeneralFacilityModal && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenGeneralFacilityModal(facility);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                  >
                    <Building2 className="w-3.5 h-3.5" />
                    All Facility Tabs
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setEditingLeak(null);
                    setLeakInitialSection('details');
                    setShowLeakModal(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 text-xs font-semibold transition-colors"
                >
                  <Flame className="w-3.5 h-3.5" />
                  Tag Leak
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingSurvey(null);
                    setShowSurveyModal(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Log Survey
                </button>
              </div>
            </div>

            {/* Master-Detail Workspace Body */}
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
              {/* Mobile Horizontal Nav Strip */}
              <div
                className={`lg:hidden px-4 border-b flex items-center gap-1 overflow-x-auto shrink-0 ${
                  darkMode ? 'bg-[#0F1623] border-white/[0.07]' : 'bg-white border-slate-200/90'
                }`}
              >
                {navItems.map(tab => {
                  const Icon = tab.icon;
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-semibold border-b-2 whitespace-nowrap transition-colors ${
                        active
                          ? 'border-teal-500 text-teal-600 dark:text-teal-400'
                          : 'border-transparent text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{tab.label}</span>
                      {tab.badge !== null && (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            tab.alert
                              ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                              : 'bg-slate-200/80 text-slate-600 dark:bg-white/[0.08] dark:text-slate-300'
                          }`}
                        >
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Desktop Left Vertical Workspace Rail */}
              <aside
                className={`hidden lg:flex lg:w-64 xl:w-72 shrink-0 border-r flex-col justify-between overflow-y-auto p-4 gap-5 ${
                  darkMode ? 'bg-[#0F1623] border-white/[0.08]' : 'bg-white/80 border-slate-200/90'
                }`}
              >
                <div className="space-y-1">
                  <div className="px-2.5 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Facility LDAR Views
                  </div>
                  {navItems.map(tab => {
                    const Icon = tab.icon;
                    const active = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveTab(tab.id)}
                        className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg text-xs font-semibold transition-colors ${
                          active
                            ? darkMode
                              ? 'bg-teal-500/15 text-teal-300 border border-teal-500/30'
                              : 'bg-teal-50 text-teal-700 border border-teal-200'
                            : 'border border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-100/80 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.04]'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 truncate">
                          <Icon className="w-4 h-4 shrink-0" />
                          <span className="truncate">{tab.label}</span>
                        </span>
                        {tab.badge !== null && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                              tab.alert
                                ? 'bg-rose-500/20 text-rose-600 dark:text-rose-300'
                                : active
                                  ? 'bg-teal-500/20 text-teal-700 dark:text-teal-200'
                                  : 'bg-slate-200/80 text-slate-600 dark:bg-white/[0.08] dark:text-slate-300'
                            }`}
                          >
                            {tab.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Pinned Compliance Posture Card */}
                <div
                  className={`rounded-xl border p-3.5 space-y-2.5 text-xs ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 block">
                    Compliance Posture
                  </span>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Cadence</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100 text-right">
                        {LDAR_FREQUENCY_LABELS[frequency]}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Method</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {primaryMethod}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Last Survey</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {compliance.lastSurveyDate ? formatDate(compliance.lastSurveyDate) : 'None'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Hard Due ({primaryMethod})</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {compliance.nextDueDate ? formatDate(compliance.nextDueDate) : 'Unset'}
                      </span>
                    </div>
                    {compliance.avoFrequency && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">
                          AVO ({LDAR_FREQUENCY_DAYS[compliance.avoFrequency].dueDays}d)
                        </span>
                        <span
                          className={`font-semibold ${
                            compliance.avoDaysUntilDue != null && compliance.avoDaysUntilDue < 0
                              ? 'text-rose-600 dark:text-rose-400'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {compliance.nextAvoDueDate ? formatDate(compliance.nextAvoDueDate) : 'After Initial'}
                        </span>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 dark:border-white/[0.06]">
                      <span className="text-slate-500 dark:text-slate-400">Leak SLA</span>
                      <span className="font-semibold text-teal-600 dark:text-teal-400">
                        {strictestRules.faarDays}d / {strictestRules.finalRepairDays}d
                      </span>
                    </div>
                  </div>
                  {publishedWalkingPathUrl && (
                    <a
                      href={publishedWalkingPathUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300 text-[11px] font-semibold hover:bg-teal-500/20 transition-colors mt-1"
                    >
                      <ExternalLink className="w-3 h-3" />
                      Walking Path PDF
                    </a>
                  )}
                </div>
              </aside>

              {/* Main Content Canvas */}
              <div className="flex-1 min-w-0 overflow-y-auto p-4 sm:p-6 lg:p-8 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-6">
                <div className="max-w-5xl mx-auto space-y-5">
                  {saveError && (
                    <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        {saveError}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSaveError(null)}
                        className="text-rose-500 hover:text-rose-400 font-semibold"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  {activeTab === 'schedule' && (
                    <div data-tour="ldar-facility-schedule" className="space-y-5">
                      {(facility.ldar_external_source || facility.ldar_external_status || facility.ldar_startup_date) && (
                        <div
                          className={`rounded-xl border px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2 ${
                            /deactiv/i.test(facility.ldar_external_status || '')
                              ? 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                              : darkMode
                                ? 'bg-[#111827] border-white/[0.08] text-slate-300'
                                : 'bg-slate-100/80 border-slate-200 text-slate-700'
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                            {facility.ldar_external_source && (
                              <span>
                                <strong>Source:</strong> {facility.ldar_external_source}
                                {facility.ldar_external_id ? ` (${facility.ldar_external_id})` : ''}
                              </span>
                            )}
                            {facility.ldar_external_status && (
                              <span>
                                <strong>Imported Status:</strong> {facility.ldar_external_status}
                              </span>
                            )}
                            {facility.ldar_startup_date && (
                              <span>
                                <strong>LDAR Startup:</strong> {formatDate(facility.ldar_startup_date)}
                              </span>
                            )}
                          </div>
                          {/deactiv/i.test(facility.ldar_external_status || '') && frequency !== 'exempt' && (
                            <span className="font-semibold">
                              Marked deactivated in imported history — set frequency to Exempt if inactive.
                            </span>
                          )}
                        </div>
                      )}
                      {/* Compliance Window KPI Strip */}
                      <div className={`grid grid-cols-2 ${compliance.avoFrequency ? 'sm:grid-cols-5' : 'sm:grid-cols-4'} gap-3.5`}>
                        <div
                          className={`p-4 rounded-xl border ${
                            darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90 shadow-sm'
                          }`}
                        >
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                            Last {primaryMethod} Survey
                          </span>
                          <span className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-1 block">
                            {compliance.lastSurveyDate ? formatDate(compliance.lastSurveyDate) : 'None Logged'}
                          </span>
                        </div>
                        <div
                          className={`p-4 rounded-xl border ${
                            darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90 shadow-sm'
                          }`}
                        >
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                            {primaryMethod} Window Open
                          </span>
                          <span className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-1 block">
                            {compliance.windowStartDate ? formatDate(compliance.windowStartDate) : 'Open Now'}
                          </span>
                        </div>
                        <div
                          className={`p-4 rounded-xl border ${
                            darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90 shadow-sm'
                          }`}
                        >
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                            {primaryMethod} Hard Due
                          </span>
                          <span className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-1 block">
                            {compliance.nextDueDate ? formatDate(compliance.nextDueDate) : 'Set Below'}
                          </span>
                        </div>
                        {compliance.avoFrequency && (
                          <div
                            className={`p-4 rounded-xl border ${
                              compliance.avoDaysUntilDue != null && compliance.avoDaysUntilDue < 0
                                ? 'border-rose-300 bg-rose-50/70 dark:border-rose-500/35 dark:bg-rose-500/[0.08]'
                                : darkMode
                                  ? 'bg-[#111827] border-white/[0.08]'
                                  : 'bg-white border-slate-200/90 shadow-sm'
                            }`}
                          >
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                              AVO Walk-Around ({LDAR_FREQUENCY_DAYS[compliance.avoFrequency].dueDays}d)
                            </span>
                            <span className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-1 block">
                              {compliance.nextAvoDueDate
                                ? formatDate(compliance.nextAvoDueDate)
                                : 'Starts After Initial'}
                            </span>
                            {compliance.lastAvoDate && (
                              <span className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 block">
                                Last AVO/Visit: {formatDate(compliance.lastAvoDate)}
                              </span>
                            )}
                          </div>
                        )}
                        <div
                          className={`p-4 rounded-xl border ${
                            darkMode
                              ? 'bg-teal-500/[0.08] border-teal-500/25'
                              : 'bg-teal-50/70 border-teal-200 shadow-sm'
                          }`}
                        >
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-teal-300 block">
                            Strictest Leak SLA
                          </span>
                          <span className="text-sm font-bold text-teal-800 dark:text-teal-200 mt-1 block">
                            {strictestRules.faarDays}d FAAR · {strictestRules.finalRepairDays}d Repair
                          </span>
                        </div>
                      </div>

                      {/* Schedule Configuration Card */}
                      <section className={cardClass}>
                        <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Facility LDAR Monitoring Configuration
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Set routine survey cadence, primary instrument method, basin metadata, and planned shutdown date.
                          </p>
                        </div>

                        <div className="space-y-4">
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                            <div>
                              <label className={labelClass}>Monitoring Frequency</label>
                              <select
                                value={frequency}
                                onChange={e => handleFrequencyChange(e.target.value as LDARSurveyFrequency)}
                                className={inputClass}
                              >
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
                                onChange={e => setPrimaryMethod(e.target.value as LDARSurveyMethod)}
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
                              <label className={labelClass}>Facility Classification</label>
                              <select
                                value={facilityType}
                                onChange={e => setFacilityType(e.target.value)}
                                className={inputClass}
                              >
                                {LDAR_FACILITY_TYPES.map(ft => (
                                  <option key={ft} value={ft}>
                                    {ft}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                            <div>
                              <label className={labelClass}>Region / Basin</label>
                              <input
                                type="text"
                                value={regionBasin}
                                onChange={e => setRegionBasin(e.target.value)}
                                placeholder="e.g. Anadarko / SCOOP"
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>Last Survey Date</label>
                              <input
                                type="date"
                                value={lastSurveyDate}
                                onChange={e => handleLastSurveyDateChange(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>Next Survey Hard Due</label>
                              <input
                                type="date"
                                value={nextSurveyDue}
                                onChange={e => setNextSurveyDue(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>Planned Shutdown (FSD)</label>
                              <input
                                type="date"
                                value={plannedShutdownDate}
                                onChange={e => setPlannedShutdownDate(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                          </div>

                          {primaryMethod !== 'AVO' && frequency !== 'exempt' && (
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-slate-100 dark:border-white/[0.06]">
                              <div>
                                <label className={labelClass}>Secondary AVO Walk-Around Schedule</label>
                                <select
                                  value={avoFrequency}
                                  onChange={e => {
                                    const val = e.target.value as '' | LDARAvoFrequency;
                                    setAvoFrequency(val);
                                    if (val === 'none') {
                                      setNextAvoDue('');
                                    } else {
                                      const anchor = lastAvoDate || lastSurveyDate;
                                      if (anchor) {
                                        const resolved =
                                          val ||
                                          (regulations.includes('NM OCD Rule 27') ? 'monthly' : 'bi_monthly');
                                        const cfg = LDAR_FREQUENCY_DAYS[resolved] || LDAR_FREQUENCY_DAYS.bi_monthly;
                                        setNextAvoDue(addDaysToIso(anchor, cfg.dueDays));
                                      }
                                    }
                                  }}
                                  className={inputClass}
                                >
                                  {LDAR_AVO_FREQUENCY_OPTIONS.map(opt => (
                                    <option key={opt.value || 'auto'} value={opt.value}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className={labelClass}>Last AVO / Walk-Around Date</label>
                                <input
                                  type="date"
                                  value={lastAvoDate}
                                  disabled={avoFrequency === 'none'}
                                  onChange={e => {
                                    const dt = e.target.value;
                                    setLastAvoDate(dt);
                                    if (!dt) {
                                      setNextAvoDue('');
                                    } else if (compliance.avoFrequency) {
                                      const cfg =
                                        LDAR_FREQUENCY_DAYS[compliance.avoFrequency] ||
                                        LDAR_FREQUENCY_DAYS.bi_monthly;
                                      setNextAvoDue(addDaysToIso(dt, cfg.dueDays));
                                    }
                                  }}
                                  className={inputClass}
                                />
                              </div>
                              <div>
                                <label className={labelClass}>Next AVO Walk-Around Due</label>
                                <input
                                  type="date"
                                  value={nextAvoDue}
                                  disabled={avoFrequency === 'none'}
                                  onChange={e => setNextAvoDue(e.target.value)}
                                  className={inputClass}
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      </section>

                      {/* Applicable Programs Card with Progressive Disclosure */}
                      <section className={cardClass}>
                        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
                          <div>
                            <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                              <SlidersHorizontal className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                              Applicable Federal &amp; State LDAR Programs ({regulations.length})
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              Strictest repair SLA ({strictestRules.governingRule}) automatically governs tagged leaks at this site.
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setShowAllRegulations(prev => !prev)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                          >
                            <span>{showAllRegulations ? 'Done editing' : 'Edit programs'}</span>
                            <ChevronDown
                              className={`w-3.5 h-3.5 transition-transform ${showAllRegulations ? 'rotate-180' : ''}`}
                            />
                          </button>
                        </div>

                        {!showAllRegulations ? (
                          <div className="flex flex-wrap gap-1.5">
                            {regulations.map(code => {
                              const reg = LDAR_REGULATIONS_CATALOG.find(r => r.code === code);
                              return (
                                <span
                                  key={code}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-teal-500/12 text-teal-700 dark:text-teal-300 border border-teal-500/25"
                                >
                                  {code}
                                  {reg ? ` (${reg.faarDays}d/${reg.finalRepairDays}d)` : ''}
                                </span>
                              );
                            })}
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
                                  title={reg.label}
                                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                                    selected
                                      ? 'bg-teal-600 text-white border-teal-600'
                                      : darkMode
                                        ? 'bg-[#182234] text-slate-300 border-white/[0.1] hover:border-white/[0.22]'
                                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                  }`}
                                >
                                  {reg.code} ({reg.faarDays}d/{reg.finalRepairDays}d)
                                </button>
                              );
                            })}
                          </div>
                        )}

                        <div className="flex items-center justify-end gap-3 pt-4 mt-4 border-t border-slate-100 dark:border-white/[0.06]">
                          {scheduleSavedToast && (
                            <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                              <CheckCircle2 className="w-4 h-4" />
                              Saved!
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={savingSchedule}
                            onClick={handleSaveSchedule}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                          >
                            {savingSchedule && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            Save Schedule &amp; Rules
                          </button>
                        </div>
                      </section>
                    </div>
                  )}

                  {activeTab === 'surveys' && (
                    <section data-tour="ldar-facility-surveys" className={cardClass}>
                      <div className="flex items-center justify-between gap-3 mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            LDAR Survey &amp; Monitoring History
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Complete audit log of OGI, Appendix K, Method 21, and AVO inspections at this site.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingSurvey(null);
                            setShowSurveyModal(true);
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          New Survey
                        </button>
                      </div>

                      {loadingRecords ? (
                        <div className="py-12 text-center text-sm text-slate-500">Loading surveys...</div>
                      ) : surveys.length === 0 ? (
                        <div className="py-12 text-center rounded-xl border border-dashed border-slate-200 dark:border-white/[0.1]">
                          <Wind className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            No LDAR surveys recorded yet
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                            Click &ldquo;Log Survey&rdquo; to record an OGI, Appendix K, AVO, or Method 21 inspection.
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {surveys.map(surv => (
                            <div
                              key={surv.id}
                              className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                                darkMode
                                  ? 'border-white/[0.08] bg-[#182234]/50 hover:border-teal-500/40'
                                  : 'border-slate-200/90 bg-slate-50/60 hover:border-teal-500/50'
                              }`}
                            >
                              <div className="space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                                    {formatDate(surv.survey_date)}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-md text-xs font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                                    {surv.survey_method} · {surv.survey_reason}
                                  </span>
                                  {surv.status === 'draft' ? (
                                    <span className="px-2 py-0.5 rounded-md text-xs font-semibold bg-amber-500/15 text-amber-800 dark:text-amber-300">
                                      Draft
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded-md text-xs font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                                      Completed
                                    </span>
                                  )}
                                  {surv.leaks_found_count > 0 ? (
                                    <span className="px-2 py-0.5 rounded-md text-xs font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300">
                                      {surv.leaks_found_count} leak{surv.leaks_found_count === 1 ? '' : 's'} found
                                    </span>
                                  ) : (
                                    <span className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                                      Zero leaks (Clean)
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">
                                  Inspector: <strong className="text-slate-700 dark:text-slate-200">{surv.inspector_name}</strong>
                                  {surv.camera_model ? ` · Instrument: ${surv.camera_model}` : ''}
                                  {surv.temp_start_f != null ? ` · Temp: ${surv.temp_start_f}°F` : ''}
                                  {surv.wind_speed_avg_mph != null
                                    ? ` · Wind: ${surv.wind_speed_avg_mph} mph ${surv.wind_direction || ''}`
                                    : ''}
                                  {surv.sky_conditions ? ` (${surv.sky_conditions})` : ''}
                                </p>
                                {surv.notes && (
                                  <p className="text-xs text-slate-600 dark:text-slate-300">{surv.notes}</p>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingSurvey(surv);
                                  setShowSurveyModal(true);
                                }}
                                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] self-start sm:self-center shrink-0 transition-colors"
                              >
                                Open Survey
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {activeTab === 'leaks' && (
                    <section data-tour="ldar-facility-leaks" className={cardClass}>
                      <div className="flex items-center justify-between gap-3 flex-wrap mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <div
                          className={`inline-flex rounded-lg p-1 border ${
                            darkMode ? 'bg-[#182234] border-white/[0.08]' : 'bg-slate-100 border-slate-200/80'
                          }`}
                        >
                          {(
                            [
                              { id: 'open', label: `Open (${openLeaks.length})` },
                              { id: 'dor', label: 'Delay of Repair' },
                              { id: 'all', label: `All History (${leaks.length})` },
                            ] as const
                          ).map(f => (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() => setLeakFilter(f.id)}
                              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                                leakFilter === f.id
                                  ? 'bg-teal-600 text-white shadow-sm'
                                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                              }`}
                            >
                              {f.label}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingLeak(null);
                            setLeakInitialSection('details');
                            setShowLeakModal(true);
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold shadow-sm transition-colors"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Tag New Leak
                        </button>
                      </div>

                      {filteredLeaks.length === 0 ? (
                        <div className="py-12 text-center rounded-xl border border-dashed border-slate-200 dark:border-white/[0.1]">
                          <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {leakFilter === 'open' ? 'Zero open leaks at this facility' : 'No matching leak records'}
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {filteredLeaks.map(leak => {
                            const meta = getLeakStatusMeta(leak.status);
                            const nextDeadline = getNextActionDeadlineForLeak(leak);
                            return (
                              <div
                                key={leak.id}
                                className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                                  darkMode
                                    ? 'border-white/[0.08] bg-[#182234]/50'
                                    : 'border-slate-200/90 bg-slate-50/60'
                                }`}
                              >
                                <div className="space-y-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                                      {leak.leak_tag_id}
                                    </span>
                                    <span className={`px-2 py-0.5 rounded-md text-xs font-semibold ${meta.badgeClass}`}>
                                      {meta.label}
                                    </span>
                                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                                      {leak.component_type}
                                      {leak.component_subtype ? ` (${leak.component_subtype})` : ''}
                                      {leak.component_size ? ` · ${leak.component_size}` : ''}
                                    </span>
                                    {nextDeadline.dueDate && (
                                      <span
                                        className={`inline-flex items-center gap-1 text-xs font-semibold ${
                                          nextDeadline.isOverdue
                                            ? 'text-rose-600 dark:text-rose-400'
                                            : 'text-slate-600 dark:text-slate-300'
                                        }`}
                                      >
                                        {nextDeadline.isOverdue && <AlertTriangle className="w-3.5 h-3.5" />}
                                        {nextDeadline.label}: {formatDate(nextDeadline.dueDate)}
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-xs text-slate-500 dark:text-slate-400">
                                    Detected {formatDate(leak.detected_at)} via {leak.detection_method}
                                    {leak.equipment_unit ? ` · Unit: ${leak.equipment_unit}` : ''}
                                    {leak.location_description ? ` · ${leak.location_description}` : ''}
                                    {leak.estimated_co2e_mt_yr != null
                                      ? ` · Est. ${leak.estimated_co2e_mt_yr} MT CO2e/yr`
                                      : ''}
                                  </p>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  {leak.status !== 'repaired' && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingLeak(leak);
                                          setLeakInitialSection('repair');
                                          setShowLeakModal(true);
                                        }}
                                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.14] bg-white dark:bg-[#182234] hover:bg-slate-50 dark:hover:bg-[#1E293B] text-xs font-semibold transition-colors"
                                      >
                                        Repair
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingLeak(leak);
                                          setLeakInitialSection('confirm');
                                          setShowLeakModal(true);
                                        }}
                                        className="px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                                      >
                                        Confirm
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLeak(leak);
                                      setLeakInitialSection('details');
                                      setShowLeakModal(true);
                                    }}
                                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                                  >
                                    Open Tag
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  )}

                  {activeTab === 'site_plan' && (
                    <div data-tour="ldar-facility-site-plan" className="space-y-5">
                      {publishedWalkingPathUrl && (
                        <div
                          className={`p-4 rounded-xl border flex items-center justify-between gap-3 flex-wrap ${
                            darkMode
                              ? 'border-teal-500/30 bg-teal-500/[0.07]'
                              : 'border-teal-200 bg-teal-50/70'
                          }`}
                        >
                          <div>
                            <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              Field OGI Walking Path Ready
                            </h4>
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                              Open the annotated site plan PDF to follow the designated wellhead-to-combustor observation sequence.
                            </p>
                          </div>
                          <a
                            href={publishedWalkingPathUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            Open Walking Path PDF
                          </a>
                        </div>
                      )}

                      <div
                        className={`grid gap-6 items-start ${
                          isAgencyAdmin ? 'grid-cols-1 xl:grid-cols-2' : 'grid-cols-1'
                        }`}
                      >
                        <LDARSitePlanSection
                          facility={facility}
                          darkMode={darkMode}
                          onChange={() => {
                            setRenderBump(n => n + 1);
                            onFacilityUpdated();
                          }}
                        />
                        <LDARObservationPathSection
                          facility={facility}
                          darkMode={darkMode}
                          onChange={() => {
                            setRenderBump(n => n + 1);
                            onFacilityUpdated();
                          }}
                        />
                      </div>
                    </div>
                  )}

                  {activeTab === 'inventory' && (
                    <div data-tour="ldar-facility-inventory" className="space-y-5">
                      {/* Sub-Facilities */}
                      <section className={cardClass}>
                        <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Sub-Facilities (Split Monitoring Frequencies &amp; Pad Map Pins)
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Partition a site when equipment groups have distinct schedules, due dates, or pad map pin coordinates (e.g. Compression on Monthly OGI while Wellheads are Quarterly OGI).
                          </p>
                        </div>

                        <div className="space-y-3">
                          <div className="flex flex-wrap gap-2">
                            <input
                              type="text"
                              value={newSubName}
                              onChange={e => {
                                setNewSubName(e.target.value);
                                if (newSubError) setNewSubError(null);
                              }}
                              placeholder="Sub-facility name (e.g. Compressor Skid)"
                              className={`${inputClass} flex-1 min-w-[180px] !py-1.5 !text-xs`}
                            />
                            <select
                              value={newSubType}
                              onChange={e => setNewSubType(e.target.value)}
                              aria-label="Equipment / Group Type"
                              title="Equipment / Group Type"
                              className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                            >
                              {SUB_FACILITY_TYPES.map(t => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                            <select
                              value={newSubFreq}
                              onChange={e => setNewSubFreq(e.target.value as LDARSurveyFrequency)}
                              aria-label="Monitoring Frequency"
                              className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                            >
                              {Object.entries(LDAR_FREQUENCY_LABELS).map(([k, lbl]) => (
                                <option key={k} value={k}>
                                  {lbl}
                                </option>
                              ))}
                            </select>
                            <select
                              value={newSubMethod}
                              onChange={e => setNewSubMethod(e.target.value as LDARSurveyMethod)}
                              aria-label="Monitoring Method"
                              className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                            >
                              {LDAR_SURVEY_METHODS.map(m => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => {
                                if (!newSubName.trim()) {
                                  setNewSubError('Enter a sub-facility name.');
                                  return;
                                }
                                const coords = parseOptionalSubCoordinates(newSubLat, newSubLng);
                                if (!coords.ok) {
                                  setNewSubError(coords.error);
                                  return;
                                }
                                setSubFacilities(prev => [
                                  ...prev,
                                  {
                                    id: crypto.randomUUID(),
                                    name: newSubName.trim(),
                                    sub_type: newSubType || 'Compressor',
                                    frequency: newSubFreq,
                                    method: newSubMethod,
                                    next_survey_due: newSubDueDate || null,
                                    latitude: coords.latitude,
                                    longitude: coords.longitude,
                                  },
                                ]);
                                setNewSubName('');
                                setNewSubType('Compressor');
                                setNewSubDueDate('');
                                setNewSubLat('');
                                setNewSubLng('');
                                setNewSubError(null);
                              }}
                              className="min-h-11 sm:min-h-0 px-3.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                            >
                              Add
                            </button>
                          </div>

                          <div
                            className={`flex flex-wrap items-end gap-2 p-2.5 rounded-lg border ${
                              darkMode
                                ? 'bg-[#182234]/40 border-white/[0.06]'
                                : 'bg-slate-50/80 border-slate-200/70'
                            }`}
                          >
                            <div className="min-w-[155px]">
                              <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                Next Due Date (optional)
                              </label>
                              <input
                                type="date"
                                value={newSubDueDate}
                                onChange={e => setNewSubDueDate(e.target.value)}
                                title="Next Due Date (optional)"
                                className={`${inputClass} !py-1.5 !text-xs`}
                              />
                            </div>
                            <div className="w-[130px] flex-1 sm:flex-none">
                              <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                Pin Latitude (optional)
                              </label>
                              <input
                                type="text"
                                inputMode="decimal"
                                value={newSubLat}
                                onChange={e => {
                                  setNewSubLat(e.target.value);
                                  if (newSubError) setNewSubError(null);
                                }}
                                placeholder="e.g. 31.84512"
                                className={`${inputClass} !py-1.5 !text-xs`}
                              />
                            </div>
                            <div className="w-[135px] flex-1 sm:flex-none">
                              <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                Pin Longitude (optional)
                              </label>
                              <input
                                type="text"
                                inputMode="decimal"
                                value={newSubLng}
                                onChange={e => {
                                  setNewSubLng(e.target.value);
                                  if (newSubError) setNewSubError(null);
                                }}
                                placeholder="e.g. -102.36718"
                                className={`${inputClass} !py-1.5 !text-xs`}
                              />
                            </div>
                            {facility.latitude != null && facility.longitude != null && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (facility.latitude == null || facility.longitude == null) return;
                                  setNewSubLat((facility.latitude + 0.00018).toFixed(6));
                                  setNewSubLng((facility.longitude + 0.00018).toFixed(6));
                                  setNewSubError(null);
                                }}
                                className="min-h-11 sm:min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] bg-white dark:bg-[#182234] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-xs font-medium transition-colors"
                              >
                                <MapPin className="w-3.5 h-3.5 text-teal-500 shrink-0" />
                                Offset from Facility
                              </button>
                            )}
                          </div>

                          {newSubError && (
                            <p className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                              {newSubError}
                            </p>
                          )}

                          {subFacilities.length > 0 && (
                            <div className="space-y-2">
                              {subFacilities.map(sf => {
                                const isEditing = editingSubId === sf.id;
                                const hasPin = sf.latitude != null && sf.longitude != null;
                                const editTypeOptions =
                                  editSubType &&
                                  !SUB_FACILITY_TYPES.includes(
                                    editSubType as (typeof SUB_FACILITY_TYPES)[number],
                                  )
                                    ? [editSubType, ...SUB_FACILITY_TYPES]
                                    : SUB_FACILITY_TYPES;

                                return (
                                  <div
                                    key={sf.id}
                                    className={`px-3.5 py-2.5 rounded-lg border text-xs ${
                                      darkMode
                                        ? 'bg-[#182234]/60 border-white/[0.08]'
                                        : 'bg-slate-50 border-slate-200/80'
                                    }`}
                                  >
                                    {isEditing ? (
                                      <div className="space-y-2.5">
                                        <div className="flex flex-wrap gap-2">
                                          <input
                                            type="text"
                                            value={editSubName}
                                            onChange={e => {
                                              setEditSubName(e.target.value);
                                              if (editSubError) setEditSubError(null);
                                            }}
                                            placeholder="Sub-facility name"
                                            className={`${inputClass} flex-1 min-w-[160px] !py-1.5 !text-xs`}
                                          />
                                          <select
                                            value={editSubType}
                                            onChange={e => setEditSubType(e.target.value)}
                                            aria-label="Edit Equipment / Group Type"
                                            className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                                          >
                                            {editTypeOptions.map(t => (
                                              <option key={t} value={t}>
                                                {t}
                                              </option>
                                            ))}
                                          </select>
                                          <select
                                            value={editSubFreq}
                                            onChange={e =>
                                              setEditSubFreq(e.target.value as LDARSurveyFrequency)
                                            }
                                            aria-label="Edit Monitoring Frequency"
                                            className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                                          >
                                            {Object.entries(LDAR_FREQUENCY_LABELS).map(([k, lbl]) => (
                                              <option key={k} value={k}>
                                                {lbl}
                                              </option>
                                            ))}
                                          </select>
                                          <select
                                            value={editSubMethod}
                                            onChange={e =>
                                              setEditSubMethod(e.target.value as LDARSurveyMethod)
                                            }
                                            aria-label="Edit Monitoring Method"
                                            className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                                          >
                                            {LDAR_SURVEY_METHODS.map(m => (
                                              <option key={m} value={m}>
                                                {m}
                                              </option>
                                            ))}
                                          </select>
                                        </div>

                                        <div className="flex flex-wrap items-end gap-2">
                                          <div className="min-w-[155px]">
                                            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                              Next Due Date (optional)
                                            </label>
                                            <input
                                              type="date"
                                              value={editSubDueDate}
                                              onChange={e => setEditSubDueDate(e.target.value)}
                                              title="Next Due Date (optional)"
                                              className={`${inputClass} !py-1.5 !text-xs`}
                                            />
                                          </div>
                                          <div className="w-[130px] flex-1 sm:flex-none">
                                            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                              Pin Latitude
                                            </label>
                                            <input
                                              type="text"
                                              inputMode="decimal"
                                              value={editSubLat}
                                              onChange={e => {
                                                setEditSubLat(e.target.value);
                                                if (editSubError) setEditSubError(null);
                                              }}
                                              placeholder="e.g. 31.84512"
                                              className={`${inputClass} !py-1.5 !text-xs`}
                                            />
                                          </div>
                                          <div className="w-[135px] flex-1 sm:flex-none">
                                            <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                                              Pin Longitude
                                            </label>
                                            <input
                                              type="text"
                                              inputMode="decimal"
                                              value={editSubLng}
                                              onChange={e => {
                                                setEditSubLng(e.target.value);
                                                if (editSubError) setEditSubError(null);
                                              }}
                                              placeholder="e.g. -102.36718"
                                              className={`${inputClass} !py-1.5 !text-xs`}
                                            />
                                          </div>
                                          {facility.latitude != null && facility.longitude != null && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                if (
                                                  facility.latitude == null ||
                                                  facility.longitude == null
                                                ) {
                                                  return;
                                                }
                                                setEditSubLat((facility.latitude + 0.00018).toFixed(6));
                                                setEditSubLng((facility.longitude + 0.00018).toFixed(6));
                                                setEditSubError(null);
                                              }}
                                              className="min-h-11 sm:min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] bg-white dark:bg-[#111827] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-xs font-medium transition-colors"
                                            >
                                              <MapPin className="w-3 h-3 text-teal-500 shrink-0" />
                                              Offset from Facility
                                            </button>
                                          )}
                                          {(editSubLat.trim() !== '' || editSubLng.trim() !== '') && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditSubLat('');
                                                setEditSubLng('');
                                                setEditSubError(null);
                                              }}
                                              className="min-h-11 sm:min-h-0 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-xs font-medium transition-colors"
                                            >
                                              Clear Pin
                                            </button>
                                          )}
                                        </div>

                                        {editSubError && (
                                          <p className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                                            {editSubError}
                                          </p>
                                        )}

                                        <div className="flex items-center justify-end gap-2 pt-1">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingSubId(null);
                                              setEditSubError(null);
                                            }}
                                            className="min-h-11 sm:min-h-0 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-xs font-semibold transition-colors"
                                          >
                                            Cancel
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              if (!editSubName.trim()) {
                                                setEditSubError('Sub-facility name is required.');
                                                return;
                                              }
                                              const coords = parseOptionalSubCoordinates(
                                                editSubLat,
                                                editSubLng,
                                              );
                                              if (!coords.ok) {
                                                setEditSubError(coords.error);
                                                return;
                                              }
                                              setSubFacilities(prev =>
                                                prev.map(item =>
                                                  item.id === sf.id
                                                    ? {
                                                        ...item,
                                                        name: editSubName.trim(),
                                                        sub_type: editSubType || 'Compressor',
                                                        frequency: editSubFreq,
                                                        method: editSubMethod,
                                                        next_survey_due: editSubDueDate || null,
                                                        latitude: coords.latitude,
                                                        longitude: coords.longitude,
                                                      }
                                                    : item,
                                                ),
                                              );
                                              setEditingSubId(null);
                                              setEditSubError(null);
                                            }}
                                            className="min-h-11 sm:min-h-0 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                                          >
                                            Save
                                          </button>
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="flex items-start sm:items-center justify-between gap-2">
                                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                          {sf.sub_type && (
                                            <span className="px-2 py-0.5 rounded bg-slate-200/80 text-slate-700 dark:bg-white/[0.08] dark:text-slate-200 text-[11px] font-semibold">
                                              {sf.sub_type}
                                            </span>
                                          )}
                                          <strong className="text-slate-900 dark:text-slate-100">
                                            {sf.name}
                                          </strong>
                                          <span className="text-slate-600 dark:text-slate-300">
                                            · {LDAR_FREQUENCY_LABELS[sf.frequency]} ({sf.method})
                                          </span>
                                          {sf.next_survey_due && (
                                            <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-300 text-[11px] font-medium">
                                              Due: {formatDate(sf.next_survey_due)}
                                            </span>
                                          )}
                                          {hasPin ? (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium">
                                              <MapPin className="w-3 h-3 shrink-0" />
                                              Mapped Pin: {sf.latitude!.toFixed(5)},{' '}
                                              {sf.longitude!.toFixed(5)}
                                            </span>
                                          ) : (
                                            <span className="px-2 py-0.5 rounded bg-slate-200/80 text-slate-600 dark:bg-white/[0.08] dark:text-slate-300 text-[11px] font-medium">
                                              Auto Pad Offset
                                            </span>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-1 shrink-0">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingSubId(sf.id);
                                              setEditSubName(sf.name);
                                              setEditSubType(sf.sub_type || 'Compressor');
                                              setEditSubFreq(sf.frequency);
                                              setEditSubMethod(sf.method);
                                              setEditSubDueDate(sf.next_survey_due || '');
                                              setEditSubLat(
                                                sf.latitude != null ? String(sf.latitude) : '',
                                              );
                                              setEditSubLng(
                                                sf.longitude != null ? String(sf.longitude) : '',
                                              );
                                              setEditSubError(null);
                                            }}
                                            className="min-h-11 sm:min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 dark:border-white/[0.12] text-slate-700 dark:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-white/[0.06] text-[11px] font-semibold transition-colors"
                                          >
                                            <Pencil className="w-3 h-3" />
                                            Edit
                                          </button>
                                          <button
                                            type="button"
                                            aria-label={`Delete ${sf.name}`}
                                            onClick={() => {
                                              setSubFacilities(prev =>
                                                prev.filter(x => x.id !== sf.id),
                                              );
                                              if (editingSubId === sf.id) {
                                                setEditingSubId(null);
                                                setEditSubError(null);
                                              }
                                            }}
                                            className="min-h-11 sm:min-h-0 p-2 sm:p-1.5 text-rose-500 hover:text-rose-400"
                                          >
                                            <Trash2 className="w-3.5 h-3.5" />
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </section>

                      {/* Process Units */}
                      <section className={cardClass}>
                        <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Equipment &amp; Process Units
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Tag vessels, separators, tanks, and compressors for one-click selection during leak tagging.
                          </p>
                        </div>

                        <div className="space-y-3">
                          <div className="flex flex-wrap gap-2">
                            <input
                              type="text"
                              value={newUnitTag}
                              onChange={e => setNewUnitTag(e.target.value)}
                              placeholder="Unit Tag / Name (e.g. SEP-101, Oil Tank #2)"
                              className={`${inputClass} flex-1 min-w-[180px] !py-1.5 !text-xs`}
                            />
                            <select
                              value={newUnitType}
                              onChange={e => setNewUnitType(e.target.value)}
                              className={`${inputClass} !w-auto !py-1.5 !text-xs`}
                            >
                              {[
                                'Wellhead',
                                'Separator',
                                'Heater Treater',
                                'Oil Storage Tank',
                                'Produced Water Tank',
                                'Flare / Combustor',
                                'Compressor',
                                'VRU',
                                'Dehydrator',
                              ].map(t => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => {
                                if (!newUnitTag.trim()) return;
                                setEquipmentUnits(prev => [
                                  ...prev,
                                  {
                                    id: crypto.randomUUID(),
                                    unit_tag: newUnitTag.trim(),
                                    equipment_type: newUnitType,
                                    operating_status: 'active',
                                  },
                                ]);
                                setNewUnitTag('');
                              }}
                              className="px-3.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                            >
                              Add Unit
                            </button>
                          </div>

                          {equipmentUnits.length > 0 && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              {equipmentUnits.map(u => (
                                <div
                                  key={u.id}
                                  className={`flex items-center justify-between px-3.5 py-2.5 rounded-lg border text-xs ${
                                    darkMode
                                      ? 'bg-[#182234]/60 border-white/[0.08]'
                                      : 'bg-slate-50 border-slate-200/80'
                                  }`}
                                >
                                  <span>
                                    <strong className="text-slate-900 dark:text-slate-100">{u.unit_tag}</strong> ·{' '}
                                    {u.equipment_type}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setEquipmentUnits(prev => prev.filter(x => x.id !== u.id))}
                                    className="text-rose-500 hover:text-rose-400"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </section>

                      {/* Subpart W Fugitive Component Counts */}
                      <section className={cardClass}>
                        <div className="flex items-center justify-between gap-2 flex-wrap mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                          <div>
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              Estimated Fugitive Component Population (EPA Subpart W Baseline)
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              Component population counts used for annual Subpart W GHG emissions reporting.
                            </p>
                          </div>
                          <span
                            className={`px-2.5 py-1 rounded-md text-[11px] font-semibold ${
                              hasSavedCounts
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                            }`}
                          >
                            {hasSavedCounts ? 'Saved Site Inventory' : 'Default Wellpad Estimate'}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                          {(
                            [
                              ['valves', 'Valves'],
                              ['connectors', 'Connectors'],
                              ['flanges', 'Flanges'],
                              ['thief_hatches', 'Thief Hatches'],
                              ['prvs', 'PRVs / Relief'],
                              ['pneumatics', 'Pneumatic Devices'],
                              ['pumps_compressors', 'Pumps / Compressors'],
                              ['open_ended_lines', 'Open-Ended Lines'],
                            ] as const
                          ).map(([key, label]) => (
                            <div key={key}>
                              <label className={labelClass}>{label}</label>
                              <input
                                type="number"
                                min={0}
                                value={componentCounts[key]}
                                onChange={e =>
                                  setComponentCounts(prev => ({
                                    ...prev,
                                    [key]: Math.max(0, Number(e.target.value) || 0),
                                  }))
                                }
                                className={inputClass}
                              />
                            </div>
                          ))}
                        </div>

                        <div className="flex items-center justify-end gap-3 pt-4 mt-4 border-t border-slate-100 dark:border-white/[0.06]">
                          {inventorySavedToast && (
                            <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                              <CheckCircle2 className="w-4 h-4" />
                              Inventory saved!
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={savingInventory}
                            onClick={handleSaveInventory}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                          >
                            {savingInventory && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                            Save Inventory &amp; Component Counts
                          </button>
                        </div>
                      </section>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </ModalPortal>

      {showSurveyModal && (
        <LDARSurveyModal
          isOpen={showSurveyModal}
          onClose={() => {
            setShowSurveyModal(false);
            setEditingSurvey(null);
          }}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={defaultInspectorName}
          facility={facility}
          existingSurvey={editingSurvey}
          onSaved={(savedSurvey, facilityPatch) => {
            if (facilityPatch) {
              Object.assign(facility, facilityPatch);
              if (facilityPatch.ldar_last_survey_date) setLastSurveyDate(facilityPatch.ldar_last_survey_date);
              if (facilityPatch.ldar_next_survey_due) setNextSurveyDue(facilityPatch.ldar_next_survey_due);
              onFacilityUpdated(facilityPatch);
            } else {
              onFacilityUpdated();
            }
            if (savedSurvey.status === 'completed') {
              onLdarSurveyCompleted?.(facility.id, savedSurvey.id);
            }
            void loadRecords();
          }}
          onDeleted={
            editingSurvey &&
            (isAccountAdmin ||
              (editingSurvey.status === 'draft' &&
                (!editingSurvey.created_by || editingSurvey.created_by === authUserId)))
              ? () => {
                  void loadRecords();
                  onFacilityUpdated();
                }
              : undefined
          }
        />
      )}

      {showLeakModal && (
        <LDARLeakModal
          isOpen={showLeakModal}
          onClose={() => {
            setShowLeakModal(false);
            setEditingLeak(null);
          }}
          accountId={accountId}
          userId={userId}
          defaultInspectorName={defaultInspectorName}
          facility={facility}
          existingLeak={editingLeak}
          initialSection={leakInitialSection}
          onSaved={() => {
            void loadRecords();
            onFacilityUpdated();
          }}
          onDeleted={() => {
            void loadRecords();
            onFacilityUpdated();
          }}
        />
      )}
    </>
  );
}
