import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Building2,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Info,
  MapPin,
  Navigation,
  Route,
  Search,
  X,
} from 'lucide-react';
import type { Facility, LDARLeak, SPCCPlan } from '../lib/supabase';
import { formatCardinalCoords } from '../utils/coordinates';
import {
  BUCKET_SEVERITY_RANK,
  MAP_BUCKET_META,
  addCalendarDays,
  classifyDaysToBucket,
  diffCalendarDays,
  evaluateSubFacilityStatus,
  formatCountdownPill,
  formatShortSlashDate,
  parseIsoDateLocal,
  resolveFacilityRegionLabel,
  type EvaluatedItemDeadline,
  type MapComplianceBucket,
  type MapEffectiveSurveyKind,
  type MapFilterState,
} from '../utils/mapStatusEngine';
import type { MapLocationGroup, MapLocationUnit } from '../utils/mapFacilityGrouping';

export interface MapLocationDrawerProps {
  group: MapLocationGroup | null;
  /** null = View 1 ("Facilities at this location" list); non-null = View 2 (Focused Facility / Sub-Facility Detail Card) */
  selectedUnitId: string | null;
  onSelectUnit: (unitId: string | null) => void;
  onClose: () => void;
  effectiveKind: MapEffectiveSurveyKind;
  canAccessLdar: boolean;
  filter: MapFilterState;
  leaksByFacilityId: Map<string, LDARLeak[]>;
  routeDayByFacilityId: Map<string, { day: number; stopIndex: number; color: string; routeFacilityIndex?: number }>;
  availableRouteDays?: Array<{ day: number; count: number; color: string }>;
  nextRouteDayNumber?: number;
  /** Resolves true once the move is saved; the day picker closes only then. */
  onReassignToDay?: (facilityId: string, fromDay: number, routeFacilityIndex: number, toDay: number) => boolean | void | Promise<boolean | void>;
  placingPinForSubFacilityId?: string | null;
  onStartPlaceSubFacilityPin?: (parentFacility: Facility, subFacilityId: string) => void;
  onCancelPlaceSubFacilityPin?: () => void;
  onOpenFullDetails: (facility: Facility, initialTab?: string) => void;
  onLogSurveyOrInspect: (facility: Facility, subFacilityName?: string | null) => void;
  onLogNewLeak?: (facility: Facility, subFacilityName?: string | null) => void;
  onOpenLeakItem?: (facility: Facility, leakId: string) => void;
  onNavigate: (latitude: number, longitude: number, name: string) => void;
  onAddToRoute?: (facilityId: string) => void | Promise<void>;
  /** True while a route change is saving: move and add controls are disabled. */
  isRouteEditing?: boolean;
  /** Inspection mode: whether the facility has a draft, and how many inspections it has. */
  inspectionSummaryFor?: (facilityId: string) => { hasDraft: boolean; count: number };
  onViewInspectionHistory?: (facility: Facility) => void;
}

function getBucketPillStyle(bucket: MapComplianceBucket): CSSProperties {
  const meta = MAP_BUCKET_META[bucket];
  return {
    '--badge-bg': meta.badgeBg,
    '--badge-text': meta.badgeText,
    '--dark-badge-bg': meta.darkBadgeBg,
    '--dark-badge-text': meta.darkBadgeText,
  } as CSSProperties;
}

