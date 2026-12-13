import { useState, useEffect, useMemo } from 'react';
import {
  X,
  Wind,
  Flame,
  Clock,
  Calendar as CalendarIcon,
  ShieldCheck,
  Plus,
  CheckCircle2,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Trash2,
  Activity,
  Route,
  CloudOff,
  Upload,
  FileText,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import { withWalkthroughDemoRecords } from '../utils/ldarWalkthroughDemo';
import { fetchAllPages } from '../lib/fetchAllPages';
import LDARLeakModal from './LDARLeakModal';
import LDARSurveyModal from './LDARSurveyModal';
import LDARImportModal from './LDARImportModal';
import {
  getPendingLdarMediaCount,
  onLdarMediaQueueChange,
} from '../lib/ldarOfflineMedia';
import {
  supabase,
  type Facility,
  type LDARSurvey,
  type LDARLeak,
  type LDAREquipmentCertification,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAccount } from '../contexts/AccountContext';
import { useAuth } from '../contexts/AuthContext';
import {
  getFacilityLdarCompliance,
  LDAR_FREQUENCY_LABELS,
  LDAR_REGULATIONS_CATALOG,
  calculateStrictestLeakDeadlines,
  estimateLeakEmissions,
  getLeakStatusMeta,
  getNextActionDeadlineForLeak,
  diffDaysFromToday,
  getTodayInAccountTimeZone,
  type FacilityLdarComplianceStatus,
} from '../utils/ldar';
import { formatDate } from '../utils/dateUtils';
import {
  cacheAccountBranding,
  cacheAccountLdarEquipment,
  cacheAccountLdarLeaks,
  cacheAccountLdarSurveys,
  enqueueLdarLeakSave,
  enqueueLdarSurveyDelete,
  flushAllOfflineQueues,
  getCachedAccountBranding,
  getCachedAccountLdarEquipment,
  getCachedAccountLdarLeaks,
  getCachedAccountLdarSurveys,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeLdarLeaksWithOfflineQueue,
  mergeLdarSurveysWithOfflineQueue,
} from '../lib/offlineSyncEngine';

interface LDAROverviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  facilities: Facility[];
  accountId: string;
  userId: string;
  defaultInspectorName?: string;
  initialTab?: 'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications';
  onOpenFacilityLdar?: (facility: Facility) => void;
  onCreateLdarRoute?: (facilityIds: string[]) => void;
  onFacilitiesChanged?: () => void;
}