function addYearsIsoLocal(iso: string, years: number): string {
  const base = parseIsoDateLocal(iso);
  if (Number.isNaN(base.getTime())) return iso;
  base.setFullYear(base.getFullYear() + years);
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, '0');
  const d = String(base.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildSpccBermDeadlineItem(
  facility: Facility,
  plan: SPCCPlan,
  bermTitle: string,
  dueSoonDays: number,
): EvaluatedItemDeadline {
  const hasPlan = Boolean(plan.plan_url && plan.pe_stamp_date);
  if (plan.workflow_status === 'awaiting_pe_stamp' && !hasPlan && !plan.recertified_date) {
    return {
      id: `spcc-plan:${facility.id}:${plan.id}`,
      kind: 'spcc_plan',
      title: bermTitle,
      subtitle: 'Field work complete — awaiting PE stamp',
      windowLabel: null,
      dueDate: null,
      daysUntilDue: null,
      countdownLabel: 'Awaiting PE Stamp',
      bucket: 'upcoming',
      severityRank: BUCKET_SEVERITY_RANK.upcoming,
    };
  }

  let dueDate: string | null = null;
  let subtitle = 'No IP date or plan on file';
  if (plan.plan_url || plan.pe_stamp_date || plan.recertified_date) {
    const baseIso = plan.recertified_date || plan.pe_stamp_date || null;
    if (baseIso) {
      dueDate = addYearsIsoLocal(baseIso, 5);
      subtitle = plan.recertified_date ? '5-year recertification due' : '5-year PE plan renewal';
    } else {
      subtitle = 'Plan uploaded — PE stamp date missing';
    }
  } else if (facility.first_prod_date) {
    dueDate = addCalendarDays(facility.first_prod_date, 180);
    subtitle = 'Initial 6-month SPCC plan due';
  }

  const daysUntilDue = diffCalendarDays(dueDate);
  const bucket = classifyDaysToBucket(daysUntilDue, dueSoonDays);

  return {
    id: `spcc-plan:${facility.id}:${plan.id}`,
    kind: 'spcc_plan',
    title: bermTitle,
    subtitle,
    windowLabel: dueDate ? formatShortSlashDate(dueDate) : null,
    dueDate,
    daysUntilDue,
    countdownLabel: formatCountdownPill(daysUntilDue),
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
  };
}

interface UnitComplianceDetails {
  regulations: Array<{ code: string; detail: string }>;
  surveyList: EvaluatedItemDeadline[];
  leakList: EvaluatedItemDeadline[];
}

function resolveUnitComplianceDetails(
  unit: MapLocationUnit,
  filter: MapFilterState,
  leaksByFacilityId: Map<string, LDARLeak[]>,
): UnitComplianceDetails {
  if (unit.kind === 'ldar_sub_facility' && unit.subFacility) {
    const subEval = evaluateSubFacilityStatus({
      parentFacility: unit.facility,
      subFacility: unit.subFacility,
      dueSoonDays: filter.dueSoonDays,
      leaks: leaksByFacilityId.get(unit.facility.id) || [],
      statusLens: 'both',
    });
    const rawRegs = unit.subFacility.applicable_regulations?.length
      ? unit.subFacility.applicable_regulations
      : unit.facility.ldar_applicable_regulations || [];
    const regulations = rawRegs.map(code => ({
      code,
      detail: `${unit.unitType} (${unit.subFacility!.frequency} ${unit.subFacility!.method})`,
    }));

    return {
      regulations,
      surveyList: [subEval.surveyItem],
      leakList: subEval.leakItems,
    };
  }

  if (unit.kind === 'spcc_berm' && unit.spccPlan) {
    return {
      regulations: [],
      surveyList: [
        buildSpccBermDeadlineItem(
          unit.facility,
          unit.spccPlan,
          unit.name,
          filter.dueSoonDays,
        ),
      ],
      leakList: [],
    };
  }

  return {
    regulations: unit.evaluation?.regulationsApplied ?? [],
    surveyList: unit.evaluation?.surveyItems ?? [],
    leakList: unit.evaluation?.leakItems ?? [],
  };
}

export function MapLocationDrawer({
  group,
  selectedUnitId,
  onSelectUnit,
  onClose,
  effectiveKind,
  canAccessLdar,
  filter,
  leaksByFacilityId,
  routeDayByFacilityId,
  availableRouteDays,
  nextRouteDayNumber,
  onReassignToDay,
  placingPinForSubFacilityId,
  onStartPlaceSubFacilityPin,
  onCancelPlaceSubFacilityPin,
  onOpenFullDetails,
  onLogSurveyOrInspect,
  onLogNewLeak,
  onOpenLeakItem,
  onNavigate,
  onAddToRoute,
  isRouteEditing = false,
  inspectionSummaryFor,
  onViewInspectionHistory,
}: MapLocationDrawerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedChips, setSelectedChips] = useState<Set<string>>(() => new Set());
  const [copiedCoords, setCopiedCoords] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setSearchQuery('');
    setSelectedChips(new Set());
  }, [group?.id]);

  useEffect(() => {
    setCopiedCoords(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [group?.id, selectedUnitId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const selectedUnit = useMemo(() => {
    if (!group || !selectedUnitId) return null;
    return group.units.find(u => u.id === selectedUnitId) ?? null;
  }, [group, selectedUnitId]);

  const filteredUnits = useMemo(() => {
    if (!group) return [];
    const normalizedQuery = searchQuery.trim().toLowerCase();
    return group.units.filter(unit => {
      if (selectedChips.size > 0 && !selectedChips.has(unit.unitTypeChip)) {
        return false;
      }
      if (!normalizedQuery) return true;
      return (
        unit.name.toLowerCase().includes(normalizedQuery) ||
        unit.unitType.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [group, searchQuery, selectedChips]);

  const unitCompliance = useMemo(() => {
    if (!selectedUnit) return null;
    return resolveUnitComplianceDetails(selectedUnit, filter, leaksByFacilityId);
  }, [selectedUnit, filter, leaksByFacilityId]);

  if (!group) {
    return null;
  }

  const toggleChip = (chip: string) => {
    setSelectedChips(prev => {
      const next = new Set(prev);
      if (next.has(chip)) {
        next.delete(chip);
      } else {
        next.add(chip);
      }
      return next;
    });
  };

  const handleCopyCoords = async (lat: number, lng: number) => {
    const text = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedCoords(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCoords(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Clipboard write blocked or unavailable; fail silently
    }
  };

  const containerClass =
    'absolute right-3 top-3 z-[525] w-[345px] md:w-[368px] max-h-[calc(100%-1.5rem)] flex flex-col rounded-xl border border-gray-200/90 bg-white/95 shadow-2xl backdrop-blur-md dark:border-gray-700 dark:bg-gray-900/95 overflow-hidden max-sm:left-2.5 max-sm:right-2.5 max-sm:top-auto max-sm:bottom-3 max-sm:w-auto max-sm:max-h-[56%]';

  return (
    <aside
      className={containerClass}
      aria-label={selectedUnit ? selectedUnit.name : 'Facilities at this location'}
      onWheel={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onTouchStart={e => e.stopPropagation()}
    >
      {!selectedUnit || !unitCompliance ? (
        /* ==================== VIEW 1: Facilities at this location ==================== */
        <>
          <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-800 shrink-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-sm font-bold text-gray-900 dark:text-white truncate">
                Facilities at this location
              </h2>
              <span
                title="Primary parent facility and associated sub-facilities or co-located units at this pad"
                className="inline-flex items-center text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300 shrink-0 cursor-help"
              >
                <Info className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close location drawer"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-white dark:hover:bg-gray-800 transition-colors shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="px-4 py-2.5 space-y-2 border-b border-gray-100 dark:border-gray-800 shrink-0">
            <div className="relative">
              <Search
                className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={`Search ${group.units.length} facilities`}
                aria-label="Search facilities at this location"
                className="w-full rounded-lg border border-gray-200 bg-gray-50/80 pl-8 pr-7 py-1.5 text-xs text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-gray-700 dark:bg-gray-800/80 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:bg-gray-800"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {group.availableTypeChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {group.availableTypeChips.map(chip => {
                  const isActive = selectedChips.has(chip);
                  return (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => toggleChip(chip)}
                      aria-pressed={isActive}
                      className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold tracking-wide uppercase transition-colors ${
                        isActive
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-gray-400 text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800'
                      }`}
                    >
                      {chip}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="divide-y divide-gray-100 dark:divide-gray-800 overflow-y-auto flex-1">
            {filteredUnits.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  No facilities match your current filter.
                </p>
                {(searchQuery || selectedChips.size > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setSelectedChips(new Set());
                    }}
                    className="mt-2 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              filteredUnits.map(unit => {
                const meta = MAP_BUCKET_META[unit.bucket];
                const routeInfo =
                  unit.kind === 'facility'
                    ? routeDayByFacilityId.get(unit.facility.id)
                    : undefined;

                return (
                  <button
                    key={unit.id}
                    type="button"
                    onClick={() => onSelectUnit(unit.id)}
                    className="w-full min-h-11 flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 dark:hover:bg-gray-800/70 transition-colors"
                  >
                    {unit.isPrimaryParent ? (
                      <span
                        className="w-3.5 h-3.5 rounded-full shrink-0 ring-2 ring-white dark:ring-gray-900 shadow-sm"
                        style={{ backgroundColor: meta.fillColor }}
                        aria-hidden="true"
                      />
                    ) : (
                      <span
                        className="w-3.5 h-3.5 rounded-full shrink-0 bg-white dark:bg-gray-900"
                        style={{
                          borderWidth: '3.5px',
                          borderStyle: 'solid',
                          borderColor: meta.ringColor,
                        }}
                        aria-hidden="true"
                      />
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 truncate">
                          {unit.name}
                        </span>
                        {routeInfo && (
                          <span
                            className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shrink-0"
                            style={{ backgroundColor: routeInfo.color }}
                          >
                            D{routeInfo.day}-{routeInfo.stopIndex}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-gray-500 dark:text-gray-400 truncate mt-0.5">
                        {unit.unitType}
                      </div>
                    </div>

                    <ChevronRight
                      className="w-4 h-4 text-gray-400 dark:text-gray-500 shrink-0"
                      aria-hidden="true"
                    />
                  </button>
                );
              })
            )}
          </div>
        </>
      ) : (
        /* ==================== VIEW 2: Focused Facility / Sub-Facility Inspector Card ==================== */
        <FocusedUnitView
          group={group}
          selectedUnit={selectedUnit}
          unitCompliance={unitCompliance}
          effectiveKind={effectiveKind}
          canAccessLdar={canAccessLdar}
          routeDayByFacilityId={routeDayByFacilityId}
          availableRouteDays={availableRouteDays}
          nextRouteDayNumber={nextRouteDayNumber}
          onReassignToDay={onReassignToDay}
          placingPinForSubFacilityId={placingPinForSubFacilityId}
          copiedCoords={copiedCoords}
          onBackToList={() => onSelectUnit(null)}
          onClose={onClose}
          onCopyCoords={handleCopyCoords}
          onStartPlaceSubFacilityPin={onStartPlaceSubFacilityPin}
          onCancelPlaceSubFacilityPin={onCancelPlaceSubFacilityPin}
          onOpenFullDetails={onOpenFullDetails}
          onLogSurveyOrInspect={onLogSurveyOrInspect}
          onLogNewLeak={onLogNewLeak}
          onOpenLeakItem={onOpenLeakItem}
          onNavigate={onNavigate}
          onAddToRoute={onAddToRoute}
          isRouteEditing={isRouteEditing}
          inspectionSummaryFor={inspectionSummaryFor}
          onViewInspectionHistory={onViewInspectionHistory}
        />
      )}
    </aside>
  );
}

interface FocusedUnitViewProps {
  group: MapLocationGroup;
  selectedUnit: MapLocationUnit;
  unitCompliance: UnitComplianceDetails;
  effectiveKind: MapEffectiveSurveyKind;
  canAccessLdar: boolean;
  routeDayByFacilityId: Map<string, { day: number; stopIndex: number; color: string; routeFacilityIndex?: number }>;
  availableRouteDays?: Array<{ day: number; count: number; color: string }>;
  nextRouteDayNumber?: number;
  /** Resolves true once the move is saved; the day picker closes only then. */
  onReassignToDay?: (facilityId: string, fromDay: number, routeFacilityIndex: number, toDay: number) => boolean | void | Promise<boolean | void>;
  placingPinForSubFacilityId?: string | null;
  copiedCoords: boolean;
  onBackToList: () => void;
  onClose: () => void;
  onCopyCoords: (lat: number, lng: number) => void;
  onStartPlaceSubFacilityPin?: (parentFacility: Facility, subFacilityId: string) => void;
  onCancelPlaceSubFacilityPin?: () => void;
  onOpenFullDetails: (facility: Facility, initialTab?: string) => void;
  onLogSurveyOrInspect: (facility: Facility, subFacilityName?: string | null) => void;
  onLogNewLeak?: (facility: Facility, subFacilityName?: string | null) => void;
  onOpenLeakItem?: (facility: Facility, leakId: string) => void;
  onNavigate: (latitude: number, longitude: number, name: string) => void;
  onAddToRoute?: (facilityId: string) => void | Promise<void>;
  /** True while a route change is saving: move and add controls are disabled. */
  isRouteEditing?: boolean;
  /** Inspection mode: whether the facility has a draft, and how many inspections it has. */
  inspectionSummaryFor?: (facilityId: string) => { hasDraft: boolean; count: number };
  onViewInspectionHistory?: (facility: Facility) => void;
}

function FocusedUnitView({
  group,
  selectedUnit,
  unitCompliance,
  effectiveKind,
  canAccessLdar,
  routeDayByFacilityId,
  availableRouteDays,
  nextRouteDayNumber,
  onReassignToDay,
  placingPinForSubFacilityId,
  copiedCoords,
  onBackToList,
  onClose,
  onCopyCoords,
  onStartPlaceSubFacilityPin,
  onCancelPlaceSubFacilityPin,
  onOpenFullDetails,
  onLogSurveyOrInspect,
  onLogNewLeak,
  onOpenLeakItem,
  onNavigate,
  onAddToRoute,
  isRouteEditing = false,
  inspectionSummaryFor,
  onViewInspectionHistory,
}: FocusedUnitViewProps) {
  const [showDayPicker, setShowDayPicker] = useState(false);
  const [isMoving, setIsMoving] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const routeActionsDisabled = isRouteEditing || isMoving || isAdding;

  const moveToDay = async (fromDay: number, routeFacilityIndex: number, toDay: number) => {
    if (!onReassignToDay || routeActionsDisabled) return;
    setIsMoving(true);
    try {
      const saved = await onReassignToDay(selectedUnit.facility.id, fromDay, routeFacilityIndex, toDay);
      if (saved === true) setShowDayPicker(false);
    } finally {
      setIsMoving(false);
    }
  };

  const addToRoute = async () => {
    if (!onAddToRoute || routeActionsDisabled) return;
    setIsAdding(true);
    try {
      await onAddToRoute(selectedUnit.facility.id);
    } finally {
      setIsAdding(false);
    }
  };
  const { regulations, surveyList, leakList } = unitCompliance;

  const subFacilityNameForAction =
    selectedUnit.kind === 'ldar_sub_facility' ? selectedUnit.subFacility?.name : null;

  const urgentSurveyCount = surveyList.filter(
    item => item.bucket === 'overdue' || item.bucket === 'due_soon',
  ).length;
  const scheduledSurveyCount = surveyList.filter(
    item => item.bucket !== 'no_deadline' || Boolean(item.dueDate),
  ).length;
  const urgentOrDueCount =
    urgentSurveyCount > 0 ? urgentSurveyCount : scheduledSurveyCount;

  const surveySectionTitle =
    effectiveKind === 'spcc_plan'
      ? 'SPCC Plans'
      : effectiveKind === 'spcc_inspection'
        ? 'Inspections'
        : 'Surveys';

  const inspectionSummary = effectiveKind === 'spcc_inspection'
    ? inspectionSummaryFor?.(selectedUnit.facility.id)
    : undefined;

  const primaryActionLabel =
    effectiveKind === 'ldar'
      ? 'Log Survey'
      : effectiveKind === 'spcc_plan'
        ? 'Plan Details'
        : inspectionSummary
          ? (inspectionSummary.hasDraft ? 'Continue Inspection' : 'Add Inspection')
          : 'Inspect';

  const pathPdfUrl =
    selectedUnit.facility.ldar_observation_path_data?.annotated_pdf_url ||
    selectedUnit.facility.ldar_site_plan_url ||
    null;

  const routeInfo = routeDayByFacilityId.get(selectedUnit.facility.id);

  return (
    <>
      {/* 1. Top Navigation Bar */}
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-gray-100 dark:border-gray-800 shrink-0">
        {group.units.length > 1 ? (
          <button
            type="button"
            onClick={onBackToList}
            className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline min-h-8 inline-flex items-center"
          >
            ← View facilities at this location
          </button>
        ) : (
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
            Facility Focus
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close location drawer"
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-white dark:hover:bg-gray-800 transition-colors shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* 2. Identity & Coordinates Header */}
      <div className="px-4 pt-3 pb-2.5 border-b border-gray-100 dark:border-gray-800 shrink-0">
        <div className="flex items-start justify-between gap-2">
          <h2 className="text-base font-bold text-gray-900 dark:text-white leading-snug break-words">
            {selectedUnit.name}
          </h2>
          <button
            type="button"
            title="Open full facility details"
            aria-label="Open full facility details"
            onClick={() =>
              onOpenFullDetails(
                selectedUnit.facility,
                selectedUnit.kind === 'ldar_sub_facility' ? 'inventory' : undefined,
              )
            }
            className="inline-flex items-center justify-center w-7 h-7 rounded-md text-gray-500 hover:text-blue-600 hover:bg-blue-50 dark:text-gray-400 dark:hover:text-blue-400 dark:hover:bg-gray-800 transition-colors shrink-0"
          >
            <ExternalLink className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-gray-600 dark:text-gray-300 mt-1">
          <span className="inline-flex items-center gap-1">
            <MapPin className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 shrink-0" aria-hidden="true" />
            <span>{resolveFacilityRegionLabel(selectedUnit.facility, 'region_basin')}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <Building2 className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 shrink-0" aria-hidden="true" />
            <span>{selectedUnit.unitType}</span>
          </span>
          {selectedUnit.isPrimaryParent && group.subUnitCount > 0 && (
            <span className="text-gray-500 dark:text-gray-400 font-medium">
              {group.subUnitCount} Mapped Sub-Facilit{group.subUnitCount === 1 ? 'y' : 'ies'}
            </span>
          )}
        </div>

        <div className="mt-1.5 flex items-center gap-2 flex-wrap">
          <span className="font-mono text-[11px] text-gray-600 dark:text-gray-300">
            {formatCardinalCoords(selectedUnit.latitude, selectedUnit.longitude)}
          </span>
          <button
            type="button"
            onClick={() => onCopyCoords(selectedUnit.latitude, selectedUnit.longitude)}
            aria-label="Copy coordinates"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-gray-500 hover:text-gray-800 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-gray-200 dark:hover:bg-gray-800 transition-colors"
          >
            {copiedCoords ? (
              <>
                <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Copied</span>
              </>
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
          </button>

          {selectedUnit.kind === 'ldar_sub_facility' &&
            selectedUnit.subFacility &&
            onStartPlaceSubFacilityPin && (
              placingPinForSubFacilityId === selectedUnit.subFacility.id ? (
                <div className="inline-flex items-center gap-1.5">
                  <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                    Click pad on map to set pin
                  </span>
                  {onCancelPlaceSubFacilityPin && (
                    <button
                      type="button"
                      onClick={onCancelPlaceSubFacilityPin}
                      className="text-[11px] font-semibold text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:underline"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    onStartPlaceSubFacilityPin(selectedUnit.facility, selectedUnit.subFacility!.id)
                  }
                  className="text-[11px] font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                >
                  {selectedUnit.hasExplicitCoords ? 'Move Pad Pin' : 'Place Pin on Pad'}
                </button>
              )
            )}
        </div>
      </div>

      {/* 3. Scrollable Compliance Sections */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {/* Section A — Regulations */}
        {(regulations.length > 0 || effectiveKind === 'ldar') && (
          <section className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700/80 dark:bg-gray-800/60">
            <div className="flex items-center justify-between gap-2 mb-2">
              <h3 className="text-xs font-bold text-gray-900 dark:text-white">Regulations</h3>
              <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                {regulations.length} Applied
              </span>
            </div>
            {regulations.length === 0 ? (
              <p className="text-xs text-gray-400 dark:text-gray-500 italic">
                No regulations assigned
              </p>
            ) : (
              <ul className="space-y-1">
                {regulations.map((reg, idx) => (
                  <li
                    key={`${reg.code}-${idx}`}
                    className="text-xs text-gray-700 dark:text-gray-200 leading-snug"
                  >
                    <span className="font-semibold text-gray-900 dark:text-white">{reg.code}</span>
                    {' — '}
                    <span className="text-gray-600 dark:text-gray-300">{reg.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Section B — Surveys / Compliance Schedule */}
        <section className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700/80 dark:bg-gray-800/60">
          <div className="flex items-center justify-between gap-2 mb-2">
            <h3 className="text-xs font-bold text-gray-900 dark:text-white">
              {surveySectionTitle}
            </h3>
            <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
              {urgentOrDueCount} Due
            </span>
          </div>
          {surveyList.length === 0 ? (
            <p className="text-xs text-gray-400 dark:text-gray-500 italic">
              No scheduled items
            </p>
          ) : (
            <div className="divide-y divide-gray-200/70 dark:divide-gray-700/60">
              {surveyList.map(item => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-gray-800 dark:text-gray-100 truncate">
                      {item.title}
                    </div>
                    <div className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                      {item.windowLabel || item.subtitle}
                    </div>
                  </div>
                  <span
                    style={getBucketPillStyle(item.bucket)}
                    className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap shrink-0 bg-[var(--badge-bg)] text-[var(--badge-text)] dark:bg-[var(--dark-badge-bg)] dark:text-[var(--dark-badge-text)]"
                  >
                    {item.countdownLabel}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section C — Leaks */}
        {(effectiveKind === 'ldar' || leakList.length > 0) && (
          <section className="rounded-lg border border-gray-200 bg-gray-50/70 p-3 dark:border-gray-700/80 dark:bg-gray-800/60">
            <div className="flex items-center justify-between gap-2 mb-2">
              <h3 className="text-xs font-bold text-gray-900 dark:text-white">Leaks</h3>
              <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                {leakList.length} Pending Action
              </span>
            </div>
            {leakList.length === 0 ? (
              <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                0 open leaks
              </p>
            ) : (
              <div className="divide-y divide-gray-200/70 dark:divide-gray-700/60">
                {leakList.map(item => {
                  const content = (
                    <>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-blue-600 dark:text-blue-400 truncate">
                          {item.title}
                        </div>
                        <div className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                          {item.subtitle}
                        </div>
                      </div>
                      <span
                        style={getBucketPillStyle(item.bucket)}
                        className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap shrink-0 bg-[var(--badge-bg)] text-[var(--badge-text)] dark:bg-[var(--dark-badge-bg)] dark:text-[var(--dark-badge-text)]"
                      >
                        {item.countdownLabel}
                      </span>
                    </>
                  );

                  if (item.leakId && onOpenLeakItem) {
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onOpenLeakItem(selectedUnit.facility, item.leakId!)}
                        className="w-full min-h-10 flex items-center justify-between gap-2 py-1.5 text-left rounded-md hover:bg-gray-100/80 dark:hover:bg-gray-700/50 px-1.5 -mx-1.5 transition-colors"
                      >
                        {content}
                      </button>
                    );
                  }

                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                    >
                      {content}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {/* 4. Survey-Route Exclusive Action Footer */}
      <div className="shrink-0 border-t border-gray-200 bg-gray-50/90 px-3.5 py-2.5 dark:border-gray-800 dark:bg-gray-900/90">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onLogSurveyOrInspect(selectedUnit.facility, subFacilityNameForAction)}
            className="min-h-9 inline-flex items-center justify-center rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors"
          >
            {primaryActionLabel}
          </button>

          {inspectionSummary && inspectionSummary.count > 0 && onViewInspectionHistory && (
            <button
              type="button"
              onClick={() => onViewInspectionHistory(selectedUnit.facility)}
              className="min-h-9 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-2.5 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 transition-colors"
            >
              Inspection History ({inspectionSummary.count})
            </button>
          )}

          {canAccessLdar && (effectiveKind === 'ldar' || effectiveKind === 'all') && onLogNewLeak && (
            <button
              type="button"
              onClick={() => onLogNewLeak(selectedUnit.facility, subFacilityNameForAction)}
              className="min-h-9 inline-flex items-center justify-center rounded-lg bg-rose-600 px-2.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
            >
              + Leak
            </button>
          )}

          <button
            type="button"
            onClick={() =>
              onNavigate(selectedUnit.latitude, selectedUnit.longitude, selectedUnit.name)
            }
            className="min-h-9 inline-flex items-center justify-center gap-1 rounded-lg bg-blue-600 px-2.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition-colors"
          >
            <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Navigate</span>
          </button>

          {pathPdfUrl && (
            <a
              href={pathPdfUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-9 inline-flex items-center justify-center gap-1 rounded-lg bg-purple-600 px-2.5 py-2 text-xs font-semibold text-white hover:bg-purple-500 transition-colors"
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Path PDF</span>
            </a>
          )}

          {routeInfo ? (
            onReassignToDay && availableRouteDays && availableRouteDays.length > 0 && routeInfo.routeFacilityIndex !== undefined ? (
              <button
                type="button"
                onClick={() => setShowDayPicker(prev => !prev)}
                className="min-h-9 inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold text-white shadow-sm hover:opacity-90 transition-opacity"
                style={{ backgroundColor: routeInfo.color }}
                title="Click to move stop to another day"
              >
                <Route className="w-3.5 h-3.5" aria-hidden="true" />
                <span>
                  Day {routeInfo.day} · #{routeInfo.stopIndex} ▾
                </span>
              </button>
            ) : (
              <span
                className="min-h-9 inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold text-white shadow-sm"
                style={{ backgroundColor: routeInfo.color }}
              >
                <Route className="w-3.5 h-3.5" aria-hidden="true" />
                <span>
                  Day {routeInfo.day} · #{routeInfo.stopIndex}
                </span>
              </span>
            )
          ) : (
            onAddToRoute && (
              <button
                type="button"
                onClick={() => void addToRoute()}
                disabled={routeActionsDisabled}
                title={isRouteEditing ? 'Your last route change is still saving' : undefined}
                className="min-h-9 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-2.5 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isAdding ? 'Adding…' : '+ Add to Route'}
              </button>
            )
          )}
        </div>
        {showDayPicker && routeInfo && routeInfo.routeFacilityIndex !== undefined && onReassignToDay && availableRouteDays && (
          <div className="mt-2 pt-2 border-t border-gray-200 dark:border-gray-800 flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400 mr-1">
              Move to:
            </span>
            {availableRouteDays.map(d => (
              <button
                key={d.day}
                type="button"
                disabled={d.day === routeInfo.day || routeActionsDisabled}
                onClick={() => void moveToDay(routeInfo.day, routeInfo.routeFacilityIndex!, d.day)}
                className={`rounded px-2 py-1 text-[11px] font-bold text-white transition-transform ${
                  d.day === routeInfo.day
                    ? 'opacity-50 cursor-default ring-2 ring-gray-900 dark:ring-white'
                    : routeActionsDisabled ? 'opacity-50 cursor-not-allowed' : 'hover:scale-105'
                }`}
                style={{ backgroundColor: d.color }}
              >
                D{d.day} ({d.count})
              </button>
            ))}
            {(() => {
              const newDay = nextRouteDayNumber ?? Math.max(0, ...availableRouteDays.map(d => d.day)) + 1;
              return (
                <button
                  type="button"
                  disabled={routeActionsDisabled}
                  onClick={() => void moveToDay(routeInfo.day, routeInfo.routeFacilityIndex!, newDay)}
                  className="rounded border border-dashed border-gray-400 dark:border-gray-500 px-2 py-1 text-[11px] font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  + D{newDay}
                </button>
              );
            })()}
          </div>
        )}
      </div>
    </>
  );
}

export default MapLocationDrawer;