export default function LDAROverviewModal({
  isOpen,
  onClose,
  facilities,
  accountId,
  userId,
  defaultInspectorName = '',
  initialTab = 'insights',
  onOpenFacilityLdar,
  onCreateLdarRoute,
  onFacilitiesChanged,
}: LDAROverviewModalProps) {
  const { darkMode } = useDarkMode();
  const { isAgencyAdmin, accountRole } = useAccount();
  const canApproveDor = isAgencyAdmin || accountRole === 'account_admin';
  const isAccountAdmin = canApproveDor;
  const { supabaseUser } = useAuth();
  const authUserId = supabaseUser?.id ?? null;

  const [activeTab, setActiveTab] = useState<'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications'>(
    initialTab,
  );
  const [surveys, setSurveys] = useState<LDARSurvey[]>([]);
  const [leaks, setLeaks] = useState<LDARLeak[]>([]);
  const [equipment, setEquipment] = useState<LDAREquipmentCertification[]>([]);
  const [accountBranding, setAccountBranding] = useState<{ company_name?: string; logo_url?: string }>({});
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingOfflineMedia, setPendingOfflineMedia] = useState(0);
  const [syncingOfflineMedia, setSyncingOfflineMedia] = useState(false);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    let active = true;
    const refreshCount = () => {
      void getPendingLdarMediaCount(accountId).then(cnt => {
        if (active) setPendingOfflineMedia(cnt);
      });
    };
    refreshCount();
    const unsub = onLdarMediaQueueChange(refreshCount);
    return () => {
      active = false;
      unsub();
    };
  }, [isOpen, accountId]);

  // Global Portfolio Filters (Insights)
  const [regionFilter, setRegionFilter] = useState<string>('all');
  const [regFilter, setRegFilter] = useState<string>('all');
  const [scheduleDrillFilter, setScheduleDrillFilter] = useState<FacilityLdarComplianceStatus | 'all'>('all');
  const [facilityDrillSearch, setFacilityDrillSearch] = useState('');
  const [showAllDrilledFacilities, setShowAllDrilledFacilities] = useState(false);

  // Leaks Tab Filters
  const [leakQueueFilter, setLeakQueueFilter] = useState<
    'open' | 'detected' | 'repair_attempted' | 'pending_confirmation' | 'dor' | 'repaired'
  >('open');
  const [leakSearch, setLeakSearch] = useState('');

  // Calendar Month State
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedCalendarIso, setSelectedCalendarIso] = useState<string | null>(() =>
    getTodayInAccountTimeZone(),
  );

  // Equipment & Certifications Form State
  const [showAddEquip, setShowAddEquip] = useState(false);
  const [eqCategory, setEqCategory] = useState<'ogi_camera' | 'method21_analyzer' | 'cal_gas' | 'inspector_cert'>('ogi_camera');
  const [eqName, setEqName] = useState('');
  const [eqModel, setEqModel] = useState('FLIR GF320');
  const [eqSerial, setEqSerial] = useState('');
  const [eqAssignedTo, setEqAssignedTo] = useState('');
  const [eqExpDate, setEqExpDate] = useState('');
  const [savingEquip, setSavingEquip] = useState(false);

  // Sub-modals
  const [showLeakModal, setShowLeakModal] = useState(false);
  const [editingLeak, setEditingLeak] = useState<LDARLeak | null>(null);
  const [leakInitialSection, setLeakInitialSection] = useState<'details' | 'repair' | 'confirm' | 'dor'>('details');
  const [showSurveyModal, setShowSurveyModal] = useState(false);
  const [editingSurvey, setEditingSurvey] = useState<LDARSurvey | null>(null);
  const [confirmDeleteDraftId, setConfirmDeleteDraftId] = useState<string | null>(null);
  const [draftBusyId, setDraftBusyId] = useState<string | null>(null);
  const [reviewedPadIds, setReviewedPadIds] = useState<string[]>([]);
  const [reviewBusyId, setReviewBusyId] = useState<string | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setActionError(null);
      void loadAll();
    }
  }, [isOpen, accountId, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !showLeakModal && !showSurveyModal && !showImportModal) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, showLeakModal, showSurveyModal, showImportModal, onClose]);

  const loadAll = async () => {
    if (!accountId) return;
    setLoading(true);
    try {
      const [cachedSurveys, cachedLeaks, cachedEq, cachedBrand] = await Promise.all([
        getCachedAccountLdarSurveys(accountId),
        getCachedAccountLdarLeaks(accountId),
        getCachedAccountLdarEquipment(accountId),
        getCachedAccountBranding(accountId),
      ]);
      const [localSurveys, localLeaks] = await Promise.all([
        mergeLdarSurveysWithOfflineQueue(accountId, cachedSurveys),
        mergeLdarLeaksWithOfflineQueue(accountId, cachedLeaks),
      ]);
      if (localSurveys.length > 0 || isOfflineNow()) setSurveys(localSurveys);
      if (localLeaks.length > 0 || isOfflineNow()) setLeaks(localLeaks);
      if (cachedEq.length > 0 || isOfflineNow()) setEquipment(cachedEq);
      if (cachedBrand) setAccountBranding(cachedBrand);

      if (isOfflineNow()) return;

      const [survRes, leakRes, eqRes, brandRes] = await Promise.all([
        fetchAllPages<LDARSurvey>(() =>
          supabase
            .from('ldar_surveys')
            .select('*')
            .eq('account_id', accountId)
            .order('survey_date', { ascending: false })
            .order('id'),
        ),
        fetchAllPages<LDARLeak>(() =>
          supabase
            .from('ldar_leaks')
            .select('*')
            .eq('account_id', accountId)
            .order('detected_at', { ascending: false })
            .order('id'),
        ),
        supabase
          .from('ldar_equipment_certifications')
          .select('*')
          .eq('account_id', accountId)
          .order('created_at', { ascending: false }),
        supabase
          .from('accounts')
          .select('company_name, logo_url')
          .eq('id', accountId)
          .maybeSingle(),
      ]);
      if (survRes.data) {
        const mergedSurveys = await mergeLdarSurveysWithOfflineQueue(accountId, survRes.data as LDARSurvey[]);
        setSurveys(withWalkthroughDemoRecords(accountId, 'surveys', mergedSurveys));
        void cacheAccountLdarSurveys(accountId, mergedSurveys);
      }
      if (leakRes.data) {
        const mergedLeaks = await mergeLdarLeaksWithOfflineQueue(accountId, leakRes.data as LDARLeak[]);
        setLeaks(withWalkthroughDemoRecords(accountId, 'leaks', mergedLeaks));
        void cacheAccountLdarLeaks(accountId, mergedLeaks);
      }
      if (eqRes.data) {
        setEquipment(withWalkthroughDemoRecords(accountId, 'certifications', eqRes.data as LDAREquipmentCertification[]));
        void cacheAccountLdarEquipment(accountId, eqRes.data as LDAREquipmentCertification[]);
      }
      if (brandRes.data) {
        setAccountBranding(brandRes.data);
        void cacheAccountBranding(accountId, brandRes.data);
      }
    } catch {
      // Keep local cached records already displayed above.
    } finally {
      setLoading(false);
    }
  };

  // Draft surveys: saved but not submitted. A user sees their own; account
  // admins see everyone's and can finish or delete them. (The database
  // enforces the same rule once the draft-visibility migration is applied.)
  const draftSurveys = useMemo(
    () =>
      surveys
        .filter(s => s.status === 'draft')
        .filter(s => isAccountAdmin || !s.created_by || s.created_by === authUserId),
    [surveys, isAccountAdmin, authUserId],
  );

  const handleDeleteDraft = async (draft: LDARSurvey) => {
    setDraftBusyId(draft.id);
    setActionError(null);
    const facName = facilities.find(f => f.id === draft.facility_id)?.name;
    const finishLocalDelete = async () => {
      await enqueueLdarSurveyDelete({
        accountId,
        surveyId: draft.id,
        facilityName: facName,
      });
      setSurveys(prev => prev.filter(s => s.id !== draft.id));
      setConfirmDeleteDraftId(null);
    };
    try {
      if (isOfflineNow()) {
        await finishLocalDelete();
        return;
      }
      const { error: delErr } = await supabase
        .from('ldar_surveys')
        .delete()
        .eq('id', draft.id)
        .eq('status', 'draft');
      if (delErr) throw delErr;
      await finishLocalDelete();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await finishLocalDelete();
        return;
      }
      setActionError(
        `Could not delete the draft${err && typeof err === 'object' && 'message' in err ? `: ${(err as { message: string }).message}` : '.'}`,
      );
    } finally {
      setDraftBusyId(null);
    }
  };

  // Pads that are active here but that the imported source system
  // lists as deactivated: someone should decide which is right.
  const statusReviewPads = useMemo(
    () =>
      facilities.filter(
        f =>
          f.status !== 'sold' &&
          f.status !== 'shut_in' &&
          /deactiv/i.test(f.ldar_external_status || '') &&
          !(f.ldar_source_metadata as { status_reviewed_at?: string } | null | undefined)?.status_reviewed_at &&
          !reviewedPadIds.includes(f.id),
      ),
    [facilities, reviewedPadIds],
  );

  const handleMarkStatusReviewed = async (f: Facility) => {
    setReviewBusyId(f.id);
    setActionError(null);
    try {
      const { error: updErr } = await supabase
        .from('facilities')
        .update({
          ldar_source_metadata: {
            ...((f.ldar_source_metadata as Record<string, unknown> | null) || {}),
            status_reviewed_at: new Date().toISOString(),
          },
        })
        .eq('id', f.id);
      if (updErr) throw updErr;
      setReviewedPadIds(prev => [...prev, f.id]);
      onFacilitiesChanged?.();
    } catch (err) {
      setActionError(
        `Could not save the review${err && typeof err === 'object' && 'message' in err ? `: ${(err as { message: string }).message}` : '.'}`,
      );
    } finally {
      setReviewBusyId(null);
    }
  };

  const activeFacilities = useMemo(
    () => facilities.filter(f => f.status !== 'sold' && f.status !== 'shut_in'),
    [facilities],
  );

  const facilityMap = useMemo(
    () => new Map(facilities.map(f => [f.id, f])),
    [facilities],
  );

  const availableRegions = useMemo(() => {
    const set = new Set<string>();
    activeFacilities.forEach(f => {
      if (f.ldar_region_basin) set.add(f.ldar_region_basin);
      else if (f.county) set.add(f.county);
    });
    return Array.from(set).sort();
  }, [activeFacilities]);

  // Filtered Facilities + Computed Compliance
  const facilitySummaries = useMemo(() => {
    return activeFacilities
      .map(facility => ({
        facility,
        compliance: getFacilityLdarCompliance(facility),
      }))
      .filter(({ facility, compliance }) => {
        if (regionFilter !== 'all') {
          const regionVal = facility.ldar_region_basin || facility.county || '';
          if (regionVal !== regionFilter) return false;
        }
        if (regFilter !== 'all') {
          if (!compliance.applicableRegulations.includes(regFilter)) return false;
        }
        return true;
      });
  }, [activeFacilities, regionFilter, regFilter]);

  const scopedFacilityIds = useMemo(
    () => new Set(facilitySummaries.map(s => s.facility.id)),
    [facilitySummaries],
  );

  const scopedLeaks = useMemo(
    () => leaks.filter(l => scopedFacilityIds.has(l.facility_id)),
    [leaks, scopedFacilityIds],
  );

  const scopedSurveys = useMemo(
    () => surveys.filter(s => scopedFacilityIds.has(s.facility_id) && s.status === 'completed'),
    [surveys, scopedFacilityIds],
  );

  // Insights KPIs & Chart Data
  const kpis = useMemo(() => {
    const counts: Record<FacilityLdarComplianceStatus, number> = {
      overdue: 0,
      due_soon_30: 0,
      due_60: 0,
      current: 0,
      pending_initial: 0,
      exempt: 0,
    };
    facilitySummaries.forEach(({ compliance }) => {
      counts[compliance.status]++;
    });

    const openLeaks = scopedLeaks.filter(l => l.status !== 'repaired');
    const dorLeaks = scopedLeaks.filter(
      l => l.status === 'dor_pending' || l.status === 'dor_approved',
    );
    const pendingDorApprovals = scopedLeaks.filter(l => l.status === 'dor_pending');

    let totalScfh = 0;
    let totalMtCo2e = 0;
    const byComponent: Record<string, number> = {};

    openLeaks.forEach(leak => {
      const em = estimateLeakEmissions({
        componentType: leak.component_type,
        flowRateValue: leak.flow_rate_value,
        flowRateUnit: leak.flow_rate_unit,
      });
      totalScfh += em.scfh;
      totalMtCo2e += em.mtCo2ePerYear;
      byComponent[leak.component_type] = (byComponent[leak.component_type] || 0) + 1;
    });

    // On-Time Repair Compliance %
    const closedLeaks = scopedLeaks.filter(l => l.status === 'repaired');
    const onTimeClosed = closedLeaks.filter(l => {
      if (!l.repaired_date || !l.final_repair_due_date) return true;
      const effectiveDeadline = l.dor_extended_due_date || l.final_repair_due_date;
      return l.repaired_date <= effectiveDeadline;
    });
    const repairCompliancePct =
      closedLeaks.length > 0
        ? Math.round((onTimeClosed.length / closedLeaks.length) * 1000) / 10
        : 100;

    // 4-Stage Leak Funnel
    const leakStages = {
      detected: scopedLeaks.filter(l => l.status === 'detected').length,
      repair_attempted: scopedLeaks.filter(l => l.status === 'repair_attempted').length,
      pending_confirmation: scopedLeaks.filter(l => l.status === 'pending_confirmation').length,
      dor: dorLeaks.length,
      repaired: closedLeaks.length,
    };

    const componentBreakdown = Object.entries(byComponent)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    return {
      totalSites: facilitySummaries.length,
      counts,
      openLeaksCount: openLeaks.length,
      dorCount: dorLeaks.length,
      pendingDorCount: pendingDorApprovals.length,
      totalScfh: Number(totalScfh.toFixed(1)),
      totalMtCo2e: Number(totalMtCo2e.toFixed(1)),
      repairCompliancePct,
      leakStages,
      componentBreakdown,
    };
  }, [facilitySummaries, scopedLeaks]);

  // Filtered Drill-down Facility List
  const drilledFacilities = useMemo(() => {
    const q = facilityDrillSearch.trim().toLowerCase();
    const list = facilitySummaries.filter(s => {
      if (scheduleDrillFilter !== 'all' && s.compliance.status !== scheduleDrillFilter) return false;
      if (q) {
        const hay = `${s.facility.name} ${s.facility.county || ''} ${s.facility.camino_facility_id || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (a.compliance.severityRank !== b.compliance.severityRank) {
        return a.compliance.severityRank - b.compliance.severityRank;
      }
      return a.facility.name.localeCompare(b.facility.name);
    });
  }, [facilitySummaries, scheduleDrillFilter, facilityDrillSearch]);

  // Master Leaks Queue
  const filteredMasterLeaks = useMemo(() => {
    return scopedLeaks.filter(leak => {
      if (leakQueueFilter === 'open' && leak.status === 'repaired') return false;
      if (
        leakQueueFilter === 'dor' &&
        leak.status !== 'dor_pending' &&
        leak.status !== 'dor_approved'
      ) {
        return false;
      }
      if (
        leakQueueFilter !== 'open' &&
        leakQueueFilter !== 'dor' &&
        leak.status !== leakQueueFilter
      ) {
        return false;
      }
      if (leakSearch.trim()) {
        const q = leakSearch.toLowerCase();
        const facName = facilityMap.get(leak.facility_id)?.name?.toLowerCase() || '';
        return (
          leak.leak_tag_id.toLowerCase().includes(q) ||
          leak.component_type.toLowerCase().includes(q) ||
          (leak.equipment_unit || '').toLowerCase().includes(q) ||
          facName.includes(q)
        );
      }
      return true;
    });
  }, [scopedLeaks, leakQueueFilter, leakSearch, facilityMap]);

  // Calendar Events Map (YYYY-MM-DD -> events)
  const calendarEventsByIso = useMemo(() => {
    const map = new Map<
      string,
      Array<{
        kind: 'survey_due' | 'survey_done' | 'leak_due';
        title: string;
        subtitle: string;
        tone: string;
        facilityId?: string;
        leak?: LDARLeak;
      }>
    >();
    const push = (
      iso: string | null | undefined,
      ev: {
        kind: 'survey_due' | 'survey_done' | 'leak_due';
        title: string;
        subtitle: string;
        tone: string;
        facilityId?: string;
        leak?: LDARLeak;
      },
    ) => {
      if (!iso) return;
      const key = iso.slice(0, 10);
      map.set(key, [...(map.get(key) || []), ev]);
    };

    facilitySummaries.forEach(({ facility, compliance }) => {
      if (compliance.nextDueDate) {
        push(compliance.nextDueDate, {
          kind: 'survey_due',
          title: `${facility.name}`,
          subtitle: `${compliance.method} Survey Hard Due`,
          tone: compliance.status === 'overdue' ? 'bg-red-500' : 'bg-teal-600',
          facilityId: facility.id,
        });
      }
    });

    scopedSurveys
      .filter(surv => surv.status === 'completed')
      .forEach(surv => {
        const fac = facilityMap.get(surv.facility_id);
        push(surv.survey_date, {
          kind: 'survey_done',
          title: fac?.name || 'Facility',
          subtitle: `${surv.survey_method} Survey Completed (${surv.leaks_found_count} leaks)`,
          tone: 'bg-emerald-600',
          facilityId: surv.facility_id,
        });
      });

    scopedLeaks
      .filter(l => l.status !== 'repaired')
      .forEach(leak => {
        const fac = facilityMap.get(leak.facility_id);
        const dl = getNextActionDeadlineForLeak(leak);
        if (dl.dueDate) {
          push(dl.dueDate, {
            kind: 'leak_due',
            title: `${leak.leak_tag_id} · ${fac?.name || ''}`,
            subtitle: `${dl.label} (${leak.component_type})`,
            tone: 'bg-amber-500',
            facilityId: leak.facility_id,
            leak,
          });
        }
      });

    return map;
  }, [facilitySummaries, scopedSurveys, scopedLeaks, facilityMap]);

  if (!isOpen) return null;

  const todayIso = getTodayInAccountTimeZone();

  const handleQuickDorDecision = async (leak: LDARLeak, decision: 'approved' | 'denied') => {
    setActionError(null);
    const fac = facilityMap.get(leak.facility_id);
    const deadlines = calculateStrictestLeakDeadlines({
      detectedAt: leak.detected_at,
      applicableRegulations: leak.applicable_regulations,
      firstAttemptDate: leak.first_attempt_date,
      repairedDate: leak.repaired_date,
      dorApproved: decision === 'approved',
      plannedShutdownDate:
        leak.dor_planned_shutdown_date || fac?.ldar_planned_shutdown_date || null,
    });
    const patch =
      decision === 'approved'
        ? {
            dor_status: 'approved' as const,
            status: 'dor_approved' as const,
            dor_extended_due_date: deadlines.dorExtendedDueDate,
            dor_reviewed_by: defaultInspectorName || 'Admin',
            dor_reviewed_at: new Date().toISOString(),
          }
        : {
            dor_status: 'denied' as const,
            status: (leak.first_attempt_date ? 'repair_attempted' : 'detected') as LDARLeak['status'],
            dor_extended_due_date: null,
            dor_reviewed_by: defaultInspectorName || 'Admin',
            dor_reviewed_at: new Date().toISOString(),
          };
    const queueDorOffline = async () => {
      const updatedLeak: LDARLeak = { ...leak, ...patch, updated_at: new Date().toISOString() };
      await enqueueLdarLeakSave({
        accountId,
        facilityId: leak.facility_id,
        facilityName: fac?.name,
        leakId: leak.id,
        surveyId: leak.survey_id,
        payload: { ...updatedLeak },
        snapshotLeak: updatedLeak,
      });
      setLeaks(prev => prev.map(l => (l.id === leak.id ? updatedLeak : l)));
      onFacilitiesChanged?.();
    };

    if (isOfflineNow()) {
      await queueDorOffline();
      return;
    }

    try {
      const { error } = await supabase.from('ldar_leaks').update(patch).eq('id', leak.id);
      if (error) throw error;
      void loadAll();
      onFacilitiesChanged?.();
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        await queueDorOffline();
        return;
      }
      setActionError(err?.message || 'Unable to update DOR status.');
    }
  };

  const handleAddEquipment = async () => {
    if (!eqName.trim()) return;
    setSavingEquip(true);
    setActionError(null);
    try {
      const { data: authRes } = await supabase.auth.getUser();
      const authUid = authRes?.user?.id ?? null;
      const { error } = await supabase.from('ldar_equipment_certifications').insert({
        account_id: accountId,
        item_category: eqCategory,
        name: eqName.trim(),
        model: eqModel.trim() || null,
        serial_number: eqSerial.trim() || null,
        assigned_to: eqAssignedTo.trim() || null,
        expiration_date: eqExpDate || null,
        daily_qa_verified_date: todayIso,
        status: 'active',
        ...(authUid ? { created_by: authUid } : {}),
      });
      if (error) {
        setActionError(
          /relation .*ldar_equipment_certifications.* does not exist/i.test(error.message)
            ? 'LDAR equipment table is not initialized yet. Please run the LDAR SQL migration in Supabase.'
            : error.message,
        );
        return;
      }
      setEqName('');
      setEqSerial('');
      setShowAddEquip(false);
      void loadAll();
    } finally {
      setSavingEquip(false);
    }
  };

  const handleVerifyDailyQa = async (itemId: string) => {
    setActionError(null);
    const { error } = await supabase
      .from('ldar_equipment_certifications')
      .update({ daily_qa_verified_date: todayIso })
      .eq('id', itemId);
    if (error) {
      setActionError(error.message);
      return;
    }
    void loadAll();
  };

  const handleDeleteEquipment = async (itemId: string) => {
    if (!window.confirm('Remove this camera / certification record?')) return;
    setActionError(null);
    const { error } = await supabase.from('ldar_equipment_certifications').delete().eq('id', itemId);
    if (error) {
      setActionError(error.message);
      return;
    }
    void loadAll();
  };

  // Calendar grid builder
  const year = calendarMonth.getFullYear();
  const monthIdx = calendarMonth.getMonth();
  const firstWeekday = new Date(year, monthIdx, 1).getDay();
  const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
  const calendarCells: Array<string | null> = [];
  for (let i = 0; i < firstWeekday; i++) calendarCells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    calendarCells.push(`${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  }

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 shadow-sm';

  const inputClass = darkMode
    ? 'px-3 py-2 rounded-lg border border-white/[0.11] bg-[#182234] focus:bg-[#1E293B] text-slate-100 placeholder:text-slate-500 text-xs focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors'
    : 'px-3 py-2 rounded-lg border border-slate-300/90 bg-slate-50/70 focus:bg-white text-slate-900 placeholder:text-slate-400 text-xs focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors';

  const navItems = [
    { id: 'insights' as const, label: 'Insights Dashboard', icon: Activity, badge: null, alertCount: 0 },
    {
      id: 'leaks' as const,
      label: 'Leaks Queue',
      icon: Flame,
      badge: kpis.openLeaksCount,
      alertCount: 0,
    },
    {
      id: 'dor' as const,
      label: 'Delay of Repair',
      icon: Clock,
      badge: kpis.dorCount,
      alertCount: kpis.pendingDorCount,
    },
    { id: 'calendar' as const, label: 'Schedule Calendar', icon: CalendarIcon, badge: null, alertCount: 0 },
    {
      id: 'certifications' as const,
      label: 'Cameras & Certs',
      icon: ShieldCheck,
      badge: equipment.length,
      alertCount: 0,
    },
  ];

  return (
    <>
      <ModalPortal>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="LDAR Insights and Operations Hub"
          className="fixed inset-0 z-[10000] flex items-center justify-center p-0 sm:p-3 lg:p-4 bg-slate-950/75 backdrop-blur-md"
          onClick={onClose}
        >
          <div
            data-tour="ldar-hub"
            className={`relative w-full max-w-[1560px] h-[100dvh] sm:h-[calc(100dvh-1.5rem)] lg:h-[calc(100dvh-2rem)] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
              darkMode
                ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
                : 'bg-slate-50 border-slate-200/90 text-slate-900'
            }`}
            onClick={e => e.stopPropagation()}
          >
            {/* Slim Top Workspace Header */}
            <div
              className={`px-4 sm:px-6 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0 ${
                darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={onClose}
                  title="Close hub"
                  className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
                <div className="h-4 w-px bg-slate-200 dark:bg-white/[0.1] hidden sm:block shrink-0" />
                {accountBranding.logo_url ? (
                  <img
                    src={accountBranding.logo_url}
                    alt="Account Logo"
                    className="h-7 max-w-[110px] object-contain shrink-0"
                  />
                ) : (
                  <div className="w-8 h-8 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
                    <Wind className="w-4 h-4" />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                      LDAR Operations &amp; Compliance Hub
                    </h2>
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                      {kpis.totalSites} Sites
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate hidden sm:block">
                    Portfolio OGI / AVO schedule windows, 4-stage leak tracking, DOR governance &amp; Appendix K QA
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                {pendingOfflineMedia > 0 && (
                  <button
                    type="button"
                    disabled={syncingOfflineMedia}
                    onClick={async () => {
                      setSyncingOfflineMedia(true);
                      try {
                        const res = await flushAllOfflineQueues({ force: true });
                        if (res.syncedMutations + res.syncedMedia > 0) void loadAll();
                      } finally {
                        setSyncingOfflineMedia(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 text-xs font-semibold transition-colors disabled:opacity-60"
                  >
                    {syncingOfflineMedia ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CloudOff className="w-3.5 h-3.5" />
                    )}
                    {pendingOfflineMedia} queued media
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowImportModal(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.14] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.06] text-xs font-semibold transition-colors"
                >
                  <Upload className="w-3.5 h-3.5 text-teal-500" />
                  Import LDAR
                </button>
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
                  onClick={() => setShowSurveyModal(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Log Survey
                </button>
              </div>
            </div>

            {/* Master-Detail Body */}
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
              {/* Mobile Nav & Filters */}
              <div
                className={`lg:hidden border-b shrink-0 ${
                  darkMode ? 'bg-[#0F1623] border-white/[0.07]' : 'bg-white border-slate-200/90'
                }`}
              >
                <div className="px-4 flex items-center gap-1 overflow-x-auto">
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
                        {tab.badge !== null && tab.badge > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-200/80 text-slate-700 dark:bg-white/[0.08] dark:text-slate-300">
                            {tab.badge}
                          </span>
                        )}
                        {tab.alertCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500 text-white">
                            {tab.alertCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Desktop Left Vertical Navigation Rail */}
              <aside
                className={`hidden lg:flex lg:w-64 xl:w-72 shrink-0 border-r flex-col justify-between overflow-y-auto p-4 gap-5 ${
                  darkMode ? 'bg-[#0F1623] border-white/[0.08]' : 'bg-white/80 border-slate-200/90'
                }`}
              >
                <div className="space-y-1">
                  <div className="px-2.5 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                    Operations Views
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
                        <span className="flex items-center gap-1 shrink-0">
                          {tab.alertCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] font-bold">
                              {tab.alertCount} pending
                            </span>
                          )}
                          {tab.badge !== null && tab.alertCount === 0 && (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                active
                                  ? 'bg-teal-500/20 text-teal-700 dark:text-teal-200'
                                  : 'bg-slate-200/80 text-slate-600 dark:bg-white/[0.08] dark:text-slate-300'
                              }`}
                            >
                              {tab.badge}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Portfolio Scope Filters */}
                <div
                  className={`rounded-xl border p-3.5 space-y-3 ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                      Portfolio Scope
                    </span>
                    {(regionFilter !== 'all' || regFilter !== 'all') && (
                      <button
                        type="button"
                        onClick={() => {
                          setRegionFilter('all');
                          setRegFilter('all');
                        }}
                        className="text-[11px] font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Region / County
                    </label>
                    <select
                      value={regionFilter}
                      onChange={e => setRegionFilter(e.target.value)}
                      className={`${inputClass} w-full`}
                    >
                      <option value="all">All Regions ({activeFacilities.length})</option>
                      {availableRegions.map(r => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Regulation Program
                    </label>
                    <select
                      value={regFilter}
                      onChange={e => setRegFilter(e.target.value)}
                      className={`${inputClass} w-full`}
                    >
                      <option value="all">All Programs</option>
                      {LDAR_REGULATIONS_CATALOG.map(r => (
                        <option key={r.code} value={r.code}>
                          {r.code}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </aside>

              {/* Main Content Canvas */}
              <div className="flex-1 min-w-0 overflow-y-auto p-4 sm:p-6 lg:p-7 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-6">
                {actionError && (
                  <div className="mb-5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      {actionError}
                    </span>
                    <button
                      type="button"
                      onClick={() => setActionError(null)}
                      className="text-rose-500 hover:text-rose-400 font-semibold"
                    >
                      Dismiss
                    </button>
                  </div>
                )}

                {loading ? (
                  <div className="py-24 flex flex-col items-center justify-center text-slate-500">
                    <Loader2 className="w-8 h-8 animate-spin text-teal-600 mb-2.5" />
                    <span className="text-sm font-medium">Loading LDAR portfolio telemetry...</span>
                  </div>
                ) : activeTab === 'insights' ? (
                  <div className="space-y-6 max-w-6xl mx-auto">
                    {/* Mobile Scope Filters */}
                    <div className="flex lg:hidden flex-wrap items-center gap-2">
                      <select
                        value={regionFilter}
                        onChange={e => setRegionFilter(e.target.value)}
                        className={`${inputClass} flex-1 min-w-[140px]`}
                      >
                        <option value="all">All Regions ({activeFacilities.length})</option>
                        {availableRegions.map(r => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      <select
                        value={regFilter}
                        onChange={e => setRegFilter(e.target.value)}
                        className={`${inputClass} flex-1 min-w-[140px]`}
                      >
                        <option value="all">All Programs</option>
                        {LDAR_REGULATIONS_CATALOG.map(r => (
                          <option key={r.code} value={r.code}>
                            {r.code}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Waiting on someone: status conflicts and unfinished drafts */}
                    {statusReviewPads.length > 0 && (
                      <div
                        className={`rounded-xl border p-4 space-y-3 ${
                          darkMode ? 'border-amber-500/30 bg-amber-500/[0.06]' : 'border-amber-300 bg-amber-50'
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-500" />
                          <div>
                            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {statusReviewPads.length} active pad{statusReviewPads.length === 1 ? '' : 's'} to review
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                              Imported source records list {statusReviewPads.length === 1 ? 'this pad' : 'these pads'} as
                              deactivated, but {statusReviewPads.length === 1 ? 'it is' : 'they are'} active here and
                              still on a survey schedule. Keep a pad active if you still survey it; otherwise open it
                              and mark it sold.
                            </p>
                          </div>
                        </div>
                        <ul className={`divide-y ${darkMode ? 'divide-white/[0.07]' : 'divide-amber-200/70'}`}>
                          {statusReviewPads.map(f => (
                            <li key={f.id} className="py-2 flex items-center justify-between gap-3 flex-wrap">
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                                  {f.name}
                                </div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                  {f.ldar_last_survey_date
                                    ? `Last survey ${formatDate(f.ldar_last_survey_date)}`
                                    : 'No survey on record'}
                                  {f.ldar_next_survey_due ? ` · next due ${formatDate(f.ldar_next_survey_due)}` : ''}
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                {onOpenFacilityLdar && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenFacilityLdar(f)}
                                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                                  >
                                    Open pad
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={reviewBusyId === f.id}
                                  onClick={() => void handleMarkStatusReviewed(f)}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                                >
                                  {reviewBusyId === f.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                  Keep active
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {draftSurveys.length > 0 && (
                      <div className={`${cardClass} space-y-3`}>
                        <div className="flex items-start gap-2.5">
                          <FileText className="w-4 h-4 mt-0.5 shrink-0 text-teal-500" />
                          <div>
                            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {draftSurveys.length} draft survey{draftSurveys.length === 1 ? '' : 's'}
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                              Saved but not submitted, so {draftSurveys.length === 1 ? 'it does' : 'they do'} not count
                              toward a pad's schedule yet.
                              {isAccountAdmin && ' As an admin you see every user\'s drafts and can finish or delete them.'}
                            </p>
                          </div>
                        </div>
                        <ul className={`divide-y ${darkMode ? 'divide-white/[0.07]' : 'divide-slate-200'}`}>
                          {draftSurveys.map(d => {
                            const fac = facilities.find(f => f.id === d.facility_id);
                            const mine = !!authUserId && d.created_by === authUserId;
                            return (
                              <li key={d.id} className="py-2 flex items-center justify-between gap-3 flex-wrap">
                                <div className="min-w-0">
                                  <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                                    {fac?.name || 'Unknown pad'}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400">
                                    {formatDate(d.survey_date)} · {d.survey_method} · {d.inspector_name}
                                    {mine ? ' · yours' : ''}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  {confirmDeleteDraftId === d.id ? (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteDraftId(null)}
                                        className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        disabled={draftBusyId === d.id}
                                        onClick={() => void handleDeleteDraft(d)}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                                      >
                                        {draftBusyId === d.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                                        Delete draft
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        aria-label={`Delete draft for ${fac?.name || 'this pad'}`}
                                        onClick={() => setConfirmDeleteDraftId(d.id)}
                                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-500/10 transition-colors"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingSurvey(d);
                                          setShowSurveyModal(true);
                                        }}
                                        className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                                      >
                                        {mine ? 'Resume' : 'Open'}
                                      </button>
                                    </>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {/* Top 5 KPI Summary Cards */}
                    <div data-tour="ldar-hub-kpis" className="grid grid-cols-2 xl:grid-cols-5 gap-3.5">
                      <div className={cardClass}>
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Active LDAR Sites
                        </span>
                        <div className="text-2xl font-bold text-slate-900 dark:text-slate-100 mt-1.5">
                          {kpis.totalSites}
                        </div>
                        <span className="text-xs text-teal-600 dark:text-teal-400 font-medium mt-1 block">
                          {scopedSurveys.length} surveys logged
                        </span>
                      </div>

                      <div className={cardClass}>
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Overdue / Due &lt; 30d
                        </span>
                        <div className="text-2xl font-bold text-rose-600 dark:text-rose-400 mt-1.5">
                          {kpis.counts.overdue}{' '}
                          <span className="text-slate-400 dark:text-slate-500 font-normal">/</span>{' '}
                          <span className="text-amber-600 dark:text-amber-400">{kpis.counts.due_soon_30}</span>
                        </div>
                        <span className="text-xs text-slate-500 dark:text-slate-400 mt-1 block">
                          {kpis.counts.pending_initial} awaiting initial
                        </span>
                      </div>

                      <div className={cardClass}>
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Open Fugitive Leaks
                        </span>
                        <div className="text-2xl font-bold text-amber-600 dark:text-amber-400 mt-1.5">
                          {kpis.openLeaksCount}
                        </div>
                        <span className="text-xs text-purple-600 dark:text-purple-400 font-medium mt-1 block">
                          {kpis.dorCount} on Delay of Repair
                        </span>
                      </div>

                      <div className={cardClass}>
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          On-Time Repair SLA
                        </span>
                        <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 mt-1.5">
                          {kpis.repairCompliancePct}%
                        </div>
                        <span className="text-xs text-slate-500 dark:text-slate-400 mt-1 block">
                          {kpis.leakStages.repaired} confirmed closed
                        </span>
                      </div>

                      <div className={`${cardClass} col-span-2 xl:col-span-1`}>
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Fugitive Emissions
                        </span>
                        <div className="text-2xl font-bold text-teal-600 dark:text-teal-400 mt-1.5">
                          {kpis.totalScfh} <span className="text-sm font-semibold">scfh</span>
                        </div>
                        <span className="text-xs text-slate-500 dark:text-slate-400 mt-1 block">
                          {kpis.totalMtCo2e} MT CO2e/yr (Subpart W)
                        </span>
                      </div>
                    </div>

                    {/* Three Analytics Panels */}
                    <div data-tour="ldar-hub-analytics" className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                      {/* Panel 1: Survey Schedule Windows */}
                      <section className={`${cardClass} space-y-3`}>
                        <div className="flex items-center justify-between">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Survey Schedule Compliance
                          </h3>
                          {scheduleDrillFilter !== 'all' && (
                            <button
                              type="button"
                              onClick={() => setScheduleDrillFilter('all')}
                              className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                            >
                              Clear filter
                            </button>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          {(
                            [
                              { key: 'overdue', label: 'Overdue', count: kpis.counts.overdue, color: 'bg-rose-500' },
                              {
                                key: 'due_soon_30',
                                label: '< 30 Days Remaining',
                                count: kpis.counts.due_soon_30,
                                color: 'bg-amber-500',
                              },
                              {
                                key: 'due_60',
                                label: '30–60 Days Remaining',
                                count: kpis.counts.due_60,
                                color: 'bg-sky-500',
                              },
                              {
                                key: 'current',
                                label: '> 60 Days / Current',
                                count: kpis.counts.current,
                                color: 'bg-emerald-500',
                              },
                              {
                                key: 'pending_initial',
                                label: 'Initial Survey Needed',
                                count: kpis.counts.pending_initial,
                                color: 'bg-orange-500',
                              },
                              { key: 'exempt', label: 'Exempt', count: kpis.counts.exempt, color: 'bg-slate-400' },
                            ] as const
                          ).map(row => {
                            const pct = kpis.totalSites > 0 ? Math.round((row.count / kpis.totalSites) * 100) : 0;
                            const selected = scheduleDrillFilter === row.key;
                            return (
                              <button
                                key={row.key}
                                type="button"
                                onClick={() => setScheduleDrillFilter(selected ? 'all' : row.key)}
                                className={`w-full text-left p-2 rounded-lg border transition-all ${
                                  selected
                                    ? 'border-teal-500/40 bg-teal-500/10'
                                    : 'border-transparent hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                                }`}
                              >
                                <div className="flex items-center justify-between text-xs mb-1">
                                  <span className="font-medium text-slate-700 dark:text-slate-200">{row.label}</span>
                                  <span className="font-bold text-slate-900 dark:text-slate-100">
                                    {row.count} ({pct}%)
                                  </span>
                                </div>
                                <div className="h-1.5 rounded-full bg-slate-100 dark:bg-[#182234] overflow-hidden">
                                  <div className={`h-full ${row.color}`} style={{ width: `${pct}%` }} />
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </section>

                      {/* Panel 2: Leak & Repair 4-Stage Status */}
                      <section className={`${cardClass} space-y-3`}>
                        <div className="flex items-center justify-between">
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Leak &amp; Repair Lifecycle Stages
                          </h3>
                          <span className="text-[11px] text-slate-400 dark:text-slate-500">Click to inspect</span>
                        </div>
                        <div className="space-y-2">
                          {[
                            {
                              label: 'Initial Attempt Needed (FAAR)',
                              count: kpis.leakStages.detected,
                              tone: 'bg-rose-500',
                              filter: 'detected' as const,
                              tab: 'leaks' as const,
                            },
                            {
                              label: 'Repair Needed (Rework)',
                              count: kpis.leakStages.repair_attempted,
                              tone: 'bg-orange-500',
                              filter: 'repair_attempted' as const,
                              tab: 'leaks' as const,
                            },
                            {
                              label: 'Confirmation Needed (Re-Monitor)',
                              count: kpis.leakStages.pending_confirmation,
                              tone: 'bg-sky-500',
                              filter: 'pending_confirmation' as const,
                              tab: 'leaks' as const,
                            },
                            {
                              label: 'Delay of Repair (DOR)',
                              count: kpis.leakStages.dor,
                              tone: 'bg-purple-500',
                              filter: 'dor' as const,
                              tab: 'dor' as const,
                            },
                            {
                              label: 'Confirmed Repaired (Closed)',
                              count: kpis.leakStages.repaired,
                              tone: 'bg-emerald-500',
                              filter: 'repaired' as const,
                              tab: 'leaks' as const,
                            },
                          ].map(item => (
                            <button
                              key={item.label}
                              type="button"
                              onClick={() => {
                                if (item.tab === 'dor') {
                                  setActiveTab('dor');
                                } else {
                                  setLeakQueueFilter(item.filter);
                                  setActiveTab('leaks');
                                }
                              }}
                              className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg border text-xs transition-colors text-left ${
                                darkMode
                                  ? 'bg-[#182234]/60 border-white/[0.06] hover:border-teal-500/40'
                                  : 'bg-slate-50 border-slate-200/80 hover:border-teal-500/50'
                              }`}
                            >
                              <div className="flex items-center gap-2.5">
                                <span className={`w-2.5 h-2.5 rounded-full ${item.tone}`} />
                                <span className="font-medium text-slate-700 dark:text-slate-200">{item.label}</span>
                              </div>
                              <span className="font-bold text-sm text-slate-900 dark:text-slate-100">
                                {item.count}
                              </span>
                            </button>
                          ))}
                        </div>
                      </section>

                      {/* Panel 3: Leaking Components Breakdown */}
                      <section className={`${cardClass} space-y-3`}>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Open Leaks by Component Type
                        </h3>
                        {kpis.componentBreakdown.length === 0 ? (
                          <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                            <CheckCircle2 className="w-7 h-7 text-emerald-500 mx-auto mb-2" />
                            No active fugitive component leaks across filtered sites.
                          </div>
                        ) : (
                          <div className="space-y-2.5 pt-1">
                            {kpis.componentBreakdown.map(([comp, cnt]) => {
                              const pct =
                                kpis.openLeaksCount > 0 ? Math.round((cnt / kpis.openLeaksCount) * 100) : 0;
                              return (
                                <div key={comp}>
                                  <div className="flex justify-between text-xs mb-1">
                                    <span className="font-medium text-slate-700 dark:text-slate-200">{comp}</span>
                                    <span className="font-bold text-slate-900 dark:text-slate-100">
                                      {cnt} ({pct}%)
                                    </span>
                                  </div>
                                  <div className="h-1.5 rounded-full bg-slate-100 dark:bg-[#182234] overflow-hidden">
                                    <div className="h-full bg-amber-500" style={{ width: `${pct}%` }} />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    </div>

                    {/* Interactive Facility Schedule Table */}
                    <section
                      data-tour="ldar-hub-windows"
                      className={`rounded-xl border overflow-hidden shadow-sm ${
                        darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                      }`}
                    >
                      <div
                        className={`px-5 py-3.5 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                          darkMode ? 'border-white/[0.07]' : 'border-slate-200/80'
                        }`}
                      >
                        <div>
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Facility Compliance Windows ({drilledFacilities.length})
                          </h3>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            Click any facility to open its LDAR schedule, survey history &amp; leak tags
                          </span>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          {onCreateLdarRoute && drilledFacilities.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                const ids = drilledFacilities.map(d => d.facility.id);
                                onClose();
                                onCreateLdarRoute(ids);
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                              title="Generate an optimized LDAR route from the currently filtered facilities"
                            >
                              <Route className="w-3.5 h-3.5" />
                              Build Route ({drilledFacilities.length})
                            </button>
                          )}
                          <input
                            type="text"
                            value={facilityDrillSearch}
                            onChange={e => setFacilityDrillSearch(e.target.value)}
                            placeholder="Search facility, county, or ID..."
                            className={`${inputClass} sm:w-64`}
                          />
                        </div>
                      </div>
                      <div
                        className={`max-h-96 overflow-y-auto divide-y ${
                          darkMode ? 'divide-white/[0.06]' : 'divide-slate-100'
                        }`}
                      >
                        {(showAllDrilledFacilities ? drilledFacilities : drilledFacilities.slice(0, 60)).map(
                          ({ facility, compliance }) => (
                            <button
                              key={facility.id}
                              type="button"
                              onClick={() => {
                                if (onOpenFacilityLdar) {
                                  onClose();
                                  onOpenFacilityLdar(facility);
                                }
                              }}
                              className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-white/[0.03] transition-colors"
                            >
                              <div className="min-w-0">
                                <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  {facility.name}
                                </div>
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                  {LDAR_FREQUENCY_LABELS[compliance.frequency]} · {compliance.method}
                                  {compliance.lastSurveyDate
                                    ? ` · Last: ${formatDate(compliance.lastSurveyDate)}`
                                    : ' · No survey yet'}
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                {compliance.openLeaksCount > 0 && (
                                  <span className="px-2 py-0.5 rounded-md text-xs font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300">
                                    {compliance.openLeaksCount} leak{compliance.openLeaksCount === 1 ? '' : 's'}
                                  </span>
                                )}
                                <span
                                  className={`px-2.5 py-0.5 rounded-md text-xs font-semibold ${
                                    compliance.status === 'overdue'
                                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                      : compliance.status === 'due_soon_30' || compliance.status === 'pending_initial'
                                        ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                        : compliance.status === 'due_60'
                                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                          : compliance.status === 'exempt'
                                            ? 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
                                            : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  }`}
                                >
                                  {compliance.label}
                                </span>
                              </div>
                            </button>
                          ),
                        )}
                      </div>
                      {drilledFacilities.length > 60 && (
                        <div
                          className={`px-4 py-2.5 border-t text-center ${
                            darkMode ? 'border-white/[0.07] bg-[#182234]/40' : 'border-slate-200/80 bg-slate-50'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setShowAllDrilledFacilities(v => !v)}
                            className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                          >
                            {showAllDrilledFacilities
                              ? 'Show first 60 facilities'
                              : `Show all ${drilledFacilities.length} facilities`}
                          </button>
                        </div>
                      )}
                    </section>
                  </div>
                ) : activeTab === 'leaks' ? (
                  <div data-tour="ldar-hub-leaks" className="space-y-4 max-w-6xl mx-auto">
                    <div
                      className={`p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
                        darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90 shadow-sm'
                      }`}
                    >
                      <div className="flex flex-wrap gap-1">
                        {(
                          [
                            { id: 'open', label: 'All Open' },
                            { id: 'detected', label: 'Initial Attempt Due' },
                            { id: 'repair_attempted', label: 'Repair Needed' },
                            { id: 'pending_confirmation', label: 'Confirmation Due' },
                            { id: 'dor', label: 'On DOR' },
                            { id: 'repaired', label: 'Confirmed Closed' },
                          ] as const
                        ).map(pill => (
                          <button
                            key={pill.id}
                            type="button"
                            onClick={() => setLeakQueueFilter(pill.id)}
                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                              leakQueueFilter === pill.id
                                ? 'bg-teal-600 text-white shadow-sm'
                                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.05]'
                            }`}
                          >
                            {pill.label}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={leakSearch}
                        onChange={e => setLeakSearch(e.target.value)}
                        placeholder="Search tag, component, or facility..."
                        className={`${inputClass} sm:w-64`}
                      />
                    </div>

                    {filteredMasterLeaks.length === 0 ? (
                      <div className={`${cardClass} py-16 text-center`}>
                        <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          No leaks match this filter
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {filteredMasterLeaks.map(leak => {
                          const fac = facilityMap.get(leak.facility_id);
                          const meta = getLeakStatusMeta(leak.status);
                          const dl = getNextActionDeadlineForLeak(leak);
                          return (
                            <div
                              key={leak.id}
                              className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm ${
                                darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                              }`}
                            >
                              <div className="space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                                    {leak.leak_tag_id}
                                  </span>
                                  {fac && onOpenFacilityLdar ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onClose();
                                        onOpenFacilityLdar(fac);
                                      }}
                                      className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                                    >
                                      {fac.name}
                                    </button>
                                  ) : (
                                    <span className="text-xs font-semibold text-teal-600 dark:text-teal-400">
                                      {fac?.name || 'Facility'}
                                    </span>
                                  )}
                                  <span className={`px-2 py-0.5 rounded-md text-xs font-semibold ${meta.badgeClass}`}>
                                    {meta.label}
                                  </span>
                                  {dl.dueDate && (
                                    <span
                                      className={`text-xs font-semibold ${
                                        dl.isOverdue
                                          ? 'text-rose-600 dark:text-rose-400'
                                          : 'text-slate-600 dark:text-slate-300'
                                      }`}
                                    >
                                      {dl.label}: {formatDate(dl.dueDate)}
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">
                                  {leak.component_type}
                                  {leak.component_size ? ` (${leak.component_size})` : ''}
                                  {leak.equipment_unit ? ` · ${leak.equipment_unit}` : ''}
                                  {leak.location_description ? ` · ${leak.location_description}` : ''}
                                </p>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {leak.status === 'pending_confirmation' && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLeak(leak);
                                      setLeakInitialSection('confirm');
                                      setShowLeakModal(true);
                                    }}
                                    className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                                  >
                                    Verify Closed
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingLeak(leak);
                                    setLeakInitialSection(
                                      leak.status === 'pending_confirmation' ? 'confirm' : 'repair',
                                    );
                                    setShowLeakModal(true);
                                  }}
                                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] hover:bg-slate-100 dark:hover:bg-white/[0.05] text-xs font-semibold transition-colors"
                                >
                                  Manage Leak
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : activeTab === 'dor' ? (
                  <div data-tour="ldar-hub-dor" className="space-y-4 max-w-6xl mx-auto">
                    <div
                      className={`p-4 rounded-xl border ${
                        darkMode
                          ? 'border-purple-500/30 bg-purple-500/[0.07]'
                          : 'border-purple-200 bg-purple-50/70'
                      }`}
                    >
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Delay of Repair (DOR) Governance Queue
                      </h3>
                      <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                        Pending DOR submissions retain their original repair deadline until approved by an administrator.
                      </p>
                    </div>

                    {scopedLeaks.filter(l => l.dor_status !== 'none').length === 0 ? (
                      <div className={`${cardClass} py-16 text-center`}>
                        <Clock className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          No active or historical Delay of Repair records
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {scopedLeaks
                          .filter(l => l.dor_status !== 'none')
                          .map(leak => {
                            const fac = facilityMap.get(leak.facility_id);
                            return (
                              <div
                                key={leak.id}
                                className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm ${
                                  darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                                }`}
                              >
                                <div className="space-y-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                                      {leak.leak_tag_id}
                                    </span>
                                    <span className="text-xs font-semibold text-teal-600 dark:text-teal-400">
                                      {fac?.name}
                                    </span>
                                    <span
                                      className={`px-2 py-0.5 rounded-md text-xs font-semibold ${
                                        leak.dor_status === 'pending'
                                          ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                          : leak.dor_status === 'approved'
                                            ? 'bg-purple-500/15 text-purple-800 dark:text-purple-300'
                                            : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                      }`}
                                    >
                                      DOR {leak.dor_status.toUpperCase()}
                                    </span>
                                  </div>
                                  <p className="text-xs text-slate-600 dark:text-slate-300">
                                    Reason: <strong>{leak.dor_reason_code || 'Unspecified'}</strong>
                                    {leak.dor_extended_due_date
                                      ? ` · Extended Deadline: ${formatDate(leak.dor_extended_due_date)}`
                                      : ''}
                                    {leak.dor_parts_order_number ? ` · PO#: ${leak.dor_parts_order_number}` : ''}
                                  </p>
                                  {leak.dor_justification && (
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                      {leak.dor_justification}
                                    </p>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  {canApproveDor && leak.dor_status === 'pending' && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => handleQuickDorDecision(leak, 'approved')}
                                        className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors"
                                      >
                                        Approve
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleQuickDorDecision(leak, 'denied')}
                                        className="px-3 py-1.5 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 text-xs font-semibold transition-colors"
                                      >
                                        Deny
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLeak(leak);
                                      setLeakInitialSection('dor');
                                      setShowLeakModal(true);
                                    }}
                                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] hover:bg-slate-100 dark:hover:bg-white/[0.05] text-xs font-semibold transition-colors"
                                  >
                                    Inspect
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                ) : activeTab === 'calendar' ? (
                  <div data-tour="ldar-hub-calendar" className="space-y-4 max-w-6xl mx-auto">
                    <section className={`${cardClass} space-y-4`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setCalendarMonth(new Date(year, monthIdx - 1, 1))}
                            className="p-2 rounded-lg border border-slate-300 dark:border-white/[0.12] hover:bg-slate-100 dark:hover:bg-white/[0.05]"
                            aria-label="Previous month"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                          <h3 className="text-base font-bold min-w-[150px] text-center text-slate-900 dark:text-slate-100">
                            {calendarMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                          </h3>
                          <button
                            type="button"
                            onClick={() => setCalendarMonth(new Date(year, monthIdx + 1, 1))}
                            className="p-2 rounded-lg border border-slate-300 dark:border-white/[0.12] hover:bg-slate-100 dark:hover:bg-white/[0.05]"
                            aria-label="Next month"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const [ty, tm] = todayIso.split('-').map(Number);
                              setCalendarMonth(new Date(ty, tm - 1, 1));
                              setSelectedCalendarIso(todayIso);
                            }}
                            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05]"
                          >
                            Today
                          </button>
                        </div>
                        <div className="flex items-center gap-3 text-xs flex-wrap text-slate-600 dark:text-slate-300">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full bg-teal-600" /> Survey Due
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full bg-emerald-600" /> Completed
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full bg-amber-500" /> Leak Deadline
                          </span>
                        </div>
                      </div>

                      <div className="grid grid-cols-7 gap-1 sm:gap-1.5 text-center text-xs font-semibold text-slate-500 dark:text-slate-400">
                        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
                          <div key={d} className="py-1">
                            {d}
                          </div>
                        ))}
                      </div>

                      <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
                        {calendarCells.map((iso, idx) => {
                          if (!iso) {
                            return (
                              <div
                                key={`empty-${idx}`}
                                className="h-14 sm:h-24 rounded-xl bg-slate-50/50 dark:bg-[#0F1623]/60"
                              />
                            );
                          }
                          const evs = calendarEventsByIso.get(iso) || [];
                          const isSelected = selectedCalendarIso === iso;
                          const isToday = iso === todayIso;
                          return (
                            <button
                              key={iso}
                              type="button"
                              onClick={() => setSelectedCalendarIso(isSelected ? null : iso)}
                              className={`h-14 sm:h-24 p-1.5 sm:p-2 rounded-xl border text-left flex flex-col justify-between sm:justify-start overflow-hidden transition-colors ${
                                isSelected
                                  ? 'border-teal-500 ring-2 ring-teal-500/25 bg-teal-500/[0.08]'
                                  : isToday
                                    ? 'border-teal-500/60 bg-slate-50 dark:bg-[#182234]/70'
                                    : darkMode
                                      ? 'border-white/[0.08] bg-[#182234]/40 hover:border-white/[0.2]'
                                      : 'border-slate-200/90 bg-slate-50/40 hover:border-slate-300'
                              }`}
                            >
                              <div className="flex items-center justify-between w-full">
                                <span
                                  className={`text-xs font-bold ${
                                    isToday ? 'text-teal-600 dark:text-teal-400' : 'text-slate-800 dark:text-slate-200'
                                  }`}
                                >
                                  {Number(iso.slice(8, 10))}
                                </span>
                                {evs.length > 0 && (
                                  <span className="sm:hidden px-1 rounded-full bg-teal-600 text-white text-[10px] font-bold">
                                    {evs.length}
                                  </span>
                                )}
                              </div>
                              {evs.length > 0 && (
                                <div className="flex sm:hidden items-center gap-0.5">
                                  {evs.slice(0, 4).map((ev, i) => (
                                    <span key={i} className={`w-2 h-2 rounded-full ${ev.tone}`} />
                                  ))}
                                </div>
                              )}
                              <div className="hidden sm:block mt-1 space-y-0.5 overflow-hidden">
                                {evs.slice(0, 2).map((ev, i) => (
                                  <div
                                    key={i}
                                    className={`px-1.5 py-0.5 rounded text-[10px] text-white truncate ${ev.tone}`}
                                  >
                                    {ev.title}
                                  </div>
                                ))}
                                {evs.length > 2 && (
                                  <div className="text-[10px] text-slate-500 dark:text-slate-400 font-semibold">
                                    +{evs.length - 2} more
                                  </div>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </section>

                    {selectedCalendarIso && (
                      <section className={`${cardClass} space-y-2.5`}>
                        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Events on {formatDate(selectedCalendarIso)}
                        </h4>
                        {(calendarEventsByIso.get(selectedCalendarIso) || []).length === 0 ? (
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            No scheduled deadlines or completed surveys on this date.
                          </p>
                        ) : (
                          (calendarEventsByIso.get(selectedCalendarIso) || []).map((ev, i) => (
                            <button
                              key={i}
                              type="button"
                              onClick={() => {
                                if (ev.leak) {
                                  setEditingLeak(ev.leak);
                                  setLeakInitialSection(
                                    ev.leak.status === 'pending_confirmation' ? 'confirm' : 'repair',
                                  );
                                  setShowLeakModal(true);
                                } else if (ev.facilityId && onOpenFacilityLdar) {
                                  const targetFac = facilityMap.get(ev.facilityId);
                                  if (targetFac) {
                                    onClose();
                                    onOpenFacilityLdar(targetFac);
                                  }
                                }
                              }}
                              className="w-full flex items-center justify-between text-xs py-2 px-3 rounded-lg hover:bg-slate-100 dark:hover:bg-white/[0.05] text-left transition-colors"
                            >
                              <span className="font-semibold text-teal-600 dark:text-teal-400 hover:underline">
                                {ev.title}
                              </span>
                              <span className="text-slate-500 dark:text-slate-300">{ev.subtitle}</span>
                            </button>
                          ))
                        )}
                      </section>
                    )}
                  </div>
                ) : (
                  /* Tab 5: Cameras & Certifications */
                  <div data-tour="ldar-hub-certs" className="space-y-4 max-w-6xl mx-auto">
                    <div className={`${cardClass} flex items-center justify-between gap-3 flex-wrap`}>
                      <div>
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          OGI Cameras, Method 21 Analyzers &amp; Operator Certifications
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Track FLIR / OGI camera calibration dates, Appendix K daily verification checks, and technician qualifications.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowAddEquip(v => !v)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Register Camera / Cert
                      </button>
                    </div>

                    {showAddEquip && (
                      <div className={`${cardClass} grid grid-cols-1 sm:grid-cols-3 gap-4 items-end`}>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                            Category
                          </label>
                          <select
                            value={eqCategory}
                            onChange={e => setEqCategory(e.target.value as any)}
                            className={`${inputClass} w-full`}
                          >
                            <option value="ogi_camera">OGI Thermal Camera</option>
                            <option value="method21_analyzer">Method 21 FID / TVA Analyzer</option>
                            <option value="cal_gas">Calibration Gas Cylinder</option>
                            <option value="inspector_cert">Inspector Appendix K / OGI Cert</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                            Name / Identifier *
                          </label>
                          <input
                            type="text"
                            value={eqName}
                            onChange={e => setEqName(e.target.value)}
                            placeholder="e.g. FLIR GF320 Unit #1"
                            className={`${inputClass} w-full`}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                            Model
                          </label>
                          <input
                            type="text"
                            value={eqModel}
                            onChange={e => setEqModel(e.target.value)}
                            placeholder="FLIR GF320"
                            className={`${inputClass} w-full`}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                            Serial / Cert #
                          </label>
                          <input
                            type="text"
                            value={eqSerial}
                            onChange={e => setEqSerial(e.target.value)}
                            placeholder="SN-64501982"
                            className={`${inputClass} w-full`}
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
                            Assigned Tech / Expiration
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              value={eqAssignedTo}
                              onChange={e => setEqAssignedTo(e.target.value)}
                              placeholder="Tech name"
                              className={`${inputClass} w-1/2`}
                            />
                            <input
                              type="date"
                              value={eqExpDate}
                              onChange={e => setEqExpDate(e.target.value)}
                              className={`${inputClass} w-1/2`}
                            />
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={savingEquip}
                          onClick={handleAddEquipment}
                          className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors"
                        >
                          {savingEquip ? 'Saving...' : 'Save Record'}
                        </button>
                      </div>
                    )}

                    {equipment.length === 0 ? (
                      <div className={`${cardClass} py-16 text-center`}>
                        <ShieldCheck className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          No OGI cameras or certifications registered yet
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                          Registered cameras appear automatically in the LDAR Survey workspace dropdown.
                        </p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                        {equipment.map(item => {
                          const daysLeft = diffDaysFromToday(item.expiration_date);
                          const qaToday = item.daily_qa_verified_date === todayIso;
                          return (
                            <div
                              key={item.id}
                              className={`${cardClass} flex items-start justify-between gap-3`}
                            >
                              <div className="space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                                    {item.name}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-700 dark:bg-[#182234] dark:text-slate-300">
                                    {item.item_category.replace('_', ' ').toUpperCase()}
                                  </span>
                                  {daysLeft !== null && daysLeft < 30 && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-rose-500/15 text-rose-700 dark:text-rose-300">
                                      <AlertTriangle className="w-3 h-3" />
                                      {daysLeft < 0 ? 'Expired' : `Expires in ${daysLeft}d`}
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs text-slate-500 dark:text-slate-400">
                                  {item.model ? `${item.model} · ` : ''}
                                  {item.serial_number ? `SN: ${item.serial_number} · ` : ''}
                                  {item.assigned_to ? `Assigned: ${item.assigned_to}` : ''}
                                </p>
                                {item.expiration_date && (
                                  <p className="text-xs text-slate-500 dark:text-slate-400">
                                    Cert Expiration: {formatDate(item.expiration_date)}
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {(item.item_category === 'ogi_camera' ||
                                  item.item_category === 'method21_analyzer') && (
                                  <button
                                    type="button"
                                    onClick={() => handleVerifyDailyQa(item.id)}
                                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                                      qaToday
                                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                        : 'bg-teal-600 text-white hover:bg-teal-500'
                                    }`}
                                  >
                                    {qaToday ? 'QA Verified Today' : 'Mark Daily QA'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDeleteEquipment(item.id)}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-500 transition-colors"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </ModalPortal>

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
          facilities={activeFacilities}
          existingLeak={editingLeak}
          initialSection={leakInitialSection}
          onSaved={() => {
            void loadAll();
            onFacilitiesChanged?.();
          }}
          onDeleted={() => {
            void loadAll();
            onFacilitiesChanged?.();
          }}
        />
      )}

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
          facilities={editingSurvey ? facilities : activeFacilities}
          facility={editingSurvey ? facilities.find(f => f.id === editingSurvey.facility_id) || null : undefined}
          existingSurvey={editingSurvey}
          onSaved={() => {
            void loadAll();
            onFacilitiesChanged?.();
          }}
        />
      )}

      {showImportModal && (
        <LDARImportModal
          isOpen={showImportModal}
          onClose={() => setShowImportModal(false)}
          accountId={accountId}
          facilities={facilities}
          onImported={() => {
            void loadAll();
            onFacilitiesChanged?.();
          }}
        />
      )}
    </>
  );
}
