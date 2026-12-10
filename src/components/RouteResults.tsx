import { useState, useEffect, useRef, useMemo } from 'react';
import ModalPortal from './ModalPortal';
import { Clock, TrendingUp, MapPin, Navigation, RefreshCw, CheckCircle, FileText, AlertCircle, ChevronDown, ChevronUp, Undo2, Route, Info, Home, Pencil, Download, Save, FolderOpen, Plus, X as XIcon, CheckSquare, Square, ClipboardList, FileCheck, Settings, Camera, Trash2, CalendarClock, Wind, Flame } from 'lucide-react';
import ExportSurveys from './ExportSurveys';
import { OptimizationResult, FacilityWithIndex, calculateDayRoute, rebuildDayRoute, recalculateRouteTimes, endsAfterDeadline, lastDepartureMinutes, deadlineMinutes } from '../services/routeOptimizer';
import { fetchAllPages } from '../lib/fetchAllPages';
import { getRouteDayColor } from '../utils/routeDayColors';
import { formatTimeTo12Hour } from '../utils/timeFormat';
import { getSunTimes, getDefaultReturnByTime, minutesTo12Hour, getSeasonLabel } from '../utils/sunset';
import { UserSettings, Facility, Inspection, RoutePlan, RouteVisitEvent, PlanRouteRunStop, ResetRouteStatusScope, supabase } from '../lib/supabase';
import FacilityDetailModal from './FacilityDetailModal';
import SPCCPlanDetailModal from './SPCCPlanDetailModal';
import LDARFacilityDetailModal from './LDARFacilityDetailModal';
import { isFacilityInspectionCurrent, isInspectionValid, getFacilityInspectionExpiry } from '../utils/inspectionUtils';
import { getSPCCPlanStatus, facilityNeedsSPCCPlan } from '../utils/spccStatus';
import PhotosTakenStatusBadge from './PhotosTakenStatusBadge';
import VisitActionsPopover from './VisitActionsPopover';
import { parseLocalDate, getAccountTimeZone, instantToZonedParts } from '../utils/dateUtils';
import SPCCStatusBadge from './SPCCStatusBadge';
import ExportRoutes from './ExportRoutes';
import SavedRoutesManager from './SavedRoutesManager';
import { calculateDistanceMatrix } from '../services/osrm';
import { getCoords } from '../utils/coordinates';
import ResetRouteStatusModal from './ResetRouteStatusModal';
import { getRouteStatusRenderModel } from '../utils/routeStatus';
import { useAuth } from '../contexts/AuthContext';
import { useAccount } from '../contexts/AccountContext';
import { facilityNeedsLdarAttention, getFacilityLdarCompliance } from '../utils/ldar';

// Last overrun-refit signature per saved plan, kept outside the component so
// a remount of the route list doesn't refit the same plan again.
const refitSignatureByPlan = new Map<string, string>();

interface RouteResultsProps {
  result: OptimizationResult;
  settings: UserSettings | null;
  facilities: Facility[];
  userId: string;
  teamNumber: number;
  onRefresh: () => void;
  accountId?: string;
  onFacilitiesUpdated?: () => void;
  isRefreshing?: boolean;
  showOnlySettings?: boolean;
  showOnlyRouteList?: boolean;
  homeBase?: any;
  onSaveCurrentRoute?: (name: string, mode: 'update' | 'new') => Promise<boolean | void> | void;
  onLoadRoute?: (route: RoutePlan) => Promise<boolean | void> | boolean | void;
  currentRouteId?: string;
  onRouteRenamed?: (routeId: string, name: string) => void;
  nextRouteDayNumber?: number;
  /** Name of the currently-loaded route, surfaced in the Save dialog
   *  to make the "Update <name>" choice concrete. */
  currentRouteName?: string;
  /** Stable number of stops that belong to the route. Map visibility must not
   *  change this value. */
  routeStopCount?: number;
  /** True when the route was built from an explicit facility selection. */
  routeScopeIsSubset?: boolean;
  /** Explicit route-membership replacement. Kept separate from marker
   *  visibility so showing markers can never silently rewrite a route. */
  onUseAllEligible?: (settings: UserSettings, facilitiesOverride?: Facility[]) => Promise<boolean | void> | boolean | void;
  onRegenerateAllEligible?: (settings: UserSettings, facilitiesOverride?: Facility[]) => Promise<boolean | void> | boolean | void;
  onConfigureHomeBase?: () => void;
  showRefreshOptions?: boolean;
  onShowRefreshOptions?: (show: boolean) => void;
  onUpdateResult?: (newResult: OptimizationResult) => void;
  onPersistRouteResult?: (newResult: OptimizationResult) => Promise<boolean>;
  onMoveFacility?: (facilityId: string, fromDay: number, toDay: number) => Promise<boolean>;
  onMoveFacilities?: (facilityKeys: string[], toDay: number) => Promise<boolean>;
  /** App resolves true when the stops were added and saved. Only `true` counts as success. */
  onAddFacilitiesToRoute?: (facilityIds: string[]) => boolean | void | Promise<boolean | void>;
  /** True while App has any whole-plan route write in flight (the route edit
   *  lock). Route-editing controls are disabled while it is set. */
  isRouteEditing?: boolean;
  /** Runs a whole-plan route edit under App's lock. Resolves undefined
   *  without running the task when another edit already holds the lock. */
  runRouteEdit?: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  /** Survey-mode-aware visit length for a facility (App's getVisitDuration). */
  visitDurationFor?: (facility: Facility) => number;
  completedVisibility?: {
    hideAllCompleted: boolean;
    hideInternallyCompleted: boolean;
    hideExternallyCompleted: boolean;
    hideValidPlans: boolean;
    hideExpiringPlans: boolean;
    hideCurrentLdar?: boolean;
  };
  onShowOnMap?: (latitude: number, longitude: number) => void;
  onApplyWithTimeRefresh?: () => Promise<void>;
  // Widened 2026-05-20: now accepts 'all' | 'spcc_inspection' | 'spcc_plan' | <UUID>
  // so custom survey types can be selected as route modes.
  surveyType?: string;
  onSurveyTypeChange?: (type: string) => void;
  /**
   * Normalized survey-type discriminator added 2026-05-23. Use this for
   * branching instead of string-comparing surveyType to the legacy enum
   * members — after the UUID-based refactor, the literal strings rarely
   * match. Falls back to enum-string equality when omitted, for backward
   * compat with callers that haven't been updated.
   */
  surveyTypeKind?: 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom';
  planRouteProgress?: {
    runId: string | null;
    stopsByFacilityId: Map<string, PlanRouteRunStop>;
    completedCount?: number;
    totalCount?: number;
    loading: boolean;
    savingFacilityId: string | null;
    schemaUnavailable: boolean;
    error?: string | null;
    setFacilityCompleted: (facilityId: string, completed: boolean) => Promise<boolean>;
    isOnline?: boolean;
    resetting?: boolean;
    resetRouteStatus?: (scope: ResetRouteStatusScope, requestId: string) => Promise<unknown>;
    inspectionStopsByFacilityId?: Map<string, PlanRouteRunStop>;
    ldarStopsByFacilityId?: Map<string, PlanRouteRunStop>;
    inspectionRunInitialized?: boolean;
    planRunInitialized?: boolean;
    ldarRunInitialized?: boolean;
    completeInspectionStop?: (
      facilityId: string,
      source: 'inspection' | 'manual_internal' | 'manual_external',
      sourceRecordId: string,
    ) => Promise<boolean>;
    completeLdarStop?: (facilityId: string, surveyId: string) => Promise<boolean>;
    recordManualInspectionCompletion?: (facilityId: string, completionType: 'internal' | 'external') => Promise<boolean>;
  };
}

// Survey type for route planning filtering.
// String to allow either the legacy SPCC enum members OR a survey_types.id UUID.
type SurveyType = string;

/** "Xh Ym" for a minute count. Rounds the total once, then splits, so 90
 *  reads "1h 30m" (not "2h 30m") and 119.6 reads "2h 0m" (not "1h 60m"). */
const formatHoursMinutes = (minutes: number): string => {
  const total = Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : 0;
  return `${Math.floor(total / 60)}h ${total % 60}m`;
};

export default function RouteResults({ result, settings, facilities, userId, teamNumber, onRefresh, accountId, onFacilitiesUpdated, isRefreshing, showOnlySettings = false, showOnlyRouteList = false, homeBase, onSaveCurrentRoute, onLoadRoute, currentRouteId, onRouteRenamed, currentRouteName, nextRouteDayNumber, routeStopCount, routeScopeIsSubset = false, onUseAllEligible, onRegenerateAllEligible, onConfigureHomeBase, showRefreshOptions: externalShowRefreshOptions, onShowRefreshOptions, onUpdateResult, onPersistRouteResult, onMoveFacility, onMoveFacilities, onAddFacilitiesToRoute, isRouteEditing = false, runRouteEdit, visitDurationFor, completedVisibility = { hideAllCompleted: false, hideInternallyCompleted: false, hideExternallyCompleted: false, hideValidPlans: false, hideExpiringPlans: false }, onShowOnMap, onApplyWithTimeRefresh, surveyType: externalSurveyType, onSurveyTypeChange, surveyTypeKind: externalSurveyTypeKind, planRouteProgress }: RouteResultsProps) {
  const { supabaseUser } = useAuth();
  const { canAccessMode } = useAccount();
  const canAccessLdarMode = canAccessMode('ldar');
  const [inspections, setInspections] = useState<Map<string, Inspection>>(new Map());
  const [routeVisitEvents, setRouteVisitEvents] = useState<RouteVisitEvent[]>([]);
  const [selectedFacility, setSelectedFacility] = useState<Facility | null>(null);
  const [spccPlanDetailFacility, setSpccPlanDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailFacility, setLdarDetailFacility] = useState<Facility | null>(null);
  const [forcedTab, setForcedTab] = useState<'general' | 'inspections' | 'documents' | 'ldar' | 'spcc' | null>(null);
  const [internalShowRefreshOptions, setInternalShowRefreshOptions] = useState(false);
  const [internalSurveyType, setInternalSurveyType] = useState<SurveyType>('all');
  const surveyType = externalSurveyType !== undefined ? externalSurveyType : internalSurveyType;
  const setSurveyType = (type: SurveyType) => {
    if (onSurveyTypeChange) {
      onSurveyTypeChange(type);
    } else {
      setInternalSurveyType(type);
    }
  };
  // See the surveyTypeKind prop docs above. Prefer the parent-supplied kind
  // (it knows about UUIDs via the dbSurveyTypes lookup); otherwise fall back
  // to the legacy enum-string check.
  const effectiveKind: 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom' =
    externalSurveyTypeKind ??
    (surveyType === 'spcc_plan'
      ? 'spcc_plan'
      : surveyType === 'spcc_inspection'
        ? 'spcc_inspection'
        : surveyType === 'ldar'
          ? 'ldar'
          : 'all');
  const nextAvailableRouteDay = nextRouteDayNumber
    ?? Math.max(0, ...result.routes.map(route => route.day)) + 1;
  const persistEditedResult = async (newResult: OptimizationResult): Promise<boolean> => {
    if (onPersistRouteResult) return onPersistRouteResult(newResult);
    if (onUpdateResult) {
      onUpdateResult(newResult);
      return true;
    }
    return false;
  };
  // The latest plan, for async flows. A flow that awaits OSRM or a save must
  // not keep working from the plan its click handler closed over — another
  // edit may have landed meanwhile.
  const resultRef = useRef(result);
  resultRef.current = result;
  // Local whole-plan flows (Add/Delete Day, start-time Apply, deadline
  // Clear) that aren't covered by isRefitting / isReoptimizing /
  // isApplyingVisitDays. A ref so two taps in one frame can't both start.
  const localEditRef = useRef(false);
  const [localEditBusy, setLocalEditBusy] = useState(false);
  /** Run a flow that saves the whole plan under App's route-edit lock.
   *  Resolves undefined when the lock is held (App tells the user). Never
   *  call onMoveFacility / onMoveFacilities / onAddFacilitiesToRoute in
   *  here: those take the lock themselves and would be refused. */
  const runEdit = async <T,>(task: () => Promise<T>): Promise<T | undefined> =>
    runRouteEdit ? runRouteEdit(task) : task();
  /** runEdit + a local in-flight flag for flows that have no spinner of their own. */
  const runLocalEdit = async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
    if (localEditRef.current) return undefined;
    localEditRef.current = true;
    setLocalEditBusy(true);
    try {
      return await runEdit(task);
    } finally {
      localEditRef.current = false;
      setLocalEditBusy(false);
    }
  };
  /** Visit length a re-clock should use: the survey mode's duration when App
   *  supplies it, else the facility row / account default as before. */
  const visitMinutesFor = (facility: Facility): number =>
    (visitDurationFor ? visitDurationFor(facility) : 0)
    || facility.visit_duration_minutes
    || settings?.default_visit_duration_minutes
    || 30;

  const showRefreshOptions = externalShowRefreshOptions !== undefined ? externalShowRefreshOptions : internalShowRefreshOptions;
  const setShowRefreshOptions = onShowRefreshOptions || setInternalShowRefreshOptions;
  const [excludedCount, setExcludedCount] = useState(0);
  const [removedFacilities, setRemovedFacilities] = useState<Facility[]>([]);
  const [removedCollapsed, setRemovedCollapsed] = useState(true);
  const [collapsedDays, setCollapsedDays] = useState<Set<number>>(() => {
    // Initialize with all days collapsed
    const allDays = new Set<number>();
    result.routes.forEach(route => allDays.add(route.day));
    return allDays;
  });
  const [completedCollapsed, setCompletedCollapsed] = useState(true);
  const [tempSettings, setTempSettings] = useState<UserSettings | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showRouteActionsMenu, setShowRouteActionsMenu] = useState(false);
  const [routeScopeChoice, setRouteScopeChoice] = useState<'current' | 'all'>('current');
  const [showResetRouteStatus, setShowResetRouteStatus] = useState(false);
  const [resetSuccessMessage, setResetSuccessMessage] = useState('');
  const routeActionsRef = useRef<HTMLDivElement>(null);
  const refreshDialogRef = useRef<HTMLDivElement>(null);
  const refreshDialogTriggerRef = useRef<HTMLButtonElement>(null);
  const [showExportPopup, setShowExportPopup] = useState(false);
  const [showSaveRoutePopup, setShowSaveRoutePopup] = useState(false);
  const [showLoadRoutePopup, setShowLoadRoutePopup] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [showExportSurveysPopup, setShowExportSurveysPopup] = useState(false);
  const [selectedFacilityIds] = useState<Set<string>>(new Set());
  const [listSelectionMode, setListSelectionMode] = useState(false);
  const [selectedFacilityNames, setSelectedFacilityNames] = useState<Set<string>>(new Set());
  const [bulkReassignTargetDay, setBulkReassignTargetDay] = useState<number>(1);
  // What the bulk-move select shows and Apply sends: the chosen day while it
  // is still one of this view's days (or the new-day option), otherwise the
  // first day listed. A team view whose days start at 4 must not silently
  // send Day 1, and a day that vanished after a renumber must not linger.
  const effectiveBulkTargetDay = (
    result.routes.some(route => route.day === bulkReassignTargetDay)
    || bulkReassignTargetDay === nextAvailableRouteDay
  )
    ? bulkReassignTargetDay
    : (result.routes[0]?.day ?? nextAvailableRouteDay);
  const [draggedFacility, setDraggedFacility] = useState<{
    facilityId?: string;
    facilityName: string;
    fromDay: number;
  } | null>(null);
  const [pendingReoptimize, setPendingReoptimize] = useState(false);
  const [isReoptimizing, setIsReoptimizing] = useState(false);
  // Guards the "Apply to Day Lists" action in the Visit Route Summary — it
  // writes every facility's day_assignment and rebuilds the whole plan, so a
  // double-click must not start a second pass over half-written state.
  const [isApplyingVisitDays, setIsApplyingVisitDays] = useState(false);
  // Day moves the user has requested (popover / drag-drop / bulk reassign)
  // that the next re-optimize pass must honor. handleReoptimizeDays groups
  // facilities from the CURRENTLY DISPLAYED result.routes — not the DB —
  // so without this the DB write lands but the on-screen lists never change.
  const pendingDayMovesRef = useRef<Array<{ facilityId?: string; facilityName: string; targetDay: number }>>([]);
  // Names of facilities that just landed on a new day — drives a brief
  // highlight so the user sees where the row went instead of a silent redraw.
  const [recentlyMovedNames, setRecentlyMovedNames] = useState<Set<string>>(new Set());
  const recentlyMovedTimerRef = useRef<number | null>(null);

  const flashMovedFacilities = (names: string[]) => {
    if (names.length === 0) return;
    setRecentlyMovedNames(new Set(names));
    if (recentlyMovedTimerRef.current) window.clearTimeout(recentlyMovedTimerRef.current);
    recentlyMovedTimerRef.current = window.setTimeout(() => {
      setRecentlyMovedNames(new Set());
      recentlyMovedTimerRef.current = null;
    }, 2500);
  };

  // Per-day start times. Each day's saved route.startTime is the source of
  // truth (it is what plan_data stores and every other device loads), so it
  // is read straight off the plan (getDayStartTime) instead of a session-only
  // map that went stale on remount, reload, route load and day renumbering.
  const [showStartTimeModal, setShowStartTimeModal] = useState(false);
  const [tempDayStartTimes, setTempDayStartTimes] = useState<Record<number, string>>({});

  // Per-day "leave for home base by" deadlines, set from the Home Base row
  // inside a day: the latest the crew may leave the last site. The day keeps
  // its start time; the deadline caps how much work fits in it and the plan
  // re-packs around that — see refitDeadlines below. Stored on each route
  // (route.returnBy) in plan_data, so it survives remounts and reloads and
  // follows its day when days are deleted or renumbered.
  const returnByTimesOf = (routes: OptimizationResult['routes']): Record<number, string> => {
    const out: Record<number, string> = {};
    routes.forEach(route => {
      if (route.returnBy) out[route.day] = route.returnBy;
    });
    return out;
  };
  const dayReturnByTimes = useMemo(() => returnByTimesOf(result.routes), [result]);
  const [returnByModalDay, setReturnByModalDay] = useState<number | null>(null);
  const [tempReturnByTime, setTempReturnByTime] = useState<string>('');

  const timeToMinutesLocal = (time: string): number => {
    const [hours, mins] = (time || '00:00').split(':').map(Number);
    return (hours || 0) * 60 + (mins || 0);
  };

  type DayRoute = OptimizationResult['routes'][number];

  /**
   * Re-clock one day from a new departure time, keeping its stop order and
   * legs. Used by the Day Start Times Apply and the elapsed-time readout.
   *
   * Goes through recalculateRouteTimes — the same walk generation, load and
   * Refresh Times use — so the lunch break stays in the day. The hand-rolled
   * walk this replaced added only drive + visit minutes and silently dropped
   * lunch from every multi-stop day on Apply.
   *
   * ALWAYS recompute, even when newStartTime matches route.startTime, so a
   * route with stale segment times is refreshed on Apply.
   */
  const rescheduleRoute = (route: DayRoute, newStartTime: string): DayRoute => {
    // Empty placeholder day (from Add Day with nothing assigned yet) —
    // just stamp the new start time and bail; segments are empty.
    // (recalculateRouteTimes returns an empty day unchanged, which would
    // leave its end time on the old start.)
    if (!route.segments || route.segments.length === 0) {
      return { ...route, startTime: newStartTime, endTime: newStartTime, lastFacilityDepartureTime: newStartTime };
    }
    return recalculateRouteTimes({ ...route, startTime: newStartTime }, settings?.lunch_break_minutes || 0);
  };

  /**
   * Elapsed minutes from leaving home base to pulling back in, for the day as
   * currently sequenced (lunch included). Measured by re-clocking the chain
   * from midnight.
   */
  const getRouteElapsedMinutes = (route: DayRoute): number => {
    if (!route.segments || route.segments.length === 0) return 0;
    return timeToMinutesLocal(rescheduleRoute(route, '00:00').endTime);
  };

  /** The start time a day runs on: an explicit override, else the day's own
   *  saved start, else the account default. */
  const computeStartTime = (route: DayRoute, startTimes: Record<number, string>): string =>
    startTimes[route.day] || route.startTime || settings?.start_time || '08:00';

  /** A day's start time as the plan stores it (falls back to the account default). */
  const getDayStartTime = (day: number, routes: DayRoute[] = result?.routes ?? []): string =>
    routes.find(r => r.day === day)?.startTime || settings?.start_time || '08:00';

  /** Re-clock every day from the given per-day start times. Returns the
   *  re-clocked routes once saved (null on failure) so a follow-up refit
   *  works from them instead of the plan the click handler closed over. */
  const applyDayStartTimes = async (startTimes: Record<number, string>): Promise<DayRoute[] | null> => {
    const current = resultRef.current;
    if (!current) return null;

    const updatedRoutes = current.routes.map(route =>
      rescheduleRoute(route, computeStartTime(route, startTimes))
    );

    // Re-aggregate result-level totals so the summary cards above the day
    // list ("19h 23m total", drive time, etc.) also refresh. totalTime sums
    // each day's own total so lunch breaks are counted.
    const totalDriveTime = updatedRoutes.reduce((sum, r) => sum + (r.totalDriveTime || 0), 0);
    const totalVisitTime = updatedRoutes.reduce((sum, r) => sum + (r.totalVisitTime || 0), 0);
    const totalTime = updatedRoutes.reduce((sum, r) => sum + (r.totalTime || 0), 0);

    const saved = await persistEditedResult({
      ...current,
      routes: updatedRoutes,
      totalDriveTime,
      totalVisitTime,
      totalTime,
    });
    return saved ? updatedRoutes : null;
  };

  /** Save the plan with each day's cut-off set from `returnByTimes` (no
   *  re-pack). Used to clear a cut-off, and to record one on a day that has
   *  no sites yet. */
  const saveReturnByTimes = async (returnByTimes: Record<number, string>, baseRoutes?: DayRoute[]): Promise<boolean> => {
    const current = resultRef.current;
    if (!current) return false;
    const routes = baseRoutes ?? current.routes;
    let changed = false;
    const updatedRoutes = routes.map(route => {
      const next = returnByTimes[route.day] || null;
      if ((route.returnBy || null) === next) return route;
      changed = true;
      return { ...route, returnBy: next };
    });
    if (!changed) return true;
    return persistEditedResult({
      ...current,
      routes: updatedRoutes,
      totalDays: updatedRoutes.length,
      totalMiles: updatedRoutes.reduce((sum, r) => sum + (r.totalMiles || 0), 0),
      totalFacilities: updatedRoutes.reduce((sum, r) => sum + r.facilities.length, 0),
      totalDriveTime: updatedRoutes.reduce((sum, r) => sum + (r.totalDriveTime || 0), 0),
      totalVisitTime: updatedRoutes.reduce((sum, r) => sum + (r.totalVisitTime || 0), 0),
      totalTime: updatedRoutes.reduce((sum, r) => sum + (r.totalTime || 0), 0),
    });
  };

  /** Fingerprint of everything the overrun watcher reacts to. */
  const refitSignature = (routes: DayRoute[]) => JSON.stringify(
    routes.map(r => [r.day, r.startTime, r.returnBy || '', r.facilities.map(f => f.id || f.name)])
  );

  /** Drop one day's cut-off. It's saved on the plan, so this is a (small)
   *  route edit. The day keeps its sites until something re-packs it. */
  const clearDayReturnBy = async (day: number): Promise<boolean> => {
    if (routeEditBusy) {
      alert(ROUTE_BUSY_MESSAGE);
      return false;
    }
    const saved = await runLocalEdit(() => {
      const next = returnByTimesOf(resultRef.current.routes);
      delete next[day];
      return saveReturnByTimes(next);
    });
    return saved === true;
  };

  const openReturnByModal = (day: number) => {
    const route = result?.routes.find(r => r.day === day);
    setTempReturnByTime(
      dayReturnByTimes[day] || route?.lastFacilityDepartureTime || route?.endTime || settings?.return_by_time || '17:00'
    );
    setReturnByModalDay(day);
  };

  // ── "Be back by" refit ─────────────────────────────────────────────────────
  //
  // A per-day deadline — "leave the last site for home base by HH:MM" — is a
  // CAPACITY constraint, not a clock shift: the day keeps the start time the
  // user set and the PLAN re-packs around it. It bites on the last facility's
  // departure (when the crew is done in the field), not on the home arrival,
  // so the drive home can run past it.
  //
  //   • a day with room left pulls the nearest sites forward out of later days
  //   • a day that would run past its deadline pushes the excess back
  //   • every following day is rebuilt from what's left, so the whole plan
  //     shifts toward day one, and days that end up with no sites are deleted
  //     (the rest renumber to stay contiguous)
  //
  // A day WITHOUT its own deadline is capped at the number of sites it already
  // has, so backfilling cascades one day at a time instead of a single
  // unconstrained day swallowing the entire plan. Days beyond the end of the
  // plan (only reached when sites are being pushed back) are uncapped.
  const [isRefitting, setIsRefitting] = useState(false);
  // Read by runRefit's re-entry guard; the state above only drives the UI and
  // is stale inside a closure.
  const refittingRef = useRef(false);
  // Plan+deadline fingerprint of the last automatic refit. Stops the passive
  // overrun watcher below from retrying forever on a deadline that simply
  // can't be met (a single site that already blows past it).
  const lastRefitSignatureRef = useRef<string>('');

  /** The live facility row behind a route entry, falling back to the route's
   *  own copy if the facility is not in this view's list — deleted, sold, or
   *  on another team (same rule as Refresh Times: never silently drop a site
   *  from the plan). The copy keeps the stop's real id so the save can still
   *  match it; only an id-less legacy stop gets a placeholder. */
  const resolveRouteFacility = (rf: DayRoute['facilities'][number]): Facility =>
    facilities.find(f => rf.id ? f.id === rf.id : f.name === rf.name) ?? ({
      id: rf.id || `route-only-${rf.name}`,
      name: rf.name,
      latitude: rf.latitude,
      longitude: rf.longitude,
      visit_duration_minutes: rf.visitDuration,
    } as unknown as Facility);

  const refitDeadlines = async (
    returnByTimes: Record<number, string>,
    baseRoutes?: DayRoute[],
    // fillAll: driven by the account-wide "Return to Home Base By" setting
    // instead of a per-day cut-off. Every day is treated as open capacity
    // (not just days with their own override) and repacking starts at day
    // 1, so a thin early day pulls sites forward from wherever in the plan
    // has slack before the shared arrival deadline — that's the whole
    // point of the account-wide field, vs. a per-day cut-off which only
    // ever reshuffles the days at and after the one the user flagged.
    fillAll = false,
    // Explicit per-day starts (the Day Start Times Apply passes what it just
    // saved). Otherwise each day keeps the start its route carries.
    startTimes?: Record<number, string>,
  ): Promise<boolean> => {
    const routes = (baseRoutes ?? resultRef.current?.routes ?? []).slice().sort((a, b) => a.day - b.day);
    if (!settings || !homeBase || !onUpdateResult || routes.length === 0) return false;

    const deadlineDays = Object.keys(returnByTimes)
      .map(Number)
      .filter(day => returnByTimes[day]);
    if (fillAll) {
      if (!settings.return_by_time) return false;
    } else if (deadlineDays.length === 0) {
      return false;
    }

    // Everything before the first constrained day is left exactly as it is —
    // a deadline on day 3 must not reshuffle days 1 and 2. The account-wide
    // fill has no "day the user flagged" to anchor on, so it starts at day 1.
    const firstDay = fillAll ? (routes[0]?.day ?? 1) : Math.min(...deadlineDays);
    const untouched = routes.filter(r => r.day < firstDay);
    const repackDays = routes.filter(r => r.day >= firstDay);
    if (repackDays.length === 0) return false;

    // Pool = every site from firstDay onward, in plan order. Day order is what
    // makes this a conveyor: the sites nearest the front are the ones that get
    // pulled forward first.
    const seenIds = new Set<string>();
    const pool: Facility[] = [];
    const originalCounts = new Map<number, number>();
    for (const route of repackDays) {
      let count = 0;
      for (const rf of route.facilities) {
        const item = resolveRouteFacility(rf);
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        pool.push(item);
        count++;
      }
      originalCounts.set(route.day, count);
    }
    if (pool.length === 0) {
      // Nothing to move (e.g. a cut-off set on a day with no sites yet) —
      // record it so it applies the moment the day has work in it.
      return saveReturnByTimes(returnByTimes, routes);
    }

    // One matrix for home base + the whole pool; index 0 is home base.
    const distanceMatrix = await calculateDistanceMatrix([
      { latitude: Number(homeBase.latitude), longitude: Number(homeBase.longitude) },
      ...pool.map(f => ({ latitude: Number(f.latitude), longitude: Number(f.longitude) })),
    ]);

    const calcFacilities = pool.map((f, idx) => ({
      // An id-less legacy stop keeps no id, so the save can match it by name.
      id: f.id.startsWith('route-only-') ? undefined : f.id,
      index: idx + 1,
      name: f.name,
      latitude: Number(f.latitude),
      longitude: Number(f.longitude),
      visitDuration: visitMinutesFor(f),
    }));
    // Stops that aren't in this view's facility list (sold, another team's)
    // get an index above every index in use, so they can never share one with
    // a live stop on the same day.
    const unresolvedIndexBase = Math.max(
      facilities.length,
      ...untouched.flatMap(route => route.facilities.map(stop => stop.index || 0)),
    );
    const stableIndexByLocal = new Map(
      calcFacilities.map(calcFacility => {
        const recordIndex = calcFacility.id
          ? facilities.findIndex(facility => facility.id === calcFacility.id)
          : -1;
        return [calcFacility.index, recordIndex >= 0 ? recordIndex + 1 : unresolvedIndexBase + calcFacility.index];
      }),
    );
    const restoreStableRouteIndexes = (route: DayRoute): DayRoute => ({
      ...route,
      facilities: route.facilities.map(routeFacility => ({
        ...routeFacility,
        index: stableIndexByLocal.get(routeFacility.index) ?? routeFacility.index,
      })),
      sequence: route.sequence.map(index => stableIndexByLocal.get(index) ?? index),
    });
    const durations = distanceMatrix.durations;

    const lunchBreak = settings.lunch_break_minutes || 0;
    const maxFacilities = settings.use_facilities_constraint ? (settings.max_facilities_per_day || 0) : 0;
    const maxHours = settings.use_hours_constraint ? (settings.max_hours_per_day || 0) : 0;
    const maxDrive = settings.max_drive_time_minutes || 0;

    /** Cheapest place to bolt `cand` onto `seq`, in added minutes. */
    const insertionCost = (seq: number[], cand: number) => {
      const visit = calcFacilities[cand - 1]?.visitDuration || 0;
      if (seq.length === 0) {
        return { cost: (durations[0][cand] || 0) + (durations[cand][0] || 0) + visit, position: 0 };
      }
      const nodes = [0, ...seq, 0];
      let cost = Infinity;
      let position = 0;
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = nodes[i];
        const b = nodes[i + 1];
        const delta = (durations[a][cand] || 0) + (durations[cand][b] || 0) - (durations[a][b] || 0);
        if (delta < cost) {
          cost = delta;
          position = i;
        }
      }
      return { cost: cost + visit, position };
    };

    const remaining = calcFacilities.map(f => f.index);
    const lastOriginalDay = repackDays[repackDays.length - 1].day;
    const built: { slot: number; route: DayRoute }[] = [];
    let dayNum = firstDay;
    // Backstop: one iteration per site is already more days than any plan can
    // legitimately need.
    let guard = pool.length + repackDays.length + 5;

    while (remaining.length > 0 && guard-- > 0) {
      // The per-day deadline is "leave the last site for home base by" — the
      // moment the crew is done in the field. It replaces the account-wide
      // "Return to Home Base By" (which is a home-ARRIVAL deadline, return
      // drive included) for the days that have one; fillAll runs the arrival
      // deadline against every day since none of them have their own.
      const leaveByDeadline = returnByTimes[dayNum] || '';
      const arriveByDeadline = leaveByDeadline ? '' : (settings.return_by_time || '');
      // The slot's own start (from the routes this refit was handed, so a
      // just-applied start time is respected); a brand-new day past the end
      // gets the account default, like Add Day.
      const startTime = startTimes?.[dayNum]
        || routes.find(r => r.day === dayNum)?.startTime
        || settings.start_time
        || '08:00';
      // Days the user didn't put a deadline on hold their current size —
      // UNLESS this is the account-wide fill, where every day is meant to
      // grow toward the shared deadline.
      const softCap = (fillAll || leaveByDeadline) ? null : (originalCounts.get(dayNum) ?? null);

      let seq: number[] = [];

      while (remaining.length > 0) {
        if (softCap !== null && seq.length >= softCap) break;
        if (maxFacilities && seq.length >= maxFacilities) break;

        let bestCand = -1;
        let bestCost = Infinity;
        let bestPos = 0;
        for (const cand of remaining) {
          const { cost, position } = insertionCost(seq, cand);
          if (cost < bestCost) {
            bestCost = cost;
            bestCand = cand;
            bestPos = position;
          }
        }
        if (bestCand === -1) break;

        const trial = [...seq.slice(0, bestPos), bestCand, ...seq.slice(bestPos)];
        // Same builder every other path uses (order + clock + lunch break), so
        // the times this decides against are the times the day card shows.
        const trialRoute = rebuildDayRoute(calcFacilities, trial, distanceMatrix, 0, startTime, lunchBreak);
        // Unwrapped minutes, not the "HH:MM" strings: those wrap at midnight,
        // so a day ending "00:40" used to pass a "17:00" deadline.
        const fits = (!leaveByDeadline || lastDepartureMinutes(trialRoute) <= deadlineMinutes(leaveByDeadline))
          && !endsAfterDeadline(trialRoute, arriveByDeadline)
          && (!maxHours || trialRoute.totalTime / 60 <= maxHours)
          && (!maxDrive || trialRoute.totalDriveTime <= maxDrive);

        // A brand-new day past the end of the plan has to take at least one
        // site even when nothing "fits", or leftovers would never land
        // anywhere and this would spin.
        const forceFirst = seq.length === 0 && dayNum > lastOriginalDay;
        if (!fits && !forceFirst) break;

        seq = trial;
        remaining.splice(remaining.indexOf(bestCand), 1);
        if (!fits) break;
      }

      if (seq.length > 0) {
        const rebuiltRoute = rebuildDayRoute(
          calcFacilities,
          seq,
          distanceMatrix,
          0,
          startTime,
          lunchBreak,
        );
        built.push({
          slot: dayNum,
          // The cut-off rides on its day's route; a day that ends up empty
          // drops out and takes its cut-off with it.
          route: { ...restoreStableRouteIndexes(rebuiltRoute), day: dayNum, returnBy: returnByTimes[dayNum] || null },
        });
      }
      dayNum++;
    }

    if (remaining.length > 0) {
      // Bailing out whole: a partial plan would silently drop sites.
      console.warn('[RouteResults] Refit could not place every site', { left: remaining.length });
      alert(
        `Couldn't refit the plan — ${remaining.length} ${remaining.length === 1 ? 'site' : 'sites'} had nowhere to go. ` +
        `Try a later cut-off time, or loosen the max hours / max drive time limits.`
      );
      return false;
    }

    // Empty days drop out and the survivors renumber, so the plan always reads
    // Day 1..N with no gaps.
    const assignedDayNumbers = built.map((_, index) =>
      repackDays[index]?.day
      ?? nextAvailableRouteDay + (index - repackDays.length)
    );
    const finalRoutes: DayRoute[] = [
      ...untouched.map(route => ({ ...route, returnBy: returnByTimes[route.day] || null })),
      ...built.map((b, idx) => ({ ...b.route, day: assignedDayNumbers[idx] })),
    ];

    const totalMiles = finalRoutes.reduce((sum, r) => sum + (r.totalMiles || 0), 0);
    const totalDriveTime = finalRoutes.reduce((sum, r) => sum + (r.totalDriveTime || 0), 0);
    const totalVisitTime = finalRoutes.reduce((sum, r) => sum + (r.totalVisitTime || 0), 0);

    const saved = await persistEditedResult({
      routes: finalRoutes,
      totalDays: finalRoutes.length,
      totalMiles,
      totalFacilities: untouched.reduce((sum, r) => sum + r.facilities.length, 0) + pool.length,
      totalDriveTime,
      totalVisitTime,
      totalTime: finalRoutes.reduce((sum, r) => sum + (r.totalTime || 0), 0),
    });
    return saved;
  };

  /** refitDeadlines + spinner + the one place refit failures get reported.
   *  Does NOT take the route-edit lock: call it from inside a flow that
   *  already holds it (Refresh Times, start-time Apply), or use runRefit. */
  const runRefitUnlocked = async (
    returnByTimes: Record<number, string>,
    baseRoutes?: DayRoute[],
    fillAll = false,
    startTimes?: Record<number, string>,
  ) => {
    if (refittingRef.current) return false;
    refittingRef.current = true;
    setIsRefitting(true);
    try {
      return await refitDeadlines(returnByTimes, baseRoutes, fillAll, startTimes);
    } catch (err) {
      console.error('[RouteResults] Error refitting days to deadline:', err);
      alert(`Failed to refit the plan: ${err instanceof Error ? err.message : 'Unknown error'}`);
      return false;
    } finally {
      refittingRef.current = false;
      setIsRefitting(false);
    }
  };

  /** A refit as its own route edit (deadline modal Apply, overrun watcher).
   *  Resolves undefined when another route edit holds the lock. */
  const runRefit = (returnByTimes: Record<number, string>, baseRoutes?: DayRoute[], fillAll = false) =>
    runEdit(() => runRefitUnlocked(returnByTimes, baseRoutes, fillAll));

  /** Any whole-plan route write in flight, here or anywhere in App. Route
   *  editing controls are disabled while it is set. */
  const routeEditBusy = isRouteEditing || isRefitting || isReoptimizing || isApplyingVisitDays || localEditBusy;
  const ROUTE_BUSY_MESSAGE = 'Your last route change is still saving. Try again when it finishes.';

  // Passive guard: keep deadlines true when the result is rebuilt beneath us.
  // Apply & Refresh Times re-clocks every day from the account settings (new
  // visit durations, a new start time), which can push a day past a deadline
  // the user set. Overrun only — this never pulls extra work forward on its
  // own; that happens when the user applies a deadline or hits Refresh Times.
  // Cut-offs are saved on the plan, so this also runs when the list opens on
  // a plan that already overruns one. Only the route-list instance runs it
  // (the settings-only instance sees the unfiltered plan), never offline,
  // and never while a route edit is in flight.
  useEffect(() => {
    if (showOnlySettings) return;
    if (!result || !onUpdateResult || isRefitting || isRouteEditing) return;
    if (navigator.onLine === false) return;
    const overrunDays = result.routes.filter(route =>
      dayReturnByTimes[route.day] &&
      route.facilities.length > 0 &&
      // Same test the refit packs with (unrounded minutes). Comparing the
      // saved "HH:MM" text instead drifts by a few minutes and would refit a
      // day the refit itself had just judged to fit.
      lastDepartureMinutes(route) > deadlineMinutes(dayReturnByTimes[route.day])
    );
    if (overrunDays.length === 0) return;

    const signature = refitSignature(result.routes);
    const planKey = currentRouteId || '';
    if (signature === lastRefitSignatureRef.current) return;
    // Remembered across remounts too (fullscreen map, tab switches), so
    // reopening the list never refits and re-saves a plan it already refit.
    if (planKey && refitSignatureByPlan.get(planKey) === signature) return;
    lastRefitSignatureRef.current = signature;
    if (planKey) refitSignatureByPlan.set(planKey, signature);
    void runRefit(dayReturnByTimes).then(outcome => {
      // Refused because another edit took the lock first: forget the
      // signature so the overrun is retried once that edit finishes.
      if (outcome === undefined && lastRefitSignatureRef.current === signature) {
        lastRefitSignatureRef.current = '';
        if (planKey && refitSignatureByPlan.get(planKey) === signature) refitSignatureByPlan.delete(planKey);
      }
    });
  }, [result, dayReturnByTimes, isRefitting, isRouteEditing, currentRouteId]);

  // Request sequence numbers: a slower, older response must never overwrite
  // a newer one (and nothing is set after unmount).
  const visitsRequestSeqRef = useRef(0);
  const inspectionsRequestSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  useEffect(() => {
    loadInspections();
    setExcludedCount(facilities.filter(f => f.day_assignment === -1).length);
    checkRemovedFacilities();
  }, [facilities]);

  // Visit history is only read for stops on the current route, so it reloads
  // when the route's membership changes as well as when facilities change.
  const routeStopKey = useMemo(
    () => result.routes.map(route => route.facilities.map(f => f.id || `name:${f.name}`).join(',')).join('|'),
    [result],
  );
  useEffect(() => {
    loadRouteVisitEvents();
  }, [facilities, routeStopKey]);

  /** Keep `.in()` filters short enough for a URL on large accounts. */
  const ID_CHUNK_SIZE = 300;
  const chunkIds = (ids: string[]): string[][] => {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
    return chunks;
  };

  const loadRouteVisitEvents = async () => {
    if (navigator.onLine === false) return;
    const seq = ++visitsRequestSeqRef.current;
    const isCurrent = () => isMountedRef.current && seq === visitsRequestSeqRef.current;
    // Only the current route's stops: the summary is scoped to them anyway.
    // Legacy id-less stops resolve to their facility by name.
    const stopIds = new Set<string>();
    resultRef.current.routes.forEach(route => route.facilities.forEach(stop => {
      if (stop.id) {
        stopIds.add(stop.id);
        return;
      }
      const live = facilities.find(facility => facility.name === stop.name);
      if (live) stopIds.add(live.id);
    }));
    const facilityIds = Array.from(stopIds);
    if (facilityIds.length === 0) {
      if (isCurrent()) setRouteVisitEvents([]);
      return;
    }

    const rows: RouteVisitEvent[] = [];
    for (const ids of chunkIds(facilityIds)) {
      const { data, error } = await fetchAllPages<RouteVisitEvent>(() => supabase
        .from('route_visit_events')
        .select('id, facility_id, account_id, recorded_by, visited_at')
        .in('facility_id', ids)
        .order('visited_at', { ascending: true })
        .order('id', { ascending: true }));

      if (error) {
        // The migration may not be deployed yet; route results should remain usable.
        console.warn('[RouteResults] Route visit history unavailable:', (error as { message?: string })?.message ?? error);
        return;
      }
      rows.push(...(data ?? []));
    }
    if (isCurrent()) setRouteVisitEvents(rows);
  };

  // Auto re-optimize routes after facility day reassignment. Waits out an
  // in-flight run (isReoptimizing in the deps re-fires this when it clears)
  // so a move made mid-optimize isn't dropped on the floor.
  useEffect(() => {
    if (pendingReoptimize && settings && homeBase && accountId && !isReoptimizing) {
      setPendingReoptimize(false);
      handleReoptimizeDays();
    }
  }, [pendingReoptimize, facilities, isReoptimizing]);

  // Seasonally-aware "be home by" default. The old behaviour left this blank,
  // so the only thing ending the day was Max Hours Per Day — which is why an
  // 8 AM start always landed at ~4 PM whether it was June (sunset 9:06 PM) or
  // December (5:25 PM). Sunset at the home base on today's date is a much
  // better starting point; the user can still type over it in this modal.
  const seasonalReturnBy = (() => {
    if (!homeBase?.latitude || !homeBase?.longitude) return '';
    return getDefaultReturnByTime(
      Number(homeBase.latitude),
      Number(homeBase.longitude),
      settings?.sunset_offset_minutes ?? 0
    );
  })();
  const seasonalReturnByLabel = seasonalReturnBy
    ? minutesTo12Hour(
        getSunTimes(Number(homeBase!.latitude), Number(homeBase!.longitude)).sunsetMinutes +
        (settings?.sunset_offset_minutes ?? 0)
      )
    : '';

  useEffect(() => {
    if (showRefreshOptions && settings) {
      setRouteScopeChoice('current');
      setShowAdvanced(false);
      setTempSettings({
        ...settings,
        account_id: accountId,
        clustering_tightness: settings.clustering_tightness ?? 0.75,
        cluster_balance_weight: settings.cluster_balance_weight ?? 0.35,
        start_time: settings.start_time || '08:00',
        lunch_break_minutes: settings.lunch_break_minutes ?? 0,
        max_drive_time_minutes: settings.max_drive_time_minutes ?? 0,
        // Show exactly what is saved. Today's sunset is offered as a
        // one-tap suggestion in the dialog, never pre-filled: pre-filling
        // saved it on any Apply and froze that date's sunset for good.
        return_by_time: settings.return_by_time || '',
      });
    }
  }, [showRefreshOptions, settings, accountId]);

  useEffect(() => {
    if (!showRouteActionsMenu) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!routeActionsRef.current?.contains(event.target as Node)) {
        setShowRouteActionsMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowRouteActionsMenu(false);
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showRouteActionsMenu]);

  // Keep the canonical Update Route dialog keyboard-contained and return
  // focus to the toolbar trigger when it closes. The fullscreen-map entry
  // point may unmount before this dialog opens, so restoration is conditional.
  useEffect(() => {
    if (!showRefreshOptions) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const dialog = refreshDialogRef.current;
    const focusableSelector =
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href]';

    const focusFrame = window.requestAnimationFrame(() => {
      const firstFocusable = dialog?.querySelector<HTMLElement>(focusableSelector);
      firstFocusable?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowRefreshOptions(false);
        return;
      }
      if (event.key !== 'Tab' || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleKeyDown);
      const restoreTarget = previouslyFocused?.isConnected
        ? previouslyFocused
        : refreshDialogTriggerRef.current;
      if (restoreTarget?.isConnected) restoreTarget.focus();
    };
  }, [showRefreshOptions]);

  // Lock body scroll when route settings modal is open
  useEffect(() => {
    if (showRefreshOptions) {
      const scrollY = window.scrollY;
      const previousBodyStyles = {
        position: document.body.style.position,
        top: document.body.style.top,
        left: document.body.style.left,
        right: document.body.style.right,
        overflow: document.body.style.overflow,
      };
      document.body.style.position = 'fixed';
      document.body.style.top = `-${scrollY}px`;
      document.body.style.left = '0';
      document.body.style.right = '0';
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.position = previousBodyStyles.position;
        document.body.style.top = previousBodyStyles.top;
        document.body.style.left = previousBodyStyles.left;
        document.body.style.right = previousBodyStyles.right;
        document.body.style.overflow = previousBodyStyles.overflow;
        window.scrollTo(0, scrollY);
      };
    }
  }, [showRefreshOptions]);

  const checkRemovedFacilities = () => {
    const removed = facilities.filter(f => f.day_assignment === -2);
    setRemovedFacilities(removed);
  };

  const handleRestoreRemovedFacility = async (facilityId: string) => {
    try {
      if (!onAddFacilitiesToRoute) {
        throw new Error('Route editing is not available from this view.');
      }
      await onAddFacilitiesToRoute([facilityId]);
    } catch (err) {
      console.error('Error restoring removed facility:', err);
      alert(`Failed to restore facility: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  };

  const handleRestoreAllRemoved = async () => {
    if (!confirm(`Restore all ${removedFacilities.length} manually removed facilities? This will add them back to the route.`)) {
      return;
    }

    try {
      if (!onAddFacilitiesToRoute) {
        throw new Error('Route editing is not available from this view.');
      }
      await onAddFacilitiesToRoute(removedFacilities.map(facility => facility.id));
    } catch (err) {
      console.error('Error restoring all removed facilities:', err);
      alert(`Failed to restore facilities: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  };

  const handleRefreshWithSettings = async () => {
    if (!tempSettings) {
      console.warn('No temp settings available');
      return;
    }

    if (!accountId) {
      console.error('No accountId provided to RouteResults');
      alert('Error: Account ID is missing');
      return;
    }

    // Close modal IMMEDIATELY so loading state shows right away
    setShowRefreshOptions(false);
    setShowAdvanced(false);

    // Use setTimeout to ensure modal closes before async operations
    setTimeout(async () => {
      try {
        console.log('Starting route update with new settings...', {
          accountId,
          clustering_tightness: tempSettings.clustering_tightness,
          cluster_balance_weight: tempSettings.cluster_balance_weight
        });


        const payloadWithLdar = {
          user_id: settings?.user_id || supabaseUser?.id || accountId,
          account_id: accountId,
          max_facilities_per_day: tempSettings.max_facilities_per_day,
          max_hours_per_day: tempSettings.max_hours_per_day,
          default_visit_duration_minutes: settings?.default_visit_duration_minutes || 30,
          use_facilities_constraint: tempSettings.use_facilities_constraint,
          use_hours_constraint: tempSettings.use_hours_constraint,
          clustering_tightness: tempSettings.clustering_tightness,
          cluster_balance_weight: tempSettings.cluster_balance_weight,
          start_time: tempSettings.start_time || '08:00',
          sunset_offset_minutes: settings?.sunset_offset_minutes ?? 0,
          map_preference: tempSettings.map_preference || 'google',
          include_google_earth: tempSettings.include_google_earth || false,
          location_permission_granted: tempSettings.location_permission_granted || false,
          lunch_break_minutes: tempSettings.lunch_break_minutes ?? 0,
          max_drive_time_minutes: tempSettings.max_drive_time_minutes ?? 0,
          return_by_time: tempSettings.return_by_time || null,
          inspection_visit_duration_minutes: tempSettings.inspection_visit_duration_minutes ?? 30,
          plan_visit_duration_minutes: tempSettings.plan_visit_duration_minutes ?? 60,
          ldar_visit_duration_minutes: tempSettings.ldar_visit_duration_minutes ?? 45,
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
            .upsert(legacyPayload, { onConflict: 'account_id', ignoreDuplicates: false }));
        }

        if (error) {
          console.error('Error saving settings:', error);
          alert(`Failed to save settings: ${error.message}`);
          return;
        }

        console.log('Settings saved successfully to database');


        console.log('Triggering route regeneration with new settings...');
        // Trigger refresh - this should set isGenerating=true and regenerate
        // the route. The optimizer owns the whole answer now: the account-wide
        // return-by deadline rides in through the constraints, and its
        // cross-day refinement dissolves thin days into the rest of the plan.
        // This used to arm a second, geography-blind repack (the refit
        // conveyor) to run over the freshly optimized result — which undid
        // the optimization it had just waited for. One packing logic, run
        // once, in the optimizer.
        if (routeScopeChoice === 'all' && onUseAllEligible) {
          await onUseAllEligible(tempSettings);
        } else {
          await onRefresh();
        }
        console.log('Route update complete');
      } catch (err) {
        console.error('Error in handleRefreshWithSettings:', err);
        alert(`Failed to update route: ${err instanceof Error ? err.message : 'Unknown error'}`);
      }
    }, 0);
  };

  const handleRefreshTimesOnly = async () => {
    if (!tempSettings || !settings || !accountId) {
      console.warn('Missing required data for time refresh');
      return;
    }
    if (routeScopeChoice !== 'current') {
      return;
    }

    // Close modal IMMEDIATELY so loading state shows right away
    setShowRefreshOptions(false);
    setShowAdvanced(false);

    // Use setTimeout to ensure modal closes before async operations
    setTimeout(async () => {
      try {
        console.log('Saving settings and refreshing times only...');

        const timePayloadWithLdar = {
          user_id: settings.user_id || supabaseUser?.id || accountId,
          account_id: accountId,
          max_facilities_per_day: tempSettings.max_facilities_per_day,
          max_hours_per_day: tempSettings.max_hours_per_day,
          default_visit_duration_minutes: settings.default_visit_duration_minutes,
          use_facilities_constraint: tempSettings.use_facilities_constraint,
          use_hours_constraint: tempSettings.use_hours_constraint,
          clustering_tightness: tempSettings.clustering_tightness,
          cluster_balance_weight: tempSettings.cluster_balance_weight,
          start_time: tempSettings.start_time || '08:00',
          sunset_offset_minutes: settings.sunset_offset_minutes ?? 0,
          map_preference: tempSettings.map_preference || 'google',
          include_google_earth: tempSettings.include_google_earth || false,
          location_permission_granted: tempSettings.location_permission_granted || false,
          lunch_break_minutes: tempSettings.lunch_break_minutes ?? 0,
          max_drive_time_minutes: tempSettings.max_drive_time_minutes ?? 0,
          return_by_time: tempSettings.return_by_time || null,
          inspection_visit_duration_minutes: tempSettings.inspection_visit_duration_minutes ?? 30,
          plan_visit_duration_minutes: tempSettings.plan_visit_duration_minutes ?? 60,
          ldar_visit_duration_minutes: tempSettings.ldar_visit_duration_minutes ?? 45,
          updated_at: new Date().toISOString(),
        };
        let { error } = await supabase
          .from('user_settings')
          .upsert(timePayloadWithLdar, {
            onConflict: 'account_id',
            ignoreDuplicates: false,
          });
        if (error && /ldar_visit_duration_minutes|PGRST204/i.test(error.message)) {
          const { ldar_visit_duration_minutes: _omit, ...legacyTimePayload } = timePayloadWithLdar;
          void _omit;
          ({ error } = await supabase
            .from('user_settings')
            .upsert(legacyTimePayload, { onConflict: 'account_id', ignoreDuplicates: false }));
        }

        if (error) {
          console.error('Error saving settings:', error);
          alert(`Failed to save settings: ${error.message}`);
          return;
        }

        console.log('Settings saved, triggering time refresh');

        // If onApplyWithTimeRefresh is available, call it
        if (onApplyWithTimeRefresh) {
          await onApplyWithTimeRefresh();
        } else {
          console.warn('onApplyWithTimeRefresh not available, falling back to full refresh');
          await onRefresh();
        }
      } catch (err) {
        console.error('Error in handleRefreshTimesOnly:', err);
        alert(`Failed to refresh times: ${err instanceof Error ? err.message : 'Unknown error'}`);
      }
    }, 0);
  };

  const handleRestoreExcluded = async () => {
    if (!confirm('This will restore all excluded facilities to the route and regenerate it. Continue?')) {
      return;
    }

    try {
      const excludedFacilities = facilities.filter(f => f.day_assignment === -1);

      if (excludedFacilities.length === 0) {
        alert('No excluded facilities to restore');
        return;
      }

      const restoredFacilities = facilities.map(facility =>
        facility.day_assignment === -1
          ? { ...facility, day_assignment: null }
          : facility
      );

      // The parent persists the restored eligibility and replacement route in
      // one transaction. Do not clear -1 first: a failed optimize/save must
      // leave both the prior route and marker eligibility untouched.
      let restored: boolean | void;
      if (settings && onRegenerateAllEligible) {
        restored = await onRegenerateAllEligible(settings, restoredFacilities);
      } else if (settings && onUseAllEligible) {
        restored = await onUseAllEligible(settings, restoredFacilities);
      } else {
        throw new Error('Route regeneration is not available from this view.');
      }
      if (restored === false) throw new Error('The route could not be regenerated.');
    } catch (err) {
      console.error('Error restoring facilities:', err);
      alert(`Failed to restore facilities: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  };

  const loadInspections = async () => {
    if (navigator.onLine === false) return;
    const seq = ++inspectionsRequestSeqRef.current;
    try {
      // Every facility in view, not just route stops: the survey-type counts
      // and the detail modal's history use this map too. Chunked so the
      // `.in()` URL stays short, and paged past PostgREST's 1,000-row cap.
      // select('*') stays: the rows go to FacilityDetailModal as Inspection.
      const facilityIds = facilities.map(f => f.id);
      const inspectionMap = new Map<string, Inspection>();
      for (const ids of chunkIds(facilityIds)) {
        const { data, error } = await fetchAllPages<Inspection>(() => supabase
          .from('inspections')
          .select('*')
          .in('facility_id', ids)
          .eq('status', 'completed')
          .order('conducted_at', { ascending: false })
          .order('id', { ascending: true }));

        if (error) throw error;

        // Newest first, so the first row seen per facility is its latest.
        data?.forEach(inspection => {
          if (!inspectionMap.has(inspection.facility_id)) {
            inspectionMap.set(inspection.facility_id, inspection);
          }
        });
      }
      if (isMountedRef.current && seq === inspectionsRequestSeqRef.current) {
        setInspections(inspectionMap);
      }
    } catch (err) {
      console.error('Error loading inspections:', err);
    }
  };

  const getFacilityForStop = (facilityName: string, facilityId?: string): Facility | undefined => {
    return facilityId
      ? facilities.find(facility => facility.id === facilityId)
      : facilities.find(facility => facility.name === facilityName);
  };

  // Account timezone, not the viewer's — a visit belongs to where the work
  // happened, and the rest of the app renders instants the same way.
  const formatVisitDateTime = (timestamp: string) => new Intl.DateTimeFormat('en-US', {
    timeZone: getAccountTimeZone(),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(timestamp));

  /** Just the calendar day a visit landed on, for day-group headings. */
  const formatVisitDate = (timestamp: string) => new Intl.DateTimeFormat('en-US', {
    timeZone: getAccountTimeZone(),
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(timestamp));

  /** Stable IDs for current stops, plus names only for older ID-less saves. */
  const getRouteFacilityIdentity = (): { ids: Set<string>; legacyNames: Set<string> } => {
    const ids = new Set<string>();
    const legacyNames = new Set<string>();
    result.routes.forEach(route => route.facilities.forEach(facility => {
      if (facility.id) ids.add(facility.id);
      else legacyNames.add(facility.name);
    }));
    return { ids, legacyNames };
  };

  const routeContainsFacility = (
    facility: Facility,
    routeIdentity: { ids: Set<string>; legacyNames: Set<string> },
  ): boolean => routeIdentity.ids.has(facility.id) || routeIdentity.legacyNames.has(facility.name);

  const getFacilityRouteRenderModel = (facility: Facility) => {
    const inspection = inspections.get(facility.id);
    const planStatus = getSPCCPlanStatus(facility).status;
    const includeLdar = effectiveKind === 'ldar' || canAccessLdarMode;
    const ldarCurrent = includeLdar && !facilityNeedsLdarAttention(facility);
    return getRouteStatusRenderModel({
      surveyTypeKind: effectiveKind,
      isCurrentRouteStop: routeContainsFacility(facility, getRouteFacilityIdentity()),
      inspectionRunInitialized: Boolean(planRouteProgress?.inspectionRunInitialized),
      planRunInitialized: Boolean(planRouteProgress?.planRunInitialized),
      ldarRunInitialized: includeLdar ? Boolean(planRouteProgress?.ldarRunInitialized) : false,
      inspectionStop: planRouteProgress?.inspectionStopsByFacilityId?.get(facility.id),
      planStop: planRouteProgress?.stopsByFacilityId.get(facility.id),
      ldarStop: includeLdar ? planRouteProgress?.ldarStopsByFacilityId?.get(facility.id) : undefined,
      inspectionComplianceCurrent: isFacilityInspectionCurrent(facility, inspection ? [inspection] : []),
      planComplianceCurrent: planStatus === 'valid' || planStatus === 'recertified',
      ldarComplianceCurrent: ldarCurrent,
    });
  };

  /**
   * One stop per facility, in the order they were actually visited.
   *
   * route_visit_events is an append-only log: the database trigger adds a row
   * every time photos_taken flips false -> true, so un-marking and re-marking
   * a site — or correcting one that was ticked by accident — leaves several
   * rows for the same facility. Rendering the log directly listed the same
   * facility three times in a row that was only ever visited once.
   *
   * Keep the most recent event per facility rather than the first: that's the
   * row saveFieldVisitTime edits, and the one that agrees with the facility's
   * field_visit_date / field_visit_time, so correcting a visit time in either
   * modal moves the stop here too instead of leaving the two views disagreeing.
   *
   * Each entry also carries an OBSERVED day number, derived from the visit's
   * own calendar date in the account's timezone: the earliest date visited is
   * Day 1, the next distinct date is Day 2, and so on. This deliberately
   * ignores facility.day_assignment. That field says which planned list the
   * stop sits in, and the plan is routinely wrong about the order the trip
   * actually ran — a stop planned for Day 2 but driven first on the evening
   * of the trip's first day was being labelled "Day 2" here while its
   * timestamp plainly read the earlier date. This panel is the record of
   * what happened, so the record decides the day.
   *
   * Scoped to the current route, for the same reason getCompletedFacilities
   * is: route_visit_events is loaded for every facility in the account and
   * photos_taken is never cleared between trips, so an unscoped list drags in
   * sites surveyed months ago. That mattered little when each row printed its
   * own day_assignment, but the day counter is shared — one stray visit dated
   * before the trip would take Day 1 and push the trip's real first day to
   * Day 2, which is the exact off-by-one this panel is meant to stop telling.
   */
  const routeVisitSummary = (() => {
    if (effectiveKind === 'spcc_plan') {
      if (!planRouteProgress?.runId) return [];
      const completedStops = Array.from(planRouteProgress.stopsByFacilityId.values())
        .filter(stop => stop.status === 'completed' && stop.completed_at && stop.facility_id)
        .sort(
          (a, b) =>
            new Date(a.completed_at as string).getTime() - new Date(b.completed_at as string).getTime(),
        );
      const dayByDate = new Map<string, number>();
      return completedStops
        .map(stop => ({
          event: {
            id: stop.id,
            facility_id: stop.facility_id as string,
            account_id: stop.account_id,
            visited_at: stop.completed_at as string,
          } as RouteVisitEvent,
          facility: facilities.find(facility => facility.id === stop.facility_id),
        }))
        .filter((entry): entry is { event: RouteVisitEvent; facility: Facility } => Boolean(entry.facility))
        .map(entry => {
          const visitDate =
            instantToZonedParts(entry.event.visited_at).date || entry.event.visited_at.slice(0, 10);
          if (!dayByDate.has(visitDate)) dayByDate.set(visitDate, dayByDate.size + 1);
          return { ...entry, visitDate, observedDay: dayByDate.get(visitDate) as number };
        });
    }

    const inRoute = getRouteFacilityIdentity();
    const latestByFacility = new Map<string, RouteVisitEvent>();
    for (const event of routeVisitEvents) {
      const existing = latestByFacility.get(event.facility_id);
      if (!existing || new Date(event.visited_at).getTime() > new Date(existing.visited_at).getTime()) {
        latestByFacility.set(event.facility_id, event);
      }
    }

    const visits = Array.from(latestByFacility.values())
      .sort((a, b) => new Date(a.visited_at).getTime() - new Date(b.visited_at).getTime())
      .map(event => ({
        event,
        facility: facilities.find(facility => facility.id === event.facility_id),
      }))
      .filter((entry): entry is { event: RouteVisitEvent; facility: Facility } => Boolean(entry.facility))
      // The log is never rewritten, so un-marking a stop leaves its rows
      // behind. Photos taken is what "visited" means, so it decides
      // membership here — that's what makes clearing the flag drop the
      // facility out of the summary.
      .filter(({ facility }) => Boolean(facility.photos_taken))
      .filter(({ facility }) => routeContainsFacility(facility, inRoute));

    // Number the distinct calendar dates in the order they were driven. The
    // list is already sorted by instant and the zone is fixed, so first-seen
    // order is chronological order.
    const dayByDate = new Map<string, number>();
    return visits.map(entry => {
      const visitDate =
        instantToZonedParts(entry.event.visited_at).date || entry.event.visited_at.slice(0, 10);
      if (!dayByDate.has(visitDate)) dayByDate.set(visitDate, dayByDate.size + 1);
      return { ...entry, visitDate, observedDay: dayByDate.get(visitDate) as number };
    });
  })();

  const hasValidInspection = (facilityName: string, facilityId?: string): boolean => {
    const facility = getFacilityForStop(facilityName, facilityId);
    if (!facility) return false;

    const inspection = inspections.get(facility.id);
    return isFacilityInspectionCurrent(facility, inspection ? [inspection] : []);
  };

  const shouldHideFacility = (facilityName: string, facilityId?: string): boolean => {
    const facility = getFacilityForStop(facilityName, facilityId);
    if (!facility) return false;

    const { hideAllCompleted, hideInternallyCompleted, hideExternallyCompleted, hideValidPlans, hideExpiringPlans, hideCurrentLdar } = completedVisibility;

    // If nothing is hidden, show all
    if (!hideAllCompleted && !hideInternallyCompleted && !hideExternallyCompleted && !hideValidPlans && !hideExpiringPlans && !hideCurrentLdar) {
      return false;
    }

    if (hideCurrentLdar && canAccessLdarMode && !facilityNeedsLdarAttention(facility)) {
      return true;
    }

    // Inspection-based hiding (applies in All and Inspections modes)
    if (hideAllCompleted || hideInternallyCompleted || hideExternallyCompleted) {
      const inspection = inspections.get(facility.id);
      const inspectionCurrent = isFacilityInspectionCurrent(facility, inspection ? [inspection] : []);
      if (inspectionCurrent && facility.spcc_completion_type === 'external' && (hideAllCompleted || hideExternallyCompleted)) {
        return true;
      }
      if (inspectionCurrent && facility.spcc_completion_type === 'internal' && (hideAllCompleted || hideInternallyCompleted)) {
        return true;
      }
      if (isInspectionValid(inspection) && hideAllCompleted) {
        return true;
      }
    }

    // Plan-based hiding (applies in All and Plans modes)
    if (hideValidPlans || hideExpiringPlans) {
      const planStatus = getSPCCPlanStatus(facility);
      if (hideValidPlans && (planStatus.status === 'valid' || planStatus.status === 'recertified')) {
        return true;
      }
      if (hideExpiringPlans && (planStatus.status === 'expiring' || planStatus.status === 'renewal_due')) {
        return true;
      }
    }

    return false;
  };

  /**
   * The "done" panel under the day cards.
   *
   * SPCC Plan mode tracks VISITS here, not plan completion. This tab plans
   * driving, so the question it answers is "which of these stops have I
   * already been to" — which is what photos-on-file records. Plan completion
   * is a separate, slower-moving fact about the facility (see
   * facilityNeedsSPCCPlan), and hiding plan-complete facilities is the
   * Visibility panel's job, not this list's. Keying this panel off plan
   * status instead meant marking two sites visited changed nothing here
   * while all nine reported "completed".
   *
   * Scoped to the current route for the same reason: a site visited last
   * month that isn't in this route isn't this tab's business.
   *
   * Inspection and All modes are unchanged — inspection completion.
   */
  const getCompletedFacilities = (): Facility[] => {
    const inRoute = getRouteFacilityIdentity();
    return facilities.filter(f =>
      f.status !== 'sold' &&
      routeContainsFacility(f, inRoute) &&
      getFacilityRouteRenderModel(f).showRouteCheck
    );
  };

  const getInspection = (facilityName: string, facilityId?: string): Inspection | undefined => {
    const facility = getFacilityForStop(facilityName, facilityId);
    return facility ? inspections.get(facility.id) : undefined;
  };

  // Day-actions popover state — surfaces the same "move to day X / + Day N+1"
  // affordance the map popup uses, but anchored to the clicked row in the
  // day list. Mirrors the user's mental model: clicking a facility is a
  // route-planning action by default; the heavier facility-details modal
  // is one click deeper via the "View details" button inside the popover.
  // {facility, x, y} → render at (x,y) clamped to the viewport.
  const [dayActionsPopover, setDayActionsPopover] = useState<
    { facility: Facility; x: number; y: number } | null
  >(null);

  // The Visit Route Summary gets its own popover: that list is about visits,
  // so its actions are the visit's own facts (photos / date / time) rather
  // than the day-reassignment actions the route lists offer. Anchored to the
  // clicked name so it follows on scroll.
  const [visitActionsPopover, setVisitActionsPopover] = useState<
    { facility: Facility; anchorEl: HTMLElement; visitedAt: string | null } | null
  >(null);

  const openDayActionsPopoverForFacility = (facility: Facility, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDayActionsPopover({ facility, x: e.clientX, y: e.clientY });
  };

  const openDayActionsPopover = (facilityName: string, e: React.MouseEvent, facilityId?: string) => {
    const facility = getFacilityForStop(facilityName, facilityId);
    if (facility) openDayActionsPopoverForFacility(facility, e);
  };

  const reassignFacilityToDay = async (facility: Facility, targetDay: number) => {
    if (!accountId) return;
    if (routeEditBusy) {
      alert(ROUTE_BUSY_MESSAGE);
      return;
    }
    const currentRoute = result.routes.find(route => route.facilities.some(routeFacility =>
      routeFacility.id
        ? routeFacility.id === facility.id
        : routeFacility.name === facility.name
    ));
    const currentDay = currentRoute?.day ?? facility.day_assignment;
    if (currentDay === targetDay) {
      setDayActionsPopover(null);
      return;
    }
    try {
      if (!onMoveFacility || currentDay == null) {
        throw new Error('Route editing is not available from this view.');
      }
      const moved = await onMoveFacility(facility.id, currentDay, targetDay);
      if (!moved) throw new Error('The route could not be updated.');
      setDayActionsPopover(null);
    } catch (err) {
      console.error('Error reassigning facility:', err);
      alert('Failed to reassign facility');
    }
  };

  const handleFacilityClick = (facilityName: string, e?: React.MouseEvent, facilityId?: string) => {
    // Default click on a list-view facility row opens the day-actions
    // popover (the user's primary intent on the route-planning tab is
    // managing day assignments, not editing facility metadata). The
    // popover's "View details" button still opens the heavier modal.
    if (e) {
      openDayActionsPopover(facilityName, e, facilityId);
      return;
    }
    // Fallback for callsites that don't pass the event (legacy paths).
    const facility = getFacilityForStop(facilityName, facilityId);
    if (facility) {
      if (effectiveKind === 'spcc_plan') {
        setSpccPlanDetailFacility(facility);
      } else if (effectiveKind === 'ldar' && canAccessLdarMode) {
        setLdarDetailFacility(facility);
      } else {
        setSelectedFacility(facility);
      }
    }
  };

  // Check if facility needs an SPCC Inspection (for filtering)
  // Returns true for expired, expiring (within 90 days), or pending inspections
  const facilityNeedsSPCCInspection = (facility: Facility): boolean => {
    const inspection = inspections.get(facility.id);
    const expiry = getFacilityInspectionExpiry(facility, inspection);
    // Needs attention if expired, expiring within 90 days, or no inspection at all
    return expiry.status !== 'valid';
  };

  // Filter facility based on survey type selection
  const matchesSurveyTypeFilter = (facilityName: string, facilityId?: string): boolean => {
    if (surveyType === 'all') return true;

    const facility = getFacilityForStop(facilityName, facilityId);
    if (!facility) return true;

    if (effectiveKind === 'spcc_plan') {
      return facilityNeedsSPCCPlan(facility);
    }

    if (effectiveKind === 'spcc_inspection') {
      return facilityNeedsSPCCInspection(facility);
    }

    if (effectiveKind === 'ldar') {
      return facilityNeedsLdarAttention(facility);
    }

    return true;
  };

  // Combined filter: determines if a facility should be visible in the current mode.
  // In specific survey modes, facilities that need attention are always shown
  // regardless of visibility settings (which hide completed items).
  // Visibility settings only apply in 'all' mode or to hide non-relevant facilities.
  const isFacilityVisible = (facilityName: string, facilityId?: string): boolean => {
    if (!matchesSurveyTypeFilter(facilityName, facilityId)) return false;
    // In specific modes, if a facility needs attention, don't let
    // visibility settings hide it (e.g. an old external completion
    // that still has spcc_completion_type set but needs re-inspection)
    if (surveyType !== 'all') return true;
    return !shouldHideFacility(facilityName, facilityId);
  };

  // Get counts for survey type badges
  const getSurveyTypeCounts = () => {
    let planCount = 0;
    let inspectionCount = 0;
    let planPastDueCount = 0;
    let inspectionPastDueCount = 0;
    let planInRouteCount = 0;
    let inspectionInRouteCount = 0;
    let planPastDueInRouteCount = 0;
    let inspectionPastDueInRouteCount = 0;
    let ldarCount = 0;
    let ldarInRouteCount = 0;
    let ldarPastDueCount = 0;
    let ldarPastDueInRouteCount = 0;

    const facilitiesInRoute = getRouteFacilityIdentity();

    facilities.forEach(f => {
      const isInRoute = routeContainsFacility(f, facilitiesInRoute);

      if (facilityNeedsLdarAttention(f)) {
        ldarCount++;
        if (isInRoute) ldarInRouteCount++;
        const ldarComp = getFacilityLdarCompliance(f);
        if (ldarComp.status === 'overdue' || ldarComp.openLeaksCount > 0) {
          ldarPastDueCount++;
          if (isInRoute) ldarPastDueInRouteCount++;
        }
      }

      if (facilityNeedsSPCCPlan(f)) {
        planCount++;
        if (isInRoute) planInRouteCount++;
        const status = getSPCCPlanStatus(f);
        if (status.status === 'initial_overdue' || status.status === 'expired') {
          planPastDueCount++;
          if (isInRoute) planPastDueInRouteCount++;
        }
      }
      if (facilityNeedsSPCCInspection(f)) {
        inspectionCount++;
        if (isInRoute) inspectionInRouteCount++;
        // Check if inspection is past due
        let isPastDue = false;
        const inspection = inspections.get(f.id);
        if (!inspection && !f.spcc_inspection_date) {
          // No inspection ever - check if facility has been active > 1 year (past due)
          if (f.first_prod_date) {
            const firstProd = parseLocalDate(f.first_prod_date);
            const oneYearLater = new Date(firstProd);
            oneYearLater.setFullYear(oneYearLater.getFullYear() + 1);
            if (new Date() > oneYearLater) {
              isPastDue = true;
            }
          }
        } else if (inspection && !isInspectionValid(inspection)) {
          isPastDue = true;
        } else if (f.spcc_inspection_date) {
          const completedDate = parseLocalDate(f.spcc_inspection_date);
          const oneYearFromCompletion = new Date(completedDate);
          oneYearFromCompletion.setFullYear(oneYearFromCompletion.getFullYear() + 1);
          if (new Date() > oneYearFromCompletion) {
            isPastDue = true;
          }
        }
        if (isPastDue) {
          inspectionPastDueCount++;
          if (isInRoute) inspectionPastDueInRouteCount++;
        }
      }
    });

    return {
      planCount,
      inspectionCount,
      planPastDueCount,
      inspectionPastDueCount,
      planInRouteCount,
      inspectionInRouteCount,
      planPastDueInRouteCount,
      inspectionPastDueInRouteCount,
      ldarCount,
      ldarInRouteCount,
      ldarPastDueCount,
      ldarPastDueInRouteCount,
    };
  };

  const toggleDayCollapse = (day: number) => {
    setCollapsedDays(prev => {
      const newSet = new Set(prev);
      if (newSet.has(day)) {
        newSet.delete(day);
      } else {
        newSet.add(day);
      }
      return newSet;
    });
  };

  const handleAddDay = async () => {
    if (!result || !settings || routeEditBusy) return;
    const newDayNumber = nextAvailableRouteDay;

    const saved = await runLocalEdit(async () => {
      const current = resultRef.current;
      const newRoute = {
        day: newDayNumber,
        facilities: [],
        sequence: [],
        totalMiles: 0,
        totalDriveTime: 0,
        totalVisitTime: 0,
        totalTime: 0,
        startTime: settings.start_time || '08:00',
        endTime: settings.start_time || '08:00',
        lastFacilityDepartureTime: settings.start_time || '08:00',
        segments: [],
        // Team views only list days that hold one of the team's stops, so an
        // empty day carries its team to stay visible (and deletable) in the
        // view that created it. Ignored in single-team accounts.
        teamAssignment: teamNumber,
      };

      return persistEditedResult({
        ...current,
        routes: [...current.routes, newRoute],
        totalDays: current.routes.length + 1,
      });
    });
    if (!saved) return;

    setCollapsedDays(prev => {
      const newSet = new Set(prev);
      newSet.delete(newDayNumber);
      return newSet;
    });
  };

  // Delete an empty day from the route. Refused if the day has any
  // facilities — Delete is only offered for empty days, but the guard
  // here protects against a stale UI state. App closes the gap when it
  // saves (later days slide down by 1, e.g. delete Day 2 from [1,2,3] →
  // [1,2]); start times and cut-offs live on each route, so they move with
  // their day. The map view reads the same `result.routes` so its "Move to
  // Day N" options update automatically.
  const handleDeleteDay = async (dayToDelete: number) => {
    if (!result || routeEditBusy) return;

    const saved = await runLocalEdit(async () => {
      const current = resultRef.current;
      const target = current.routes.find(r => r.day === dayToDelete);
      if (!target || target.facilities.length > 0) return false;

      const remaining = current.routes
        .filter(r => r.day !== dayToDelete)
        .sort((a, b) => a.day - b.day);

      return persistEditedResult({
        ...current,
        routes: remaining,
        totalDays: remaining.length,
      });
    });
    if (!saved) return;

    // Collapsed state is keyed by day number: follow App's renumbering
    // (every later day moves down by one).
    setCollapsedDays(prev => {
      const next = new Set<number>();
      prev.forEach(day => {
        if (day < dayToDelete) next.add(day);
        else if (day > dayToDelete) next.add(day - 1);
      });
      return next;
    });
  };

  const handleToggleListSelectionMode = () => {
    setListSelectionMode(!listSelectionMode);
    if (listSelectionMode) {
      setSelectedFacilityNames(new Set());
    }
  };

  const handleToggleFacilitySelection = (facility: Facility) => {
    const facilityKey = `id:${facility.id}`;
    setSelectedFacilityNames(prev => {
      const newSet = new Set(prev);
      if (newSet.has(facilityKey)) {
        newSet.delete(facilityKey);
      } else {
        newSet.add(facilityKey);
      }
      return newSet;
    });
  };

  const handleBulkReassign = async () => {
    if (selectedFacilityNames.size === 0 || !accountId) return;
    if (routeEditBusy) {
      alert(ROUTE_BUSY_MESSAGE);
      return;
    }
    // Only a day this view lists (or the new-day option) may be sent. A
    // stale or default value could name another team's day and move these
    // stops onto that team.
    const targetDay = effectiveBulkTargetDay;
    if (!result.routes.some(route => route.day === targetDay) && targetDay !== nextAvailableRouteDay) {
      alert('Pick a day from the list to move these facilities to.');
      return;
    }

    try {
      if (!onMoveFacilities) {
        throw new Error('Route editing is not available from this view.');
      }
      const moved = await onMoveFacilities(
        Array.from(selectedFacilityNames),
        targetDay,
      );
      if (!moved) throw new Error('The route could not be updated.');
      setSelectedFacilityNames(new Set());
      setListSelectionMode(false);
    } catch (err) {
      console.error('Error bulk reassigning facilities:', err);
      alert('Failed to reassign facilities');
    }
  };

  const handleDragStart = (facility: Facility, fromDay: number) => {
    if (routeEditBusy) return;
    setDraggedFacility({
      facilityId: facility.id,
      facilityName: facility.name,
      fromDay,
    });
  };

  const handleReoptimizeDays = async () => {
    if (!settings || !homeBase || isReoptimizing || routeEditBusy) return;

    setIsReoptimizing(true);
    try {
      // One route edit: the re-order save and the cut-off refit after it run
      // under the same lock, so nothing can land between them.
      await runEdit(async () => {
      // The plan as it is now, not as it was when the button was rendered.
      const result = resultRef.current;
      console.log('[RouteResults] Starting re-optimization', { settings, homeBase });

      // Source the facility list from the CURRENT route (result.routes), not
      // from facility.day_assignment in the database. Two reasons:
      //   1. The DB-driven path was filtering out anything with a completed
      //      inspection — silently evicting facilities the user explicitly
      //      put in this route. Re-optimize should be pure re-ordering, not
      //      membership editing.
      //   2. Drift between the displayed route and the persisted
      //      day_assignment (history loads, manual reassignments, etc.)
      //      could change which facilities even appeared in the regroup.
      // Walk result.routes directly: every facility currently shown stays.
      const facilitiesByDay = new Map<number, typeof facilities>();
      const dayOrderedRouteFacilities: typeof facilities = [];
      const seenFacilityIds = new Set<string>();
      const facilitiesByName = new Map<string, Facility[]>();
      for (const facility of facilities) {
        const matches = facilitiesByName.get(facility.name) || [];
        matches.push(facility);
        facilitiesByName.set(facility.name, matches);
      }
      for (const route of result.routes) {
        const dayList: typeof facilities = [];
        for (const rf of route.facilities) {
          // Look up the live facility row by stable ID to pick up the latest
          // lat/lng/visit-duration. If the facility was deleted between the
          // route's creation and now, fall back to the route copy so we
          // don't drop it (better to re-optimize a stale entry than to
          // change the route's facility count under the user's feet).
          const legacyMatches = rf.id ? [] : facilitiesByName.get(rf.name) || [];
          if (!rf.id && legacyMatches.length > 1) {
            throw new Error(
              `The legacy stop "${rf.name}" matches more than one facility. `
              + 'Give those facilities unique names before refreshing this route.',
            );
          }
          const live = rf.id
            ? facilities.find(facility => facility.id === rf.id)
            : legacyMatches[0];
          const item = live ?? ({
            id: rf.id || `legacy-route-only:${route.day}:${rf.index}:${rf.name}`,
            name: rf.name,
            latitude: rf.latitude,
            longitude: rf.longitude,
            visit_duration_minutes: rf.visitDuration,
          } as unknown as Facility);
          if (seenFacilityIds.has(item.id)) continue;
          seenFacilityIds.add(item.id);
          dayList.push(item);
          dayOrderedRouteFacilities.push(item);
        }
        // Keep empty days too — a day the user added (or just emptied via a
        // move) should survive the refresh rather than silently vanish.
        facilitiesByDay.set(route.day, dayList);
      }

      // Apply the day moves the user requested since the last rebuild. The
      // grouping above reflects the OLD on-screen lists; without this step a
      // "Move to Day" click writes the DB but the facility never leaves its
      // old day's list. A targetDay past the last route creates that day.
      const movesToApply = pendingDayMovesRef.current.splice(0);
      const movedNames: string[] = [];
      for (const move of movesToApply) {
        let moved: (typeof facilities)[number] | undefined;
        for (const [, dayList] of facilitiesByDay) {
          const idx = dayList.findIndex(facility =>
            move.facilityId
              ? facility.id === move.facilityId
              : facility.name === move.facilityName
          );
          if (idx !== -1) {
            moved = dayList.splice(idx, 1)[0];
            break;
          }
        }
        if (!moved) {
          // Not on the displayed route (e.g. restored facility) — pull the
          // live row so the move still lands.
          const legacyMatches = move.facilityId
            ? []
            : facilitiesByName.get(move.facilityName) || [];
          const live = move.facilityId
            ? facilities.find(facility => facility.id === move.facilityId)
            : legacyMatches.length === 1
              ? legacyMatches[0]
              : undefined;
          if (!live) continue;
          moved = live;
          if (!seenFacilityIds.has(live.id)) {
            seenFacilityIds.add(live.id);
            dayOrderedRouteFacilities.push(live);
          }
        }
        const targetList = facilitiesByDay.get(move.targetDay) ?? [];
        targetList.push(moved);
        facilitiesByDay.set(move.targetDay, targetList);
        movedNames.push(move.facilityName);
      }

      console.log('[RouteResults] Facilities grouped from current route', {
        dayCount: facilitiesByDay.size,
        days: Array.from(facilitiesByDay.keys()),
        totalFacilities: dayOrderedRouteFacilities.length,
      });

      // Build distance matrix scoped to JUST the facilities in this route
      // (with home base as index 0). Faster than matrixing the whole account
      // and avoids drift between the matrix index and the in-route lookup.
      const allFacilitiesForMatrix = dayOrderedRouteFacilities;
      const locations = [
        {
          latitude: Number(homeBase.latitude),
          longitude: Number(homeBase.longitude),
        },
        ...allFacilitiesForMatrix.map(f => ({
          latitude: Number(f.latitude),
          longitude: Number(f.longitude),
        }))
      ];

      console.log('[RouteResults] Building distance matrix', { locationCount: locations.length });
      const distanceMatrix = await calculateDistanceMatrix(locations);
      console.log('[RouteResults] Distance matrix built', {
        matrixSize: distanceMatrix.distances.length
      });

      // Re-optimize each day's route order
      const newRoutes = Array.from(facilitiesByDay.entries()).map(([day, dayFacilities]) => {
        console.log(`[RouteResults] Optimizing day ${day}`, { facilityCount: dayFacilities.length });

        // Each day keeps its own start time and cut-off: Refresh Times
        // re-orders and re-clocks, it doesn't reset per-day settings
        // (the all-days start time + Apply & Refresh Times does that).
        const existingRoute = result.routes.find(r => r.day === day);
        const startTime = getDayStartTime(day, result.routes);
        const returnBy = existingRoute?.returnBy ?? null;

        if (dayFacilities.length === 0) {
          // A day left empty (added by hand, or emptied by a move) keeps a
          // shell route so it stays visible; the user can delete it from
          // the day header if it's no longer wanted.
          return {
            ...existingRoute,
            day,
            facilities: [],
            sequence: [],
            totalMiles: 0,
            totalDriveTime: 0,
            totalVisitTime: 0,
            totalTime: 0,
            startTime,
            endTime: startTime,
            lastFacilityDepartureTime: startTime,
            segments: [],
            returnBy,
          };
        }

        const facilitiesWithIndex = dayFacilities.map((f) => {
          const matrixIndex = allFacilitiesForMatrix.findIndex(af => af.id === f.id) + 1;
          return {
            id: f.id,
            index: matrixIndex,
            name: f.name,
            latitude: Number(f.latitude),
            longitude: Number(f.longitude),
            visitDuration: visitMinutesFor(f),
          };
        });

        const indices = facilitiesWithIndex.map(f => f.index);
        console.log(`[RouteResults] Day ${day} indices:`, indices);

        // Facilities array indexed by matrix position — rebuildDayRoute
        // expects facilities[sequence[i] - 1] to return the right facility.
        const facilitiesForCalculation = allFacilitiesForMatrix.map(f => ({
          id: f.id,
          index: allFacilitiesForMatrix.indexOf(f) + 1,
          name: f.name,
          latitude: Number(f.latitude),
          longitude: Number(f.longitude),
          visitDuration: visitMinutesFor(f),
        }));

        // Same builder the generate/reassign/remove paths use, including the
        // lunch break — this path used to omit it, so Refresh Times quietly
        // reported a day as ending earlier than a regenerate would.
        const dayRoute = rebuildDayRoute(
          facilitiesForCalculation,
          indices,
          distanceMatrix,
          0,
          startTime,
          settings.lunch_break_minutes || 0
        );
        console.log(`[RouteResults] Day ${day} optimized sequence:`, dayRoute.sequence);
        console.log(`[RouteResults] Day ${day} route calculated:`, {
          totalMiles: dayRoute.totalMiles,
          totalTime: dayRoute.totalTime
        });

        return {
          ...dayRoute,
          day,
          returnBy,
        };
      }).sort((a, b) => a.day - b.day);

      console.log('[RouteResults] All days optimized', { routeCount: newRoutes.length });

      // Calculate totals
      const totalMiles = newRoutes.reduce((sum, r) => sum + r.totalMiles, 0);
      const totalDriveTime = newRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
      const totalVisitTime = newRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
      const totalTime = newRoutes.reduce((sum, r) => sum + r.totalTime, 0);

      const newResult = {
        routes: newRoutes,
        totalDays: newRoutes.length,
        totalMiles,
        totalFacilities: allFacilitiesForMatrix.length,
        totalDriveTime,
        totalVisitTime,
        totalTime,
      };

      console.log('[RouteResults] Re-optimization complete, updating result');
      const saved = await persistEditedResult(newResult);
      if (!saved) return;
      flashMovedFacilities(movedNames);

      // Re-ordering a day changes its drive time, which changes what fits
      // before a "leave for home base by" cut-off. Re-pack in both directions
      // (pull forward if there's now room, push back if there isn't) so the
      // cut-offs the user set still hold after a refresh.
      const returnByTimes = returnByTimesOf(newRoutes);
      if (Object.values(returnByTimes).some(Boolean)) {
        await runRefitUnlocked(returnByTimes, newRoutes);
      }
      });
    } catch (err) {
      console.error('[RouteResults] Error re-optimizing days:', err);
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      alert(`Failed to re-optimize route order: ${errorMessage}\n\nCheck console for details.`);
    } finally {
      setIsReoptimizing(false);
    }
  };

  /**
   * Rebuild the day lists so the plan agrees with the visit log.
   *
   * The day cards are a plan written before the trip; the Visit Route Summary
   * is the record of what was actually driven. When they disagree the record
   * wins, so this action rewrites the plan from it:
   *
   *   - Every stop with a recorded visit moves to the day its timestamp fell
   *     on (Day 1 = earliest calendar date visited, in the account's
   *     timezone), and keeps its recorded order inside that day. Those days
   *     go through calculateDayRoute, NOT rebuildDayRoute — re-optimizing a
   *     day that has already been driven would invent an order nobody drove.
   *   - Stops with no recorded visit keep their relative planned grouping and
   *     slide to the days after the visited ones, still optimized. The
   *     remaining plan survives instead of being dissolved into history.
   *
   * Only stops in the current route are touched — routeVisitSummary is
   * already scoped that way, so this action and the timeline it sits under
   * always agree on which day a stop belongs to.
   */
  const applyVisitOrderToDayLists = async () => {
    if (isApplyingVisitDays || isReoptimizing) return;
    if (routeEditBusy) {
      alert(ROUTE_BUSY_MESSAGE);
      return;
    }
    if (!accountId || !settings || !homeBase || (!onPersistRouteResult && !onUpdateResult)) {
      alert('Rearranging the day lists needs the route settings and home base loaded. Try again once the route has finished loading.');
      return;
    }

    if (routeVisitSummary.length === 0) return;

    // Group by the SAME observedDay the panel prints. Deriving a second
    // numbering here would let the day cards and the timeline above them
    // disagree about which day a stop belongs to — the disagreement this
    // whole action exists to end.
    const visitedDays = new Map<number, typeof routeVisitSummary>();
    for (const entry of routeVisitSummary) {
      const list = visitedDays.get(entry.observedDay) ?? [];
      list.push(entry);
      visitedDays.set(entry.observedDay, list);
    }
    const visitedDayEntries = Array.from(visitedDays.entries()).sort((a, b) => a[0] - b[0]);
    const visitedDayCount = visitedDayEntries.length;
    const visitedIds = new Set(routeVisitSummary.map(entry => entry.facility.id));
    const existingDayNumbers = result.routes.map(route => route.day).sort((a, b) => a - b);
    const dayForOrdinal = (ordinal: number) => existingDayNumbers[ordinal - 1]
      ?? nextAvailableRouteDay + (ordinal - existingDayNumbers.length - 1);

    // Unvisited stops, grouped exactly as the current plan groups them.
    // Planned days that end up empty collapse out rather than leaving holes.
    const remainingDays: FacilityWithIndex[][] = [];
    for (const route of result.routes) {
      const routeStops = route.facilities.filter(routeFacility => {
        const live = routeFacility.id
          ? facilities.find(facility => facility.id === routeFacility.id)
          : facilities.find(facility => facility.name === routeFacility.name);
        return !live || !visitedIds.has(live.id);
      });
      if (routeStops.length > 0) remainingDays.push(routeStops);
    }
    const remainingCount = remainingDays.reduce((sum, stops) => sum + stops.length, 0);

    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const lines = visitedDayEntries.map(([, list], index) =>
      `  Day ${dayForOrdinal(index + 1)} · ${formatVisitDate(list[0].event.visited_at)} — ${plural(list.length, 'visited stop')}, in the order the photos were taken`
    );
    if (remainingCount > 0) {
      const first = dayForOrdinal(visitedDayCount + 1);
      const last = dayForOrdinal(visitedDayCount + remainingDays.length);
      lines.push(`  Day ${first}${last > first ? `–${last}` : ''} — ${plural(remainingCount, 'stop')} not visited yet, re-optimized`);
    }

    if (!confirm(
      `Rebuild the day lists from the recorded visits?\n\n${lines.join('\n')}\n\n` +
      `This rewrites each of these facilities' day assignment. Day start times are left alone.`
    )) {
      return;
    }

    setIsApplyingVisitDays(true);
    try {
      // Under the route-edit lock: confirm() above blocks, so the plan read
      // so far is current, and no other edit can land while OSRM runs.
      const applied = await runEdit(async () => {
      // Rebuild the displayed plan first, and only write the assignments once
      // it exists. Same matrix-then-day-route path handleReoptimizeDays uses;
      // the difference is which builder each day gets (see the doc comment).
      // The order matters because this calls OSRM, which fails on a rate
      // limit or a dead network: persisting first would leave the database
      // holding the new grouping while the day cards still render the old
      // one, with nothing on screen but "failed" — a reshuffle the user
      // wouldn't discover until the next reload.
      const dayLists: Array<{
        day: number;
        stops: Array<{ id?: string; name: string }>;
        preserveOrder: boolean;
      }> = [
        ...visitedDayEntries.map(([, list], index) => ({
          day: dayForOrdinal(index + 1),
          stops: list.map(entry => ({ id: entry.facility.id, name: entry.facility.name })),
          preserveOrder: true,
        })),
        ...remainingDays.map((stops, index) => ({
          day: dayForOrdinal(visitedDayCount + index + 1),
          stops: stops.map(stop => ({ id: stop.id, name: stop.name })),
          preserveOrder: false,
        })),
      ];

      // Route copies are the fallback for coordinates/visit duration when a
      // facility row has since been deleted — same reasoning as the
      // re-optimize path: better a stale entry than a stop that vanishes.
      const routeCopyByKey = new Map<string, FacilityWithIndex>();
      for (const route of result.routes) {
        for (const rf of route.facilities) {
          const key = rf.id ? `id:${rf.id}` : `name:${rf.name}`;
          if (!routeCopyByKey.has(key)) routeCopyByKey.set(key, rf);
        }
      }

      const matrixFacilities: FacilityWithIndex[] = [];
      const matrixIndexByKey = new Map<string, number>();
      const uncharted: string[] = [];
      for (const { stops } of dayLists) {
        for (const stop of stops) {
          const key = stop.id ? `id:${stop.id}` : `name:${stop.name}`;
          if (matrixIndexByKey.has(key)) continue;
          const live = stop.id
            ? facilities.find(facility => facility.id === stop.id)
            : facilities.find(facility => facility.name === stop.name);
          const copy = routeCopyByKey.get(key);
          const latitude = Number(live?.latitude ?? copy?.latitude);
          const longitude = Number(live?.longitude ?? copy?.longitude);
          if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            uncharted.push(stop.name);
            continue;
          }
          matrixIndexByKey.set(key, matrixFacilities.length + 1);
          matrixFacilities.push({
            id: live?.id ?? copy?.id,
            index: matrixFacilities.length + 1,
            name: live?.name ?? copy?.name ?? stop.name,
            latitude,
            longitude,
            // Live row, else the route copy (deleted facility), through the
            // same survey-mode-aware resolver the other re-clock paths use.
            visitDuration: visitMinutesFor(
              live ?? ({ visit_duration_minutes: copy?.visitDuration } as unknown as Facility),
            ),
          });
        }
      }

      if (uncharted.length > 0) {
        throw new Error(`Add coordinates before rebuilding the visit order: ${uncharted.join(', ')}.`);
      }
      if (matrixFacilities.length === 0) {
        throw new Error('None of these stops have coordinates to route with.');
      }

      const distanceMatrix = await calculateDistanceMatrix([
        { latitude: Number(homeBase.latitude), longitude: Number(homeBase.longitude) },
        ...matrixFacilities.map(f => ({ latitude: f.latitude, longitude: f.longitude })),
      ]);
      // Stops missing from this view's list (sold, deleted) get an index
      // above every live one so two stops on a day can't share an index.
      const stableIndexByLocal = new Map(
        matrixFacilities.map(matrixFacility => {
          const recordIndex = facilities.findIndex(facility =>
            matrixFacility.id
              ? facility.id === matrixFacility.id
              : facility.name === matrixFacility.name
          );
          return [matrixFacility.index, recordIndex >= 0 ? recordIndex + 1 : facilities.length + matrixFacility.index];
        }),
      );

      const newRoutes = dayLists.map(({ day, stops, preserveOrder }) => {
        // Whatever this day slot already runs on (its saved route.startTime),
        // else the account default. The confirm text promises start times
        // are left alone.
        const startTime = getDayStartTime(day, result.routes);
        // A cut-off stays with a day that is still planned work; a day
        // rebuilt from history drops it — the record isn't refit to a plan.
        const returnBy = preserveOrder ? null : (result.routes.find(r => r.day === day)?.returnBy ?? null);
        const indices = stops
          .map(stop => matrixIndexByKey.get(stop.id ? `id:${stop.id}` : `name:${stop.name}`))
          .filter((index): index is number => typeof index === 'number');

        if (indices.length === 0) {
          return {
            day,
            facilities: [],
            sequence: [],
            totalMiles: 0,
            totalDriveTime: 0,
            totalVisitTime: 0,
            totalTime: 0,
            startTime,
            endTime: startTime,
            lastFacilityDepartureTime: startTime,
            segments: [],
            returnBy,
          };
        }

        const dayRoute = preserveOrder
          ? calculateDayRoute(matrixFacilities, indices, distanceMatrix, 0, startTime, settings.lunch_break_minutes || 0)
          : rebuildDayRoute(matrixFacilities, indices, distanceMatrix, 0, startTime, settings.lunch_break_minutes || 0);

        return {
          ...dayRoute,
          day,
          facilities: dayRoute.facilities.map(routeFacility => ({
            ...routeFacility,
            index: stableIndexByLocal.get(routeFacility.index) ?? routeFacility.index,
          })),
          sequence: dayRoute.sequence.map(index => stableIndexByLocal.get(index) ?? index),
          returnBy,
        };
      }).sort((a, b) => a.day - b.day);

      const totalMiles = newRoutes.reduce((sum, r) => sum + r.totalMiles, 0);
      const totalDriveTime = newRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
      const totalVisitTime = newRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
      const totalTime = newRoutes.reduce((sum, r) => sum + r.totalTime, 0);

      const movedNames = newRoutes.flatMap(route => route.facilities.flatMap(routeFacility => {
        const live = routeFacility.id
          ? facilities.find(facility => facility.id === routeFacility.id)
          : facilities.find(facility => facility.name === routeFacility.name);
        return live && live.day_assignment !== route.day ? [live.name] : [];
      }));

      // Pre-arm the passive deadline guard with this exact plan. A day that
      // was really driven 7 AM to 8 PM overruns almost any "leave for home
      // base by" cut-off, and refitDeadlines answers an overrun by repacking
      // every day from the deadline onward — which would immediately shuffle
      // the stops we just placed in recorded order and put the day cards
      // back at odds with the summary. Deadlines still apply to everything
      // the user does after this; they just don't get to overrule history.
      lastRefitSignatureRef.current = refitSignature(newRoutes);

      const saved = await persistEditedResult({
        routes: newRoutes,
        totalDays: newRoutes.length,
        totalMiles,
        totalFacilities: matrixFacilities.length,
        totalDriveTime,
        totalVisitTime,
        totalTime,
      });
      if (!saved) throw new Error('The route could not be saved.');
      return movedNames;
      });
      if (applied) flashMovedFacilities(applied);
    } catch (err) {
      console.error('[RouteResults] Error applying visit order to day lists:', err);
      alert(`Failed to rebuild the day lists: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      setIsApplyingVisitDays(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDrop = async (targetDay: number) => {
    if (!draggedFacility || !accountId) return;
    if (routeEditBusy) {
      setDraggedFacility(null);
      alert(ROUTE_BUSY_MESSAGE);
      return;
    }

    try {
      const facility = draggedFacility.facilityId
        ? facilities.find(candidate => candidate.id === draggedFacility.facilityId)
        : facilities.find(candidate => candidate.name === draggedFacility.facilityName);
      if (!facility) return;

      // Skip if dropping on the same day
      if (draggedFacility.fromDay === targetDay) {
        setDraggedFacility(null);
        return;
      }

      if (!onMoveFacility) {
        throw new Error('Route editing is not available from this view.');
      }
      const moved = await onMoveFacility(facility.id, draggedFacility.fromDay, targetDay);
      if (!moved) throw new Error('The route could not be updated.');
      setDraggedFacility(null);
    } catch (err) {
      console.error('Error reassigning facility:', err);
      alert('Failed to reassign facility');
    }
  };
  // If showOnlySettings is true, only show the settings panel
  if (showOnlySettings) {
    return (
      <div className="relative">
        {isRefreshing && (
          <ModalPortal>
          <div className="fixed inset-0 bg-black bg-opacity-50 z-[2000] flex items-center justify-center">
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-2xl p-8 max-w-sm mx-4 text-center transition-colors duration-200">
              <div className="mb-4 flex justify-center">
                <Route className="w-16 h-16 text-blue-600 dark:text-blue-400 animate-bounce" />
              </div>
              <h3 className="text-xl font-semibold text-gray-800 dark:text-white dark:text-white mb-2">Updating Route</h3>
              <p className="text-gray-600 dark:text-gray-300">Optimizing your route with new settings...</p>
              <div className="mt-6 flex justify-center gap-1">
                <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '0ms' }}></div>
                <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '150ms' }}></div>
                <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '300ms' }}></div>
              </div>
            </div>
          </div>
          </ModalPortal>
        )}
        {settings && (
          <div className="relative z-[60] w-full overflow-visible transition-all duration-200 sm:w-auto">
            <div className={`grid items-center gap-2 sm:flex sm:flex-nowrap sm:items-center sm:justify-end ${onConfigureHomeBase ? 'grid-cols-[auto_minmax(0,1fr)] min-[420px]:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)]' : 'grid-cols-1 min-[360px]:grid-cols-2'}`}>
              {onConfigureHomeBase && (
                <button
                  type="button"
                  onClick={onConfigureHomeBase}
                  aria-label="Home base settings"
                  title="Home base settings"
                  data-contextual-help="Home base settings"
                  className="relative inline-flex h-10 w-10 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 transition-colors hover:border-blue-500 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:hover:border-blue-400"
                >
                  <Home className="h-4 w-4" aria-hidden="true" />
                  <span className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-blue-600 text-white ring-2 ring-white dark:ring-gray-800">
                    <Pencil className="h-2.5 w-2.5" aria-hidden="true" />
                  </span>
                </button>
              )}
              <div className="relative min-w-0 shrink-0" ref={routeActionsRef}>
                <button
                  type="button"
                  onClick={() => setShowRouteActionsMenu(current => !current)}
                  className="inline-flex h-10 sm:h-9 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-gray-300 bg-white px-3 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:hover:bg-gray-700 sm:w-auto"
                  aria-haspopup="menu"
                  aria-expanded={showRouteActionsMenu}
                >
                  <Route className="h-4 w-4" />
                  <span className="sm:hidden">Actions</span>
                  <span className="hidden sm:inline">Route actions</span>
                  <ChevronDown className={`h-4 w-4 transition-transform ${showRouteActionsMenu ? 'rotate-180' : ''}`} />
                </button>

                {showRouteActionsMenu && (
                  <div
                    role="menu"
                    aria-label="Route actions"
                    className="absolute left-0 sm:left-auto sm:right-0 top-full z-[100] mt-2 w-60 overflow-hidden rounded-xl border border-gray-200 bg-white py-1 shadow-xl dark:border-gray-700 dark:bg-gray-800"
                  >
                    {onSaveCurrentRoute && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowRouteActionsMenu(false);
                          setShowSaveRoutePopup(true);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                      >
                        <Save className="h-4 w-4" /> Save route
                      </button>
                    )}
                    {onLoadRoute && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowRouteActionsMenu(false);
                          setShowLoadRoutePopup(true);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                      >
                        <FolderOpen className="h-4 w-4" /> Load saved route
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowRouteActionsMenu(false);
                        setShowExportPopup(true);
                      }}
                      className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                    >
                      <Download className="h-4 w-4" /> Export route
                    </button>
                    {effectiveKind !== 'custom' && planRouteProgress?.resetRouteStatus && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowRouteActionsMenu(false);
                          setResetSuccessMessage('');
                          setShowResetRouteStatus(true);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-red-700 hover:bg-red-600 hover:text-white dark:text-red-300 dark:hover:bg-red-600 dark:hover:text-white"
                      >
                        <RefreshCw className="h-4 w-4" /> Reset route status
                      </button>
                    )}
                    {onConfigureHomeBase && (
                      <>
                        <div className="my-1 border-t border-gray-200 dark:border-gray-700" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setShowRouteActionsMenu(false);
                            onConfigureHomeBase();
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                        >
                          <Home className="h-4 w-4" /> Home base
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              <button
                ref={refreshDialogTriggerRef}
                type="button"
                onClick={() => setShowRefreshOptions(true)}
                className="col-span-full inline-flex h-10 sm:h-9 w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-blue-600 px-3.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 active:scale-[0.98] min-[420px]:col-span-1 sm:w-auto"
              >
                <Settings className="h-4 w-4" />
                <span>Update route</span>
              </button>
            </div>
          </div>
        )}
        {/* Portaled to document.body: this panel lives inside the
            #main-stats-cards section, which is `relative z-50` and therefore
            creates a stacking context. Inside it, no z-index can rise above
            the sticky nav (z-[70]) — the nav painted over this dialog. */}
        {showRefreshOptions && tempSettings && (
          <ModalPortal>
          <div
            className="fixed inset-0 z-[9999] flex items-end justify-center overflow-hidden bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
            onClick={() => {
              setShowRefreshOptions(false);
              setShowAdvanced(false);
            }}
          >
            <div
              ref={refreshDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="update-route-dialog-title"
              className="flex max-h-[100dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-gray-200/80 bg-white shadow-2xl transition-colors duration-200 dark:border-white/10 dark:bg-gray-900 sm:max-h-[calc(100dvh-2rem)] sm:rounded-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div className="shrink-0 border-b border-gray-200/80 bg-gray-50/70 px-4 py-4 dark:border-gray-800 dark:bg-gray-800/50 sm:px-6">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3.5">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 ring-1 ring-blue-600/15 dark:bg-blue-500/15 dark:text-blue-400 dark:ring-blue-400/25">
                      <Route className="h-5 w-5" />
                    </div>
                    <div>
                      <h3 id="update-route-dialog-title" className="text-base font-semibold tracking-tight text-gray-900 dark:text-white sm:text-lg">
                        Update route
                      </h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Choose the stops and timing rules for this route.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowRefreshOptions(false)}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-gray-400 transition-colors hover:bg-gray-200/70 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700/70 dark:hover:text-white"
                    aria-label="Close Update route"
                  >
                    <XIcon className="h-5 w-5" />
                  </button>
                </div>

                {/* Live Route Context Strip */}
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-gray-700 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-200 dark:ring-gray-700">
                    <MapPin className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                    {routeStopCount ?? result.totalFacilities} stops · {result.totalDays} {result.totalDays === 1 ? 'day' : 'days'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-gray-700 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-200 dark:ring-gray-700">
                    <Clock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    {effectiveKind === 'spcc_inspection'
                      ? 'SPCC Inspection'
                      : effectiveKind === 'spcc_plan'
                        ? 'SPCC Plan'
                        : effectiveKind === 'ldar'
                          ? 'LDAR Survey'
                          : effectiveKind === 'custom'
                            ? 'Custom Survey'
                            : 'All Surveys'}
                  </span>
                  {homeBase?.address && (
                    <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-xs text-gray-600 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-700">
                      <Home className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500" />
                      <span className="max-w-[180px] truncate sm:max-w-[240px]">{homeBase.address}</span>
                      {onConfigureHomeBase && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowRefreshOptions(false);
                            onConfigureHomeBase();
                          }}
                          className="ml-0.5 font-semibold text-blue-600 hover:text-blue-500 dark:text-blue-400 dark:hover:text-blue-300"
                        >
                          Edit
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </div>

              {/* Scrollable Body */}
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
                {/* 1. Included Stops */}
                <section aria-labelledby="route-stop-scope-heading" className="space-y-2.5">
                  <div>
                    <h4 id="route-stop-scope-heading" className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                      Included stops
                    </h4>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                      Marker visibility never changes route membership. Replacing stops happens only when you apply this dialog.
                    </p>
                  </div>
                  <div className={`grid gap-2.5 ${onUseAllEligible ? 'sm:grid-cols-2' : 'grid-cols-1'}`}>
                    <label
                      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-all ${
                        routeScopeChoice === 'current'
                          ? 'border-blue-500 bg-blue-50/70 ring-1 ring-blue-500/20 dark:border-blue-400/80 dark:bg-blue-500/10 dark:ring-blue-400/20'
                          : 'border-gray-200/90 bg-gray-50/40 hover:border-gray-300 hover:bg-gray-50 dark:border-gray-800 dark:bg-gray-800/40 dark:hover:border-gray-700 dark:hover:bg-gray-800/70'
                      }`}
                    >
                      <input
                        type="radio"
                        name="route-stop-scope"
                        value="current"
                        checked={routeScopeChoice === 'current'}
                        onChange={() => setRouteScopeChoice('current')}
                        className="mt-0.5 h-4 w-4 shrink-0 border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span className="min-w-0">
                        <strong className="block text-sm font-semibold text-gray-900 dark:text-white">
                          {routeScopeIsSubset ? 'Keep current stops' : 'Use all eligible facilities'}
                        </strong>
                        <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                          {routeScopeIsSubset
                            ? `${routeStopCount ?? result.totalFacilities} stops from your selected list`
                            : `${routeStopCount ?? result.totalFacilities} current stops. Eligibility is checked again when you rebuild.`}
                        </span>
                      </span>
                    </label>
                    {onUseAllEligible && (
                      <label
                        className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-all ${
                          routeScopeChoice === 'all'
                            ? 'border-blue-500 bg-blue-50/70 ring-1 ring-blue-500/20 dark:border-blue-400/80 dark:bg-blue-500/10 dark:ring-blue-400/20'
                            : 'border-gray-200/90 bg-gray-50/40 hover:border-gray-300 hover:bg-gray-50 dark:border-gray-800 dark:bg-gray-800/40 dark:hover:border-gray-700 dark:hover:bg-gray-800/70'
                        }`}
                      >
                        <input
                          type="radio"
                          name="route-stop-scope"
                          value="all"
                          checked={routeScopeChoice === 'all'}
                          onChange={() => setRouteScopeChoice('all')}
                          className="mt-0.5 h-4 w-4 shrink-0 border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="min-w-0">
                          <strong className="block text-sm font-semibold text-gray-900 dark:text-white">Use all eligible</strong>
                          <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                            Rebuild from every facility eligible for this survey mode
                          </span>
                        </span>
                      </label>
                    )}
                  </div>
                  {excludedCount > 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        setShowRefreshOptions(false);
                        await handleRestoreExcluded();
                      }}
                      className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-emerald-300/80 bg-emerald-50/70 px-3.5 py-2 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100/80 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                    >
                      <Undo2 className="h-3.5 w-3.5" /> Restore {excludedCount} excluded
                    </button>
                  )}
                </section>

                {effectiveKind === 'spcc_plan' && planRouteProgress && (
                  <section aria-labelledby="outing-progress-heading" className="rounded-xl border border-gray-200/80 bg-gray-50/70 p-3.5 dark:border-gray-800 dark:bg-gray-800/50">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <h4 id="outing-progress-heading" className="text-xs font-semibold text-gray-900 dark:text-white">Outing progress</h4>
                        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                          {planRouteProgress.runId
                            ? `${planRouteProgress.completedCount ?? 0} of ${planRouteProgress.totalCount ?? routeStopCount ?? 0} current stops completed`
                            : currentRouteId
                              ? 'Starts automatically when the first stop is marked done'
                              : 'Save this route before tracking an outing'}
                        </p>
                        <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">Facility photo status and photo history are never reset here.</p>
                      </div>
                    </div>
                  </section>
                )}

                {/* 2. Daily Capacity Limits */}
                <section className="space-y-2.5">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Daily limits
                  </h4>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {/* Max Facilities / Day */}
                    <div
                      className={`rounded-xl border p-3.5 transition-all ${
                        tempSettings.use_facilities_constraint
                          ? 'border-blue-500/50 bg-blue-50/30 dark:border-blue-500/35 dark:bg-blue-950/20'
                          : 'border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <label htmlFor="refresh-use-facilities" className="flex cursor-pointer items-start gap-2.5">
                          <input
                            type="checkbox"
                            id="refresh-use-facilities"
                            checked={tempSettings.use_facilities_constraint}
                            onChange={(e) => setTempSettings({
                              ...tempSettings,
                              use_facilities_constraint: e.target.checked,
                            })}
                            className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                          <span>
                            <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                              <MapPin className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                              Maximum Facilities Per Day
                            </span>
                            <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                              Cap stops scheduled per day
                            </span>
                          </span>
                        </label>
                      </div>
                      <div className="mt-3 flex items-center gap-2">
                        <div className="relative min-w-0 flex-1">
                          <input
                            type="number"
                            min="1"
                            max="50"
                            value={tempSettings.max_facilities_per_day}
                            onChange={(e) => setTempSettings({
                              ...tempSettings,
                              max_facilities_per_day: parseInt(e.target.value) || 8,
                            })}
                            disabled={!tempSettings.use_facilities_constraint}
                            className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-14 text-sm font-medium tabular-nums text-gray-900 shadow-sm transition-colors focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400 dark:disabled:border-gray-800 dark:disabled:bg-gray-800/70 dark:disabled:text-gray-500"
                          />
                          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                            stops
                          </span>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {[6, 8, 10, 12].map(preset => {
                          const active = tempSettings.use_facilities_constraint && tempSettings.max_facilities_per_day === preset;
                          return (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setTempSettings({
                                ...tempSettings,
                                use_facilities_constraint: true,
                                max_facilities_per_day: preset,
                              })}
                              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                              }`}
                            >
                              {preset}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Max Hours / Day */}
                    <div
                      className={`rounded-xl border p-3.5 transition-all ${
                        tempSettings.use_hours_constraint
                          ? 'border-blue-500/50 bg-blue-50/30 dark:border-blue-500/35 dark:bg-blue-950/20'
                          : 'border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <label htmlFor="refresh-use-hours" className="flex cursor-pointer items-start gap-2.5">
                          <input
                            type="checkbox"
                            id="refresh-use-hours"
                            checked={tempSettings.use_hours_constraint}
                            onChange={(e) => setTempSettings({
                              ...tempSettings,
                              use_hours_constraint: e.target.checked,
                            })}
                            className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                          <span>
                            <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                              <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                              Maximum Hours Per Day
                            </span>
                            <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                              Total drive time + visit time combined
                            </span>
                          </span>
                        </label>
                      </div>
                      <div className="mt-3 flex items-center gap-2">
                        <div className="relative min-w-0 flex-1">
                          <input
                            type="number"
                            min="1"
                            max="24"
                            step="0.5"
                            value={tempSettings.max_hours_per_day}
                            onChange={(e) => setTempSettings({
                              ...tempSettings,
                              max_hours_per_day: parseFloat(e.target.value) || 8,
                            })}
                            disabled={!tempSettings.use_hours_constraint}
                            className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-14 text-sm font-medium tabular-nums text-gray-900 shadow-sm transition-colors focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400 dark:disabled:border-gray-800 dark:disabled:bg-gray-800/70 dark:disabled:text-gray-500"
                          />
                          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                            hours
                          </span>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {[6, 8, 10, 12].map(preset => {
                          const active = tempSettings.use_hours_constraint && tempSettings.max_hours_per_day === preset;
                          return (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setTempSettings({
                                ...tempSettings,
                                use_hours_constraint: true,
                                max_hours_per_day: preset,
                              })}
                              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                active
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                              }`}
                            >
                              {preset}h
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </section>

                {/* 3. Onsite Visit Duration */}
                <section className="space-y-2.5">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Onsite Visit Duration
                  </h4>
                  <div className={`grid grid-cols-1 gap-3 ${effectiveKind === 'all' || effectiveKind === 'custom' ? (canAccessLdarMode ? 'sm:grid-cols-3' : 'sm:grid-cols-2') : ''}`}>
                    {(effectiveKind === 'all' || effectiveKind === 'custom' || effectiveKind === 'spcc_inspection') && (
                      <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <div>
                            <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                              <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                              SPCC Inspection (min)
                            </label>
                            <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Time at each site in Inspections mode</p>
                          </div>
                          <div className={`relative ${effectiveKind === 'spcc_inspection' ? 'sm:w-32' : 'w-full'}`}>
                            <input
                              type="number"
                              min="5"
                              max="480"
                              value={tempSettings.inspection_visit_duration_minutes ?? 30}
                              onChange={(e) => setTempSettings({
                                ...tempSettings,
                                inspection_visit_duration_minutes: parseInt(e.target.value) || 30,
                              })}
                              className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-11 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                            />
                            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                              min
                            </span>
                          </div>
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {[15, 30, 45, 60].map(mins => (
                            <button
                              key={mins}
                              type="button"
                              onClick={() => setTempSettings({ ...tempSettings, inspection_visit_duration_minutes: mins })}
                              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                (tempSettings.inspection_visit_duration_minutes ?? 30) === mins
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                              }`}
                            >
                              {mins}m
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {(effectiveKind === 'all' || effectiveKind === 'custom' || effectiveKind === 'spcc_plan') && (
                      <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <div>
                            <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                              <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                              SPCC Plan (min)
                            </label>
                            <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Time at each site in Plans mode</p>
                          </div>
                          <div className={`relative ${effectiveKind === 'spcc_plan' ? 'sm:w-32' : 'w-full'}`}>
                            <input
                              type="number"
                              min="5"
                              max="480"
                              value={tempSettings.plan_visit_duration_minutes ?? 60}
                              onChange={(e) => setTempSettings({
                                ...tempSettings,
                                plan_visit_duration_minutes: parseInt(e.target.value) || 60,
                              })}
                              className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-11 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                            />
                            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                              min
                            </span>
                          </div>
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {[30, 45, 60, 90].map(mins => (
                            <button
                              key={mins}
                              type="button"
                              onClick={() => setTempSettings({ ...tempSettings, plan_visit_duration_minutes: mins })}
                              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                (tempSettings.plan_visit_duration_minutes ?? 60) === mins
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                              }`}
                            >
                              {mins}m
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {canAccessLdarMode && (effectiveKind === 'all' || effectiveKind === 'custom' || effectiveKind === 'ldar') && (
                      <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <div>
                            <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                              <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                              LDAR Survey (min)
                            </label>
                            <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Time at each site in LDAR mode</p>
                          </div>
                          <div className={`relative ${effectiveKind === 'ldar' ? 'sm:w-32' : 'w-full'}`}>
                            <input
                              type="number"
                              min="5"
                              max="480"
                              value={tempSettings.ldar_visit_duration_minutes ?? 45}
                              onChange={(e) => setTempSettings({
                                ...tempSettings,
                                ldar_visit_duration_minutes: parseInt(e.target.value) || 45,
                              })}
                              className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-11 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                            />
                            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                              min
                            </span>
                          </div>
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {[15, 30, 45, 60, 90].map(mins => (
                            <button
                              key={mins}
                              type="button"
                              onClick={() => setTempSettings({ ...tempSettings, ldar_visit_duration_minutes: mins })}
                              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                (tempSettings.ldar_visit_duration_minutes ?? 45) === mins
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                              }`}
                            >
                              {mins}m
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                {/* 4. Workday Constraints (Compact 2x2 Grid) */}
                <section className="space-y-2.5">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    Workday Constraints
                  </h4>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {/* Start Time */}
                    <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                      <label htmlFor="update-route-start-time" className="flex cursor-pointer items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                        <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                        Start Time for All Days
                      </label>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Departure time from home base each day</p>
                      <input
                        id="update-route-start-time"
                        type="time"
                        value={tempSettings.start_time || '08:00'}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          start_time: e.target.value || '08:00',
                        })}
                        className="mt-2.5 w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                      />
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {[
                          { label: '7:00 AM', value: '07:00' },
                          { label: '7:30 AM', value: '07:30' },
                          { label: '8:00 AM', value: '08:00' },
                          { label: '8:30 AM', value: '08:30' },
                        ].map(opt => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, start_time: opt.value })}
                            className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              (tempSettings.start_time || '08:00') === opt.value
                                ? 'bg-blue-600 text-white'
                                : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Return to Home Base By */}
                    <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                      <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                        <Home className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                        Return to Home Base By
                      </label>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                        Hard arrival deadline (includes return drive)
                      </p>
                      <div className="relative mt-2.5">
                        <input
                          type="time"
                          value={tempSettings.return_by_time ?? ''}
                          onChange={(e) => setTempSettings({
                            ...tempSettings,
                            return_by_time: e.target.value || '',
                          })}
                          className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                        />
                        {(tempSettings.return_by_time ?? '') !== '' && (
                          <button
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, return_by_time: '' })}
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                            title="Clear"
                          >
                            <XIcon className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {seasonalReturnBy ? (
                          <button
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, return_by_time: seasonalReturnBy })}
                            className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              tempSettings.return_by_time === seasonalReturnBy
                                ? 'bg-amber-500 text-white'
                                : 'bg-amber-50 text-amber-800 ring-1 ring-amber-300/60 hover:bg-amber-100 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-400/25 dark:hover:bg-amber-500/25'
                            }`}
                          >
                            Use sunset ({seasonalReturnByLabel} · {getSeasonLabel()})
                          </button>
                        ) : (
                          <span className="text-[11px] text-gray-400 dark:text-gray-500">Leave empty for no deadline</span>
                        )}
                      </div>
                    </div>

                    {/* Lunch / Break Time */}
                    <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                      <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                        <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                        Lunch / Break Time (minutes)
                      </label>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Added at the midpoint of each day's route</p>
                      <div className="relative mt-2.5">
                        <input
                          type="number"
                          min="0"
                          max="120"
                          step="5"
                          value={tempSettings.lunch_break_minutes ?? 0}
                          onChange={(e) => setTempSettings({
                            ...tempSettings,
                            lunch_break_minutes: parseInt(e.target.value) || 0,
                          })}
                          className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                        />
                        {(tempSettings.lunch_break_minutes ?? 0) > 0 && (
                          <button
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, lunch_break_minutes: 0 })}
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                            title="Clear"
                          >
                            <XIcon className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {[
                          { label: 'None', value: 0 },
                          { label: '30m', value: 30 },
                          { label: '45m', value: 45 },
                          { label: '60m', value: 60 },
                        ].map(opt => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, lunch_break_minutes: opt.value })}
                            className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              (tempSettings.lunch_break_minutes ?? 0) === opt.value
                                ? 'bg-blue-600 text-white'
                                : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Max Drive Time / Day */}
                    <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                      <label className="flex items-center justify-between gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                        <span className="flex items-center gap-1.5">
                          <Navigation className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                          Max Drive Time Per Day
                        </span>
                        {(tempSettings.max_drive_time_minutes ?? 0) > 0 && (
                          <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                            {Math.floor((tempSettings.max_drive_time_minutes ?? 0) / 60)}h {(tempSettings.max_drive_time_minutes ?? 0) % 60}m
                          </span>
                        )}
                      </label>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Daily driving cap in minutes (0 = no limit)</p>
                      <div className="relative mt-2.5">
                        <input
                          type="number"
                          min="0"
                          max="720"
                          step="15"
                          value={tempSettings.max_drive_time_minutes ?? 0}
                          onChange={(e) => setTempSettings({
                            ...tempSettings,
                            max_drive_time_minutes: parseInt(e.target.value) || 0,
                          })}
                          className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                        />
                        {(tempSettings.max_drive_time_minutes ?? 0) > 0 && (
                          <button
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, max_drive_time_minutes: 0 })}
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                            title="Clear"
                          >
                            <XIcon className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {[
                          { label: 'No limit', value: 0 },
                          { label: '3h', value: 180 },
                          { label: '4h', value: 240 },
                          { label: '5h', value: 300 },
                        ].map(opt => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setTempSettings({ ...tempSettings, max_drive_time_minutes: opt.value })}
                            className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition-colors ${
                              (tempSettings.max_drive_time_minutes ?? 0) === opt.value
                                ? 'bg-blue-600 text-white'
                                : 'bg-white text-gray-600 ring-1 ring-gray-200/80 hover:text-gray-900 dark:bg-gray-800 dark:text-gray-400 dark:ring-gray-700 dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                {/* 5. Advanced Clustering Options */}
                {(() => {
                  const t = tempSettings.clustering_tightness ?? 0.75;
                  const b = tempSettings.cluster_balance_weight ?? 0.35;
                  const isPreset = (pt: number, pb: number) => Math.abs(t - pt) < 0.05 && Math.abs(b - pb) < 0.05;
                  const activePresetLabel = isPreset(0.8, 0.3)
                    ? 'Tight Loops'
                    : isPreset(0.65, 0.5)
                      ? 'Balanced'
                      : isPreset(0.3, 0.8)
                        ? 'Even Days'
                        : isPreset(0.9, 0.1)
                          ? 'Minimal Driving'
                          : `${Math.round(t * 100)}% / ${Math.round(b * 100)}%`;

                  return (
                    <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/40">
                      <button
                        type="button"
                        onClick={() => setShowAdvanced(!showAdvanced)}
                        className="flex min-h-11 w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold text-gray-700 transition-colors hover:text-gray-900 dark:text-gray-200 dark:hover:text-white"
                        aria-expanded={showAdvanced}
                      >
                        <span className="flex items-center gap-2">
                          <Settings className="h-4 w-4 text-gray-400 dark:text-gray-500" />
                          <span>Advanced Clustering Options</span>
                        </span>
                        <span className="flex items-center gap-2">
                          <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-gray-600 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-700">
                            {activePresetLabel}
                          </span>
                          {showAdvanced ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
                        </span>
                      </button>

                      {showAdvanced && (
                        <div className="space-y-4 border-t border-gray-200/70 px-4 py-4 dark:border-gray-800">
                          <div>
                            <p className="mb-2 text-xs font-semibold text-gray-600 dark:text-gray-300">Quick Presets</p>
                            <div className="flex flex-wrap gap-2">
                              {[
                                { label: 'Tight Loops', t: 0.8, b: 0.3 },
                                { label: 'Balanced', t: 0.65, b: 0.5 },
                                { label: 'Even Days', t: 0.3, b: 0.8 },
                                { label: 'Minimal Driving', t: 0.9, b: 0.1 },
                              ].map(preset => (
                                <button
                                  key={preset.label}
                                  type="button"
                                  onClick={() => setTempSettings({ ...tempSettings, clustering_tightness: preset.t, cluster_balance_weight: preset.b })}
                                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                                    isPreset(preset.t, preset.b)
                                      ? 'bg-blue-600 text-white shadow-sm'
                                      : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800'
                                  }`}
                                >
                                  {preset.label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="grid gap-4 sm:grid-cols-2">
                            <div>
                              <label className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-gray-700 dark:text-gray-200">
                                <span className="flex items-center gap-1.5">
                                  <span>Geographic Tightness</span>
                                  <span className="relative group">
                                    <Info className="h-3.5 w-3.5 cursor-help text-gray-400" />
                                    <span className="pointer-events-none absolute bottom-full left-0 z-10 mb-2 hidden w-60 rounded-lg bg-gray-900 p-2.5 text-[11px] font-normal text-white shadow-lg group-hover:block dark:ring-1 dark:ring-white/10">
                                      Higher values keep each day's stops geographically compact. Lower values allow wider loops.
                                    </span>
                                  </span>
                                </span>
                                <span className="tabular-nums text-blue-600 dark:text-blue-400">{(t * 100).toFixed(0)}%</span>
                              </label>
                              <input
                                type="range"
                                min="0"
                                max="1"
                                step="0.05"
                                value={t}
                                onChange={(e) => setTempSettings({
                                  ...tempSettings,
                                  clustering_tightness: parseFloat(e.target.value),
                                })}
                                className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-gray-200 accent-blue-600 dark:bg-gray-700"
                              />
                              <div className="mt-1 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                                <span>Looser</span>
                                <span>Balanced</span>
                                <span>Tighter</span>
                              </div>
                            </div>

                            <div>
                              <label className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-gray-700 dark:text-gray-200">
                                <span className="flex items-center gap-1.5">
                                  <span>Day Balance Weight</span>
                                  <span className="relative group">
                                    <Info className="h-3.5 w-3.5 cursor-help text-gray-400" />
                                    <span className="pointer-events-none absolute bottom-full right-0 z-10 mb-2 hidden w-60 rounded-lg bg-gray-900 p-2.5 text-[11px] font-normal text-white shadow-lg group-hover:block dark:ring-1 dark:ring-white/10">
                                      Lower values favor nearby geography; higher values equalize stop counts across days.
                                    </span>
                                  </span>
                                </span>
                                <span className="tabular-nums text-blue-600 dark:text-blue-400">{(b * 100).toFixed(0)}%</span>
                              </label>
                              <input
                                type="range"
                                min="0"
                                max="1"
                                step="0.05"
                                value={b}
                                onChange={(e) => setTempSettings({
                                  ...tempSettings,
                                  cluster_balance_weight: parseFloat(e.target.value),
                                })}
                                className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-gray-200 accent-blue-600 dark:bg-gray-700"
                              />
                              <div className="mt-1 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                                <span>Geography</span>
                                <span>Balanced</span>
                                <span>Even Days</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>

              {/* Sticky Footer */}
              <div className="shrink-0 space-y-3 border-t border-gray-200/80 bg-gray-50/70 px-4 py-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] dark:border-gray-800 dark:bg-gray-800/50 sm:px-6">
                <p className="text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
                  {routeScopeChoice === 'all'
                    ? 'Rebuilds the route with all currently eligible facilities. Outing accomplishments and photo history stay preserved.'
                    : routeScopeIsSubset
                      ? 'Re-optimizing keeps these selected stops; Refresh schedule only updates clock times in place. Outing and photo history stay preserved.'
                      : 'Rebuilds from eligible facilities (or refreshes clock times in place). Outing accomplishments and photo history stay preserved.'}
                </p>
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
                  <button
                    type="button"
                    onClick={() => {
                      setShowRefreshOptions(false);
                      setShowAdvanced(false);
                    }}
                    className="min-h-11 rounded-xl border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 dark:hover:text-white sm:mr-auto"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={routeScopeChoice !== 'current'}
                    onClick={handleRefreshTimesOnly}
                    className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-blue-300 bg-blue-50/60 px-4 text-sm font-semibold text-blue-700 transition-colors hover:bg-blue-100/80 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-transparent disabled:text-gray-400 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-300 dark:hover:bg-blue-500/20 dark:disabled:border-gray-800 dark:disabled:text-gray-600"
                    title={routeScopeChoice === 'current' ? 'Keep current days & stop order, and recalculate arrival/departure times only' : 'Choose Keep current stops to refresh timing only'}
                  >
                    <Clock className="h-4 w-4" />
                    Refresh schedule only
                  </button>
                  <button
                    type="button"
                    onClick={handleRefreshWithSettings}
                    className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-500"
                  >
                    <RefreshCw className="h-4 w-4" />
                    {routeScopeChoice === 'all' || !routeScopeIsSubset ? 'Rebuild eligible route' : 'Re-optimize route'}
                  </button>
                </div>
              </div>
            </div>
          </div>
          </ModalPortal>
        )}

        <ResetRouteStatusModal
          open={showResetRouteStatus}
          routeName={currentRouteName}
          teamNumber={teamNumber}
          stopCount={routeStopCount ?? result.totalFacilities}
          defaultScope={effectiveKind === 'spcc_inspection' || effectiveKind === 'spcc_plan' || effectiveKind === 'ldar' ? effectiveKind : 'all'}
          canReset={Boolean(currentRouteId && accountId && teamNumber)}
          offline={planRouteProgress?.isOnline === false}
          resetting={Boolean(planRouteProgress?.resetting)}
          error={planRouteProgress?.error}
          onClose={() => { if (!planRouteProgress?.resetting) setShowResetRouteStatus(false); }}
          onReset={async (scope, requestId) => {
            if (!planRouteProgress?.resetRouteStatus) return;
            await planRouteProgress.resetRouteStatus(scope, requestId);
            setShowResetRouteStatus(false);
            setResetSuccessMessage('Route status reset. Both maps and the route list now use the committed status.');
          }}
        />
        <p className="sr-only" aria-live="polite">{resetSuccessMessage}</p>

        {/* Export Routes Popup */}
        {showExportPopup && (
          <ModalPortal>
          <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-[2000] p-4"
            onClick={() => setShowExportPopup(false)}
          >
            <div
              className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full transition-colors duration-200"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-4 border-b dark:border-gray-600 flex items-center justify-between">
                <h3 className="text-xl font-bold text-gray-900 dark:text-white dark:text-white">Export Routes</h3>
                <button
                  onClick={() => setShowExportPopup(false)}
                  className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                >
                  <Undo2 className="w-5 h-5 text-gray-500 dark:text-gray-400" />
                </button>
              </div>
              <div className="p-4 bg-white dark:bg-gray-800">
                <ExportRoutes result={result} facilities={facilities} homeBase={homeBase} />
              </div>
            </div>
          </div>
          </ModalPortal>
        )}

        {/* Save Route Popup — Update vs Save as New when a route is loaded */}
        {showSaveRoutePopup && onSaveCurrentRoute && (
          <SaveRouteDialog
            initialName={currentRouteName ?? saveName}
            loadedRouteName={currentRouteName}
            onSave={async (name, mode) => {
              const success = await onSaveCurrentRoute(name, mode);
              if (success !== false) {
                setSaveName('');
                setShowSaveRoutePopup(false);
              }
            }}
            onCancel={() => {
              setSaveName('');
              setShowSaveRoutePopup(false);
            }}
          />
        )}

        {/* Load Route Popup */}
        {showLoadRoutePopup && onLoadRoute && accountId && (
          <ModalPortal>
          <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-[2000] p-4"
            onClick={() => setShowLoadRoutePopup(false)}
          >
            <div
              className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-2xl w-full transition-colors duration-200"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-4 border-b dark:border-gray-700 flex items-center justify-between">
                <h3 className="text-xl font-bold text-gray-900 dark:text-white">Load Saved Route</h3>
                <button
                  onClick={() => setShowLoadRoutePopup(false)}
                  className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                >
                  <Undo2 className="w-5 h-5 text-gray-500 dark:text-gray-400" />
                </button>
              </div>
              <div className="p-4">
                <SavedRoutesManager
                  accountId={accountId}
                  currentRouteId={currentRouteId}
                  onRouteRenamed={onRouteRenamed}
                  onLoadRoute={async (route) => {
                    const loaded = await onLoadRoute(route);
                    if (loaded === false) return false;
                    setShowLoadRoutePopup(false);
                    return true;
                  }}
                  onSaveCurrentRoute={onSaveCurrentRoute
                    ? (name) => onSaveCurrentRoute(name, 'update')
                    : undefined}
                  autoOpen={true}
                  hideButtons={true}
                />
              </div>
            </div>
          </div>
          </ModalPortal>
        )}
      </div>
    );
  }

  return (
    <div className="relative space-y-4 lg:space-y-5">
      {isRefreshing && (
        <ModalPortal>
        <div className="fixed inset-0 bg-black bg-opacity-50 z-[2000] flex items-center justify-center">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-2xl p-8 max-w-sm mx-4 text-center transition-colors duration-200">
            <div className="mb-4 flex justify-center">
              <Route className="w-16 h-16 text-blue-600 dark:text-blue-400 animate-bounce" />
            </div>
            <h3 className="text-xl font-semibold text-gray-800 dark:text-white mb-2">Updating Route</h3>
            <p className="text-gray-600 dark:text-gray-300">Optimizing your route with new settings...</p>
            <div className="mt-6 flex justify-center gap-1">
              <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '0ms' }}></div>
              <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '150ms' }}></div>
              <div className="w-2 h-2 bg-blue-600 dark:bg-blue-400 rounded-full animate-pulse" style={{ animationDelay: '300ms' }}></div>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
      {!showOnlyRouteList && settings && (
        <div className="bg-white/50 dark:bg-gray-800/40 backdrop-blur-2xl backdrop-saturate-150 rounded-xl shadow-[0_8px_32px_rgba(0,0,0,0.06)] border border-white/40 dark:border-white/[0.08] px-4 py-2.5 transition-all duration-200">
          <div className="flex flex-wrap items-center justify-end gap-2">
            {excludedCount > 0 && (
              <button
                onClick={handleRestoreExcluded}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25 dark:border-emerald-500/20 rounded-lg hover:bg-emerald-500/25 dark:hover:bg-emerald-500/20 transition-all"
                title={`Restore ${excludedCount} excluded facilit${excludedCount === 1 ? 'y' : 'ies'}`}
              >
                <Undo2 className="w-3.5 h-3.5" />
                <span>Restore {excludedCount}</span>
              </button>
            )}
            <button
              onClick={() => setShowRefreshOptions(true)}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-blue-600 to-blue-700 rounded-xl hover:from-blue-700 hover:to-blue-800 shadow-[0_2px_8px_rgba(59,130,246,0.3)] hover:shadow-[0_4px_12px_rgba(59,130,246,0.4)] transition-all active:scale-[0.98]"
            >
              <Settings className="w-4 h-4" />
              <span>Update Route</span>
            </button>
          </div>
        </div>
      )}

      {listSelectionMode && selectedFacilityNames.size > 0 && (
        <div className="flex flex-col gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 transition-colors duration-200 dark:border-blue-700 dark:bg-blue-900/30 sm:flex-row sm:items-center sm:justify-between sm:p-4">
          <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
            <p className="text-sm font-medium text-blue-900 dark:text-blue-200">
              {selectedFacilityNames.size} facilit{selectedFacilityNames.size === 1 ? 'y' : 'ies'} selected
            </p>
            <select
              value={effectiveBulkTargetDay}
              onChange={(e) => setBulkReassignTargetDay(Number(e.target.value))}
              className="w-full rounded-md border border-blue-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-blue-600 dark:bg-gray-700 dark:text-white sm:w-auto"
            >
              {result.routes.map(r => (
                <option key={r.day} value={r.day} className="bg-white dark:bg-gray-700 text-gray-900 dark:text-white">Move to Day {r.day}</option>
              ))}
              <option value={nextAvailableRouteDay} className="bg-white dark:bg-gray-700 text-gray-900 dark:text-white">Move to New Day {nextAvailableRouteDay}</option>
            </select>
            <div className="grid grid-cols-2 gap-2 sm:flex">
              <button
                onClick={handleBulkReassign}
                disabled={routeEditBusy}
                className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Apply
              </button>
              <button
                onClick={() => setSelectedFacilityNames(new Set())}
                className="whitespace-nowrap rounded-md bg-gray-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-gray-600"
              >
                Clear Selection
              </button>
            </div>
          </div>
        </div>
      )}

      {routeVisitSummary.length > 0 && (
        <section className="bg-white dark:bg-gray-800 rounded-xl shadow-md border border-gray-200 dark:border-gray-700 overflow-hidden">
          {/* Wraps rather than crushes: the header carries a title, a count
              and an action, which is more than a phone-width row holds. */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 px-4 py-3 dark:border-gray-700 sm:px-5 sm:py-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                <Route className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                Visit Route Summary
              </h2>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {effectiveKind === 'spcc_plan'
                  ? 'Actual completion order for this outing, independent of planned days'
                  : 'Actual order recorded from Photos Taken, independent of planned days'}
              </p>
            </div>
            <div className="flex w-full items-center gap-2 sm:w-auto sm:shrink-0">
              <span className="rounded-full bg-blue-100 dark:bg-blue-900/40 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300">
                {routeVisitSummary.length} visited
              </span>
              {/* Pushes the record back onto the plan: the day lists get
                  rebuilt from these timestamps instead of the other way
                  round. */}
              <button
                onClick={applyVisitOrderToDayLists}
                disabled={routeEditBusy}
                title="Rewrite the day lists so each stop sits on the day it was actually visited, in the order the photos were taken"
                className="inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-blue-500/25 bg-blue-500/10 px-3 py-2 text-xs font-medium text-blue-700 transition-all hover:bg-blue-500/20 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-500/20 dark:text-blue-300 sm:flex-none"
              >
                {isApplyingVisitDays ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CalendarClock className="w-3.5 h-3.5" />
                )}
                <span>{isApplyingVisitDays ? 'Rebuilding…' : 'Apply to Day Lists'}</span>
              </button>
            </div>
          </div>
          <div className="overflow-x-auto px-4 py-4 sm:px-5 sm:py-5">
            <div className="flex flex-col md:flex-row md:min-w-max">
              {routeVisitSummary.map(({ event, facility, observedDay }, index) => (
                <div key={event.id} className="flex md:flex-1 md:min-w-[180px] items-start gap-3 md:gap-0">
                  <div className="flex md:flex-col items-center md:items-stretch md:flex-1">
                    <div className="flex items-center md:items-start">
                      <div className="w-8 h-8 rounded-full bg-blue-600 text-white flex items-center justify-center text-sm font-bold shadow-sm shrink-0">
                        {index + 1}
                      </div>
                      {index < routeVisitSummary.length - 1 && (
                        <div className="hidden md:block h-0.5 flex-1 bg-blue-200 dark:bg-blue-800 mt-4" />
                      )}
                    </div>
                    <div className="ml-3 md:ml-0 md:mt-3 md:pr-4">
                      <button
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setDayActionsPopover(null);
                          setVisitActionsPopover({
                            facility,
                            anchorEl: e.currentTarget as HTMLElement,
                            visitedAt: event.visited_at,
                          });
                        }}
                        className="text-left font-semibold text-blue-700 dark:text-blue-300 hover:underline"
                      >
                        {facility.name}
                      </button>
                      {/* Observed day, not facility.day_assignment — see
                          routeVisitSummary. The number counts distinct dates
                          in the visit log, so it always agrees with the
                          timestamp printed next to it. */}
                      <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                        Day {observedDay} · {formatVisitDateTime(event.visited_at)}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Survey Type Selector - hidden when rendered above map via App.tsx */}
      {!showOnlyRouteList && (
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-4 mb-4 transition-colors duration-200">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ClipboardList className="w-5 h-5 text-blue-600 dark:text-blue-400" />
              <span className="font-medium text-gray-800 dark:text-white">Survey Type</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {(() => {
                const counts = getSurveyTypeCounts();
                return (
                  <>
                    <button
                      onClick={() => setSurveyType('all')}
                      className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${surveyType === 'all'
                        ? 'bg-blue-600 text-white'
                        : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                        }`}
                    >
                      All Facilities
                    </button>
                    <div className="relative group/inspection">
                      <button
                        onClick={() => setSurveyType('spcc_inspection')}
                        className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors flex items-center gap-2 ${effectiveKind === 'spcc_inspection'
                          ? 'bg-blue-600 text-white'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                      >
                        <FileText className="w-4 h-4" />
                        SPCC Inspections
                        {counts.inspectionInRouteCount > 0 && (
                          <span className={`px-1.5 py-0.5 rounded-full text-xs whitespace-nowrap ${effectiveKind === 'spcc_inspection' ? 'bg-blue-500' : 'bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-200'}`}>
                            {counts.inspectionInRouteCount}
                          </span>
                        )}
                        {counts.inspectionPastDueCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full text-xs bg-red-500 text-white whitespace-nowrap">
                            {counts.inspectionPastDueCount} overdue
                          </span>
                        )}
                      </button>
                      <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 opacity-0 pointer-events-none group-hover/inspection:opacity-100 transition-opacity duration-200 z-[9999]">
                        <div className="px-4 py-3 bg-white/90 dark:bg-gray-800/90 backdrop-blur-xl backdrop-saturate-150 text-xs rounded-xl shadow-[0_8px_32px_rgba(0,0,0,0.15)] border border-white/50 dark:border-white/10 w-64">
                          <div className="font-semibold text-gray-900 dark:text-white mb-1.5">SPCC Inspections</div>
                          <div className="space-y-1 text-gray-600 dark:text-gray-300 leading-relaxed">
                            <div className="flex items-start gap-2">
                              <span className="shrink-0 mt-0.5 w-1.5 h-1.5 rounded-full bg-blue-500" />
                              <span><strong>{counts.inspectionInRouteCount}</strong> of {counts.inspectionCount} needing inspection are in this route</span>
                            </div>
                            {counts.inspectionPastDueCount > 0 && (
                              <div className="flex items-start gap-2">
                                <span className="shrink-0 mt-0.5 w-1.5 h-1.5 rounded-full bg-red-500" />
                                <span><strong>{counts.inspectionPastDueCount}</strong> overdue — last inspected over 1 year ago or never inspected</span>
                              </div>
                            )}
                          </div>
                          <div className="absolute left-1/2 -translate-x-1/2 top-full w-2 h-2 rotate-45 bg-white/90 dark:bg-gray-800/90 border-r border-b border-white/50 dark:border-white/10" />
                        </div>
                      </div>
                    </div>
                    <div className="relative group/plan">
                      <button
                        onClick={() => setSurveyType('spcc_plan')}
                        className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors flex items-center gap-2 ${effectiveKind === 'spcc_plan'
                          ? 'bg-blue-600 text-white'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                      >
                        <FileCheck className="w-4 h-4" />
                        SPCC Plans
                        {counts.planInRouteCount > 0 && (
                          <span className={`px-1.5 py-0.5 rounded-full text-xs whitespace-nowrap ${effectiveKind === 'spcc_plan' ? 'bg-blue-500' : 'bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-200'}`}>
                            {counts.planInRouteCount}
                          </span>
                        )}
                        {counts.planPastDueCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded-full text-xs bg-red-500 text-white whitespace-nowrap">
                            {counts.planPastDueCount} overdue
                          </span>
                        )}
                      </button>
                      <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 opacity-0 pointer-events-none group-hover/plan:opacity-100 transition-opacity duration-200 z-[9999]">
                        <div className="px-4 py-3 bg-white/90 dark:bg-gray-800/90 backdrop-blur-xl backdrop-saturate-150 text-xs rounded-xl shadow-[0_8px_32px_rgba(0,0,0,0.15)] border border-white/50 dark:border-white/10 w-64">
                          <div className="font-semibold text-gray-900 dark:text-white mb-1.5">SPCC Plans</div>
                          <div className="space-y-1 text-gray-600 dark:text-gray-300 leading-relaxed">
                            <div className="flex items-start gap-2">
                              <span className="shrink-0 mt-0.5 w-1.5 h-1.5 rounded-full bg-blue-500" />
                              <span><strong>{counts.planInRouteCount}</strong> of {counts.planCount} needing attention are in this route</span>
                            </div>
                            {counts.planPastDueCount > 0 && (
                              <div className="flex items-start gap-2">
                                <span className="shrink-0 mt-0.5 w-1.5 h-1.5 rounded-full bg-red-500" />
                                <span><strong>{counts.planPastDueCount}</strong> overdue — expired or missed the 6-month filing deadline</span>
                              </div>
                            )}
                          </div>
                          <div className="absolute left-1/2 -translate-x-1/2 top-full w-2 h-2 rotate-45 bg-white/90 dark:bg-gray-800/90 border-r border-b border-white/50 dark:border-white/10" />
                        </div>
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
          {surveyType !== 'all' && (() => {
            const c = getSurveyTypeCounts();
            return (
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                {effectiveKind === 'spcc_inspection'
                  ? `Showing ${c.inspectionInRouteCount} of ${c.inspectionCount} facilities needing yearly SPCC inspection (${c.inspectionPastDueInRouteCount} overdue in route, ${c.inspectionPastDueCount} overdue total).`
                  : effectiveKind === 'ldar'
                    ? `Showing ${c.ldarInRouteCount} of ${c.ldarCount} facilities needing LDAR monitoring or leak repair (${c.ldarPastDueInRouteCount} urgent in route, ${c.ldarPastDueCount} urgent total).`
                    : `Showing ${c.planInRouteCount} of ${c.planCount} facilities needing SPCC plan attention (${c.planPastDueInRouteCount} overdue in route, ${c.planPastDueCount} overdue total).`}
              </p>
            );
          })()}
        </div>
      )}

      <div
        className="flex items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-2 shadow-sm dark:border-gray-700 dark:bg-gray-800"
        role="toolbar"
        aria-label="Route day tools"
      >
        <div className="flex gap-2">
          <button
            onClick={handleToggleListSelectionMode}
            className={`group relative flex min-h-10 min-w-10 items-center justify-center rounded-md p-2 transition-colors sm:gap-2 sm:px-4 sm:py-2 ${listSelectionMode
              ? 'bg-blue-600 text-white hover:bg-blue-700'
              : 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-600'
              }`}
            title={listSelectionMode ? 'Exit Selection Mode' : 'Select Facilities'}
          >
            {listSelectionMode ? <CheckSquare className="w-5 h-5 sm:w-4 sm:h-4" /> : <Square className="w-5 h-5 sm:w-4 sm:h-4" />}
            <span className="hidden sm:inline">{listSelectionMode ? 'Exit Selection Mode' : 'Select Facilities'}</span>
          </button>
          <button
            onClick={handleReoptimizeDays}
            disabled={routeEditBusy}
            className="group relative flex min-h-10 min-w-10 items-center justify-center rounded-md bg-teal-600 p-2 text-white transition-colors hover:bg-teal-700 disabled:cursor-not-allowed disabled:bg-gray-400 dark:bg-teal-700 dark:hover:bg-teal-600 sm:gap-2 sm:px-4 sm:py-2"
            title="Refresh times and route order within each day, keeping day assignments and removing completed facilities"
          >
            {isReoptimizing ? (
              <div className="animate-spin rounded-full h-5 w-5 sm:h-4 sm:w-4 border-b-2 border-white"></div>
            ) : (
              <RefreshCw className="w-5 h-5 sm:w-4 sm:h-4" />
            )}
            <span className="hidden sm:inline">{isReoptimizing ? 'Refreshing...' : 'Refresh Times'}</span>
          </button>
        </div>
        <button
          onClick={handleAddDay}
          disabled={routeEditBusy}
          className="group relative flex min-h-10 min-w-10 items-center justify-center rounded-md bg-green-600 p-2 text-white transition-colors hover:bg-green-700 disabled:cursor-not-allowed disabled:bg-gray-400 sm:gap-2 sm:px-4 sm:py-2"
          title="Add Day"
        >
          <Plus className="w-5 h-5 sm:w-4 sm:h-4" />
          <span className="hidden sm:inline">Add Day</span>
        </button>
      </div>

      <div className="space-y-4">
        {result.routes
          // Empty days (`facilities.length === 0`) are kept in the list so
          // the user can see + delete them. The previous filter dropped any
          // day with no visible facilities in non-"all" survey modes, which
          // hid days the user just created via Add Day. The non-"all" mode
          // filter is now scoped to days that actually have facilities.
          .filter(route =>
            route.facilities.length === 0 ||
            surveyType === 'all' ||
            route.facilities.some(f => isFacilityVisible(f.name, f.id))
          )
          .map((route) => (
            <div
              key={route.day}
              className="bg-white dark:bg-gray-800 rounded-lg shadow-md overflow-hidden transition-colors duration-200"
              onDragOver={handleDragOver}
              onDrop={() => handleDrop(route.day)}
            >
              <div
                className="relative cursor-pointer bg-gradient-to-r from-blue-500 to-blue-600 px-4 py-3 text-white transition-colors hover:from-blue-600 hover:to-blue-700 sm:px-5 sm:py-4"
                onClick={() => toggleDayCollapse(route.day)}
              >
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                    <h3 className="text-lg font-semibold">Day {route.day}</h3>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        const times: Record<number, string> = {};
                        result.routes.forEach(r => {
                          // Seed from the start each day is saved with, so a
                          // day the user doesn't touch keeps its own time.
                          times[r.day] = r.startTime || settings?.start_time || '08:00';
                        });
                        setTempDayStartTimes(times);
                        setShowStartTimeModal(true);
                      }}
                      className="flex items-center gap-1 rounded-md bg-white/20 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-white/30"
                      title="Set day start times"
                    >
                      <Clock className="w-3 h-3" />
                      <span>{formatTimeTo12Hour(getDayStartTime(route.day))}</span>
                    </button>
                    {/* Delete button for empty days only — Add Day creates
                        the day so the user has somewhere to drop facilities;
                        Delete reverses that when the day is no longer needed.
                        Hidden the moment any facility lands on the day. */}
                    {route.facilities.length === 0 && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteDay(route.day);
                        }}
                        disabled={routeEditBusy}
                        className="flex items-center gap-1 whitespace-nowrap rounded-md bg-red-500/20 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-red-500/40 disabled:cursor-not-allowed disabled:opacity-50"
                        title={`Delete Day ${route.day}`}
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Delete Day</span>
                      </button>
                    )}
                    {collapsedDays.has(route.day) ? (
                      <ChevronDown className="w-5 h-5" />
                    ) : (
                      <ChevronUp className="w-5 h-5" />
                    )}
                  </div>

                  <div className="grid w-full grid-cols-2 gap-x-3 gap-y-1.5 text-xs sm:grid-cols-3 lg:flex lg:w-auto lg:flex-wrap lg:items-center lg:justify-end lg:gap-x-4 lg:gap-y-1 lg:text-sm">
                    <span className="flex items-center gap-1 whitespace-nowrap">
                      <MapPin className="w-4 h-4" />
                      {(() => {
                        const visibleStopCount = route.facilities.filter(f => isFacilityVisible(f.name, f.id)).length;
                        return `${visibleStopCount} ${visibleStopCount === 1 ? 'stop' : 'stops'}`;
                      })()}
                    </span>
                    <span className="flex items-center gap-1 whitespace-nowrap">
                      <TrendingUp className="w-4 h-4" />
                      {route.totalMiles.toFixed(1)} mi
                    </span>
                    <span className="flex items-center gap-1 whitespace-nowrap" title="Driving time">
                      <Navigation className="w-4 h-4" />
                      {formatHoursMinutes(route.totalDriveTime)} drive
                    </span>
                    <span className="flex items-center gap-1 whitespace-nowrap" title="Visit/inspection time">
                      <CheckCircle className="w-4 h-4" />
                      {formatHoursMinutes(route.totalVisitTime)} visits
                    </span>
                    <span className="flex items-center gap-1 whitespace-nowrap" title="Total workday time (drive + visits + breaks)">
                      <Clock className="w-4 h-4" />
                      {formatHoursMinutes(route.totalTime)} total
                    </span>
                  </div>
                </div>
                <div className="mt-3 flex flex-col gap-2 border-t border-white/15 pt-3 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
                    {(() => {
                      // Get departure time from last facility (for sunset calculation)
                      // and the home-base arrival time (for the displayed end of day —
                      // includes the return drive). Two distinct values now: sunset
                      // is keyed off "leaving last facility" because that's when the
                      // crew is still in the field. The day-summary line shows the
                      // home-arrival time so "Return by 4 PM" actually matches what
                      // the user reads on the bar.
                      const lastDepartureTime = route.lastFacilityDepartureTime || route.endTime || '';
                      const homeArrivalTime = route.endTime || lastDepartureTime;

                      return (
                        <>
                          <div className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-blue-100" title={`Leave home ${formatTimeTo12Hour(route.startTime)} → leave last facility ${formatTimeTo12Hour(lastDepartureTime)} → home by ${formatTimeTo12Hour(homeArrivalTime)}`}>
                            <span>{formatTimeTo12Hour(route.startTime)} –</span>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                openReturnByModal(route.day);
                              }}
                              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-white transition-colors ${dayReturnByTimes[route.day] ? 'bg-white/25 font-semibold' : 'hover:bg-white/20'}`}
                              title={`Set the latest Day ${route.day} may leave its last site for home base`}
                            >
                              <span>home by {formatTimeTo12Hour(homeArrivalTime)}</span>
                              {dayReturnByTimes[route.day] && (
                                <span className="inline-flex items-center gap-0.5">
                                  <Home className="w-3 h-3" />
                                  <span>leave by {formatTimeTo12Hour(dayReturnByTimes[route.day])}</span>
                                </span>
                              )}
                            </button>
                          </div>
                          {(() => {

                            // Calculate sunset for the first facility location
                            const firstFacility = route.facilities[0];
                            if (!firstFacility || !lastDepartureTime) return null;

                            // Real solar sunset for this facility on today's
                            // date — see utils/sunset.ts. The old inline
                            // month-bucket version was off by up to ~90 min.
                            const { sunsetMinutes: rawSunsetMinutes } = getSunTimes(
                              Number(firstFacility.latitude),
                              Number(firstFacility.longitude)
                            );

                            // Parse end time (supports 24h 'HH:MM' and 12h 'H:MM AM/PM', plus post-midnight wraparound)
                            const parseClockMinutes = (clock: string): number => {
                              const upper = clock.trim().toUpperCase();
                              const isPM = upper.includes('PM');
                              const isAM = upper.includes('AM');
                              const clean = upper.replace(/\s*(AM|PM)\s*$/, '');
                              const [hStr, mStr] = clean.split(':');
                              let h = parseInt(hStr || '0', 10);
                              const m = parseInt(mStr || '0', 10);
                              if (isPM && h < 12) h += 12;
                              if (isAM && h === 12) h = 0;
                              return h * 60 + m;
                            };
                            const startMinutes = route.startTime ? parseClockMinutes(route.startTime) : 480;
                            const rawEndMinutes = parseClockMinutes(lastDepartureTime);
                            const endTimeInMinutes = rawEndMinutes < startMinutes ? rawEndMinutes + 1440 : rawEndMinutes;

                            // Apply sunset offset from settings
                            const sunsetOffsetMinutes = settings?.sunset_offset_minutes ?? 0;
                            const sunsetInMinutes = rawSunsetMinutes + sunsetOffsetMinutes;
                            const minutesUntilSunset = sunsetInMinutes - endTimeInMinutes;

                            let icon = '';
                            let bgColor = '';
                            let textColor = '';
                            let label = '';

                            if (minutesUntilSunset < 0) {
                              icon = '🌙';
                              bgColor = 'bg-red-500';
                              textColor = 'text-white';
                              label = 'After sunset';
                            } else if (minutesUntilSunset < 60) {
                              icon = '🌅';
                              bgColor = 'bg-orange-400';
                              textColor = 'text-white';
                              label = 'Near sunset';
                            } else {
                              icon = '☀️';
                              bgColor = 'bg-green-500';
                              textColor = 'text-white';
                              label = 'Before sunset';
                            }

                            return (
                              <div className={`px-2 py-1 ${bgColor} ${textColor} rounded text-xs font-semibold flex items-center gap-1`} title={`Leaving last facility: ${formatTimeTo12Hour(lastDepartureTime)}`}>
                                <span>{icon}</span>
                                <span>{label}</span>
                              </div>
                            );
                          })()}
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>

              {!collapsedDays.has(route.day) && (
                <div className="px-4 py-4 sm:p-6">
                  {route.facilities.length === 0 ? (
                    <div className="text-center py-8 text-gray-500 dark:text-gray-400">
                      <MapPin className="w-12 h-12 mx-auto mb-2 text-gray-300 dark:text-gray-600" />
                      <p className="text-sm">No facilities assigned to this day</p>
                      <p className="text-xs mt-1">Drag facilities here or use the selection tool to assign them</p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {route.segments.map((segment, segmentIndex) => ({
                        segment,
                        stopNumber: segment.to === 'Home Base' ? null : segmentIndex + 1,
                        routeFacility: segment.to === 'Home Base'
                          ? undefined
                          : route.facilities[segmentIndex],
                      })).filter(({ segment, routeFacility }) => {
                        // Always show home base segments
                        if (segment.from === 'Home Base' || segment.to === 'Home Base') {
                          return true;
                        }
                        // Filter based on visibility settings and survey type
                        const facilityName = segment.to;
                        return isFacilityVisible(facilityName, routeFacility?.id);
                      }).map(({ segment, stopNumber, routeFacility }, index) => {
                        // Only the return-home row lacks a facility. The first
                        // stop's row has from === 'Home Base' but its
                        // DESTINATION is a real facility — treating it as a
                        // home-base row skipped its facility lookup, so the
                        // first stop never got the photos-taken strikethrough,
                        // camera icon, drag handle, or selection checkbox.
                        const isHomeBaseSegment = segment.to === 'Home Base';
                        const facility = isHomeBaseSegment || !routeFacility
                          ? undefined
                          : facilities.find(candidate =>
                              routeFacility.id
                                ? candidate.id === routeFacility.id
                                : candidate.name === routeFacility.name
                            );
                        const isSelected = facility
                          ? selectedFacilityNames.has(`id:${facility.id}`)
                          : false;
                        const routeStop = facility
                          ? planRouteProgress?.stopsByFacilityId.get(facility.id)
                          : undefined;
                        const photosTaken = effectiveKind === 'spcc_plan'
                          ? routeStop?.status === 'completed'
                          : Boolean(facility?.photos_taken);
                        const routeRenderModel = facility ? getFacilityRouteRenderModel(facility) : null;
                        const inspectionComplianceCurrent = facility
                          ? hasValidInspection(facility.name, facility.id)
                          : false;

                        return (
                          <div
                            key={index}
                            className={`flex items-start gap-2 sm:gap-3 ${!isHomeBaseSegment && listSelectionMode ? 'cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 p-2 rounded' : ''} ${isSelected ? 'bg-blue-50 dark:bg-blue-900/30' : ''}`}
                            draggable={!isHomeBaseSegment && Boolean(facility) && !routeEditBusy}
                            onDragStart={() => facility && handleDragStart(facility, route.day)}
                            onClick={() => {
                              if (listSelectionMode && facility) {
                                handleToggleFacilitySelection(facility);
                              }
                            }}
                          >
                            {listSelectionMode && facility && (
                              <div className="flex-shrink-0 mt-1" onClick={(e) => e.stopPropagation()}>
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => handleToggleFacilitySelection(facility)}
                                  className="w-5 h-5 text-blue-600 rounded cursor-pointer"
                                />
                              </div>
                            )}
                            <div className="flex-shrink-0 w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300 flex items-center justify-center text-sm font-semibold">
                              {segment.to === 'Home Base' ? (
                                <Navigation className="w-4 h-4" />
                              ) : (
                                stopNumber ?? index + 1
                              )}
                            </div>

                            <div className="min-w-0 flex-1">
                              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    {segment.to === 'Home Base' ? (
                                      /* The return-to-home row doubles as the
                                         "be back by" control for this day —
                                         mirror of the start-time button in
                                         the header, but for the other end of
                                         the day. */
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openReturnByModal(route.day);
                                        }}
                                        className="flex items-center gap-1.5 font-medium text-gray-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                                        title={`Set the latest Day ${route.day} may leave its last site for home base`}
                                      >
                                        <span>→ Home Base</span>
                                        <Clock className="w-3.5 h-3.5 opacity-50" />
                                      </button>
                                    ) : (
                                      <p
                                        className={`font-medium text-blue-600 hover:text-blue-800 cursor-pointer transition-colors duration-500 ${photosTaken ? 'line-through text-gray-500 dark:text-gray-400' : ''} ${recentlyMovedNames.has(segment.to) ? 'bg-yellow-100 dark:bg-yellow-900/50 rounded px-1.5 -mx-1.5 animate-pulse' : ''}`}
                                        onClick={(e) => {
                                          if (facility) openDayActionsPopoverForFacility(facility, e);
                                        }}
                                        onContextMenu={(e) => {
                                          if (facility) openDayActionsPopoverForFacility(facility, e);
                                        }}
                                        title="Click to reassign or view details"
                                      >
                                        {segment.to}
                                      </p>
                                    )}
                                    {segment.to === 'Home Base' && dayReturnByTimes[route.day] && (
                                      <span
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-xs font-semibold"
                                        title="Day is packed to fit this cut-off; the drive home may run past it"
                                      >
                                        <Home className="w-3 h-3" />
                                        Leave by {formatTimeTo12Hour(dayReturnByTimes[route.day])}
                                        <button
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            // Dropping the deadline releases the
                                            // cap; the day keeps the sites it
                                            // has until something re-packs it.
                                            void clearDayReturnBy(route.day);
                                          }}
                                          disabled={routeEditBusy}
                                          className="ml-0.5 hover:text-blue-900 dark:hover:text-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
                                          title="Clear this day's deadline"
                                        >
                                          <XIcon className="w-3 h-3" />
                                        </button>
                                      </span>
                                    )}
                                    {/* SPCC Plan Status Badge - show when spcc_plan filter active */}
                                    {effectiveKind === 'spcc_plan' && facility && (
                                      <SPCCStatusBadge facility={facility} showMessage />
                                    )}
                                    {/* In Plans mode this is route-run progress, not the
                                        account-wide facility snapshot. Reopening it cannot
                                        erase the Facilities-tab record or photo history. */}
                                    {segment.to !== 'Home Base' && facility && (() => {
                                      if (effectiveKind === 'spcc_plan' && planRouteProgress) {
                                        const completedOnRoute = routeStop?.status === 'completed';
                                        const isSaving = planRouteProgress.savingFacilityId === facility.id;
                                        return (
                                          <button
                                            type="button"
                                            disabled={isSaving || planRouteProgress.loading || planRouteProgress.schemaUnavailable}
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              void planRouteProgress.setFacilityCompleted(facility.id, !completedOnRoute);
                                            }}
                                            title={
                                              completedOnRoute
                                                ? 'Completed on this outing. Click to reopen this route stop only.'
                                                : facility.photos_taken
                                                  ? 'Photos are already on file. Click to complete this stop for the current outing.'
                                                  : 'Mark photos complete for this outing and add them to the facility record.'
                                            }
                                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                                              completedOnRoute
                                                ? 'bg-green-600 text-white hover:bg-green-700'
                                                : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-600'
                                            }`}
                                          >
                                            {isSaving ? (
                                              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                            ) : (
                                              <Camera className="w-3.5 h-3.5" />
                                            )}
                                            {completedOnRoute ? 'Done this outing' : 'Route pending'}
                                          </button>
                                        );
                                      }
                                      return (
                                        <span
                                          title={facility.photos_taken ? 'Photos taken' : 'Photos not taken'}
                                          className="flex-shrink-0"
                                        >
                                          <Camera className={`w-4 h-4 ${facility.photos_taken ? 'text-green-600' : 'text-gray-300'}`} />
                                        </span>
                                      );
                                    })()}

                                    {/* LDAR stop status badges */}
                                    {effectiveKind === 'ldar' && segment.to !== 'Home Base' && facility && (() => {
                                      const ldarComp = getFacilityLdarCompliance(facility);
                                      const tone =
                                        ldarComp.status === 'overdue'
                                          ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
                                          : ldarComp.status === 'due_soon_30' || ldarComp.status === 'pending_initial'
                                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
                                            : 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300';
                                      return (
                                        <span className="inline-flex items-center gap-1.5 flex-wrap">
                                          {routeRenderModel?.showRouteCheck && (
                                            <span title="Completed on the current LDAR route status">
                                              <CheckCircle className="w-5 h-5 text-green-600 flex-shrink-0" />
                                            </span>
                                          )}
                                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${tone}`}>
                                            <Wind className="w-3 h-3" />
                                            {ldarComp.label}
                                          </span>
                                          {ldarComp.openLeaksCount > 0 && (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300">
                                              <Flame className="w-3 h-3" />
                                              {ldarComp.openLeaksCount} leak{ldarComp.openLeaksCount === 1 ? '' : 's'}
                                            </span>
                                          )}
                                        </span>
                                      );
                                    })()}

                                    {/* Standard inspection icons - show when not filtering by spcc_plan or ldar */}
                                    {effectiveKind !== 'spcc_plan' && effectiveKind !== 'ldar' && segment.to !== 'Home Base' && routeRenderModel?.showRouteCheck && (
                                      <span title="Completed on the current route status">
                                        <CheckCircle className="w-5 h-5 text-green-600 flex-shrink-0" />
                                      </span>
                                    )}
                                    {effectiveKind !== 'spcc_plan' && effectiveKind !== 'ldar' && segment.to !== 'Home Base' && !routeRenderModel?.showRouteCheck && inspectionComplianceCurrent && (
                                      <span title="Inspection is compliant; current route status is pending">
                                        <Info className="w-5 h-5 text-blue-500 flex-shrink-0" />
                                      </span>
                                    )}
                                    {effectiveKind !== 'spcc_plan' && effectiveKind !== 'ldar' && segment.to !== 'Home Base' && !routeRenderModel?.showRouteCheck && !inspectionComplianceCurrent && getInspection(segment.to, facility?.id) && (
                                      <span title="Inspection expired - Reinspection needed">
                                        <AlertCircle className="w-5 h-5 text-orange-500 flex-shrink-0" />
                                      </span>
                                    )}
                                    {effectiveKind !== 'spcc_plan' && effectiveKind !== 'ldar' && segment.to !== 'Home Base' && !routeRenderModel?.showRouteCheck && !inspectionComplianceCurrent && !getInspection(segment.to, facility?.id) && (
                                      <span title="No inspection yet">
                                        <FileText className="w-5 h-5 text-gray-400 flex-shrink-0" />
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                                    <span className="inline-flex items-center gap-1">
                                      <TrendingUp className="w-3 h-3" />
                                      {segment.distance.toFixed(1)} mi
                                    </span>
                                    <span className="mx-2">•</span>
                                    <span className="inline-flex items-center gap-1">
                                      <Clock className="w-3 h-3" />
                                      {Math.round(segment.duration)} mins drive
                                    </span>
                                  </p>
                                </div>
                                <div className="shrink-0 text-left text-xs sm:text-right sm:text-sm">
                                  <p className="text-gray-600 dark:text-gray-400">Arrive: {formatTimeTo12Hour(segment.arrivalTime)}</p>
                                  {segment.to !== 'Home Base' && (
                                    <p className="text-gray-600 dark:text-gray-400">Leave: {formatTimeTo12Hour(segment.departureTime)}</p>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}

        {removedFacilities.length > 0 && (
          <div className="overflow-hidden rounded-lg bg-white shadow-md transition-colors duration-200 dark:bg-gray-800">
            <div
              className="relative cursor-pointer bg-gradient-to-r from-gray-500 to-gray-600 px-4 py-3 text-white transition-colors hover:from-gray-600 hover:to-gray-700 sm:px-6"
              onClick={() => setRemovedCollapsed(!removedCollapsed)}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <h3 className="text-base font-semibold sm:text-lg">Removed Facilities</h3>
                  {removedCollapsed ? (
                    <ChevronDown className="w-5 h-5" />
                  ) : (
                    <ChevronUp className="w-5 h-5" />
                  )}
                </div>

                <div className="flex items-center gap-3 text-xs sm:gap-4 sm:text-sm">
                  <span className="flex items-center gap-1">
                    <XIcon className="w-4 h-4" />
                    {removedFacilities.length} removed
                  </span>
                </div>
              </div>
            </div>

            {!removedCollapsed && (
              <div className="p-4 sm:p-6">
                <div className="mb-4">
                  <button
                    onClick={handleRestoreAllRemoved}
                    disabled={routeEditBusy}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                  >
                    <Undo2 className="w-4 h-4" />
                    Restore All Removed Facilities
                  </button>
                </div>
                <div className="space-y-3">
                  {removedFacilities.map((facility, index) => (
                    <div
                      key={index}
                      className="p-4 border border-gray-200 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-700 hover:border-gray-300 dark:hover:border-gray-500 transition-all"
                    >
                      <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <XIcon className="w-5 h-5 text-gray-600 dark:text-gray-400 flex-shrink-0" />
                          <div className="min-w-0 flex-1">
                            <div className="font-medium text-gray-900 dark:text-white">{facility.name}</div>
                            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                              {(() => {
                                const c = getCoords(facility);
                                return c ? `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}` : 'No Coordinates';
                              })()}
                            </div>
                          </div>
                        </div>
                        <button
                          onClick={() => handleRestoreRemovedFacility(facility.id)}
                          disabled={routeEditBusy}
                          className="flex w-full items-center justify-center gap-1 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-blue-600 dark:hover:bg-blue-700 sm:w-auto"
                        >
                          <Undo2 className="w-3 h-3" />
                          Restore
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {getCompletedFacilities().length > 0 && (
          <div className="overflow-hidden rounded-lg bg-white shadow-md transition-colors duration-200 dark:bg-gray-800">
            <div
              className="relative cursor-pointer bg-gradient-to-r from-green-500 to-green-600 px-4 py-3 text-white transition-colors hover:from-green-600 hover:to-green-700 sm:px-6"
              onClick={() => setCompletedCollapsed(!completedCollapsed)}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <h3 className="text-base font-semibold sm:text-lg">
                    {effectiveKind === 'spcc_plan' ? 'Visited Facilities' : 'Completed Facilities'}
                  </h3>
                  {completedCollapsed ? (
                    <ChevronDown className="w-5 h-5" />
                  ) : (
                    <ChevronUp className="w-5 h-5" />
                  )}
                </div>

                <div className="flex items-center gap-3 text-xs sm:gap-4 sm:text-sm">
                  <span className="flex items-center gap-1">
                    {effectiveKind === 'spcc_plan' ? (
                      <Camera className="w-4 h-4" />
                    ) : (
                      <CheckCircle className="w-4 h-4" />
                    )}
                    {getCompletedFacilities().length}{' '}
                    {effectiveKind === 'spcc_plan' ? 'visited' : 'completed'}
                  </span>
                </div>
              </div>
            </div>

            {!completedCollapsed && (
              <div className="p-4 sm:p-6">
                <div className="space-y-3">
                  {getCompletedFacilities().map((facility, index) => {
                    const inspection = inspections.get(facility.id);
                    const isSelected = selectedFacilityNames.has(`id:${facility.id}`);

                    return (
                      <div
                        key={facility.id || index}
                        className={`p-4 border rounded-lg transition-all ${isSelected
                          ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30 shadow-md'
                          : 'border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 hover:border-gray-300 dark:hover:border-gray-500'
                          }`}
                        onClick={() => {
                          if (listSelectionMode) handleToggleFacilitySelection(facility);
                          else handleFacilityClick(facility.name, undefined, facility.id);
                        }}
                      >
                        <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            {listSelectionMode && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleFacilitySelection(facility);
                                }}
                                className="text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300"
                              >
                                {isSelected ? (
                                  <CheckSquare className="w-5 h-5" />
                                ) : (
                                  <Square className="w-5 h-5" />
                                )}
                              </button>
                            )}
                            {effectiveKind === 'spcc_plan' ? (
                              <PhotosTakenStatusBadge facility={facility} className="flex-shrink-0" />
                            ) : (
                              <CheckCircle className="w-5 h-5 text-green-600 dark:text-green-500 flex-shrink-0" />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="font-medium text-gray-900 dark:text-white">{facility.name}</div>
                              {effectiveKind === 'spcc_plan' ? (
                                facility.field_visit_date && (
                                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                                    Visited: {new Date(facility.field_visit_date + 'T00:00:00').toLocaleDateString()}
                                    {/* field_visit_time is stamped alongside the date when
                                        photos_taken flips true, and is editable on the
                                        facility's General tab. Stored as HH:MM:SS. */}
                                    {facility.field_visit_time &&
                                      ` at ${formatTimeTo12Hour(facility.field_visit_time.slice(0, 5))}`}
                                  </div>
                                )
                              ) : (
                                inspection && (
                                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                                    Inspected: {new Date(inspection.conducted_at).toLocaleDateString()}
                                  </div>
                                )
                              )}
                            </div>
                          </div>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedFacility(facility);
                            }}
                            className="flex w-full items-center justify-center gap-1 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-700 dark:bg-green-600 dark:hover:bg-green-700 sm:w-auto"
                          >
                            <FileText className="w-3 h-3" />
                            View Details
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {visitActionsPopover && (
        <VisitActionsPopover
          // Re-resolve from the live list so the popover shows what was
          // actually persisted after each save, not the snapshot taken when
          // it opened.
          facility={
            facilities.find(f => f.id === visitActionsPopover.facility.id)
              ?? visitActionsPopover.facility
          }
          anchorEl={visitActionsPopover.anchorEl}
          // Re-resolved from the live summary, not the value captured at
          // click: editing the time rewrites the event's visited_at, and
          // re-seeding from the stale capture would redisplay the old time
          // and look like the edit was thrown away.
          visitedAt={
            routeVisitSummary.find(
              entry => entry.facility.id === visitActionsPopover.facility.id
            )?.event.visited_at ?? visitActionsPopover.visitedAt
          }
          onSaved={async () => {
            await loadRouteVisitEvents();
            if (onFacilitiesUpdated) await onFacilitiesUpdated();
          }}
          onClose={() => setVisitActionsPopover(null)}
        />
      )}

      {dayActionsPopover && (
        <DayActionsPopover
          facility={dayActionsPopover.facility}
          x={dayActionsPopover.x}
          y={dayActionsPopover.y}
          routes={result.routes}
          nextRouteDayNumber={nextAvailableRouteDay}
          disabled={routeEditBusy}
          onReassign={(targetDay) => reassignFacilityToDay(dayActionsPopover.facility, targetDay)}
          onViewDetails={() => {
            const f = dayActionsPopover.facility;
            setDayActionsPopover(null);
            if (effectiveKind === 'spcc_plan') {
              setSpccPlanDetailFacility(f);
            } else if (effectiveKind === 'ldar' && canAccessLdarMode) {
              setLdarDetailFacility(f);
            } else {
              setSelectedFacility(f);
            }
          }}
          onClose={() => setDayActionsPopover(null)}
        />
      )}

      {selectedFacility && (
        <FacilityDetailModal
          facility={selectedFacility}
          userId={userId}
          teamNumber={teamNumber}
          accountId={accountId}
          initialTab={forcedTab || (effectiveKind === 'spcc_inspection' ? 'inspections' : effectiveKind === 'spcc_plan' ? 'spcc' : 'general')}
          onClose={() => {
            setSelectedFacility(null);
            setForcedTab(null);
            loadInspections();
          }}
          onShowOnMap={onShowOnMap}
          facilities={facilities}
          allInspections={Array.from(inspections.values())}
          onInspectionRouteStopCompleted={planRouteProgress?.completeInspectionStop}
          onLdarRouteStopCompleted={planRouteProgress?.completeLdarStop}
          onManualInspectionCompletion={planRouteProgress?.recordManualInspectionCompletion}
          onViewNearbyFacility={(facility) => {
            setSelectedFacility(facility);
          }}
        />
      )}

      {ldarDetailFacility && accountId && (
        <LDARFacilityDetailModal
          facility={facilities.find(f => f.id === ldarDetailFacility.id) || ldarDetailFacility}
          accountId={accountId}
          userId={userId}
          onClose={() => setLdarDetailFacility(null)}
          onFacilityUpdated={() => {
            if (onFacilitiesUpdated) onFacilitiesUpdated();
          }}
          onLdarSurveyCompleted={(facId, survId) => {
            void planRouteProgress?.completeLdarStop?.(facId, survId);
          }}
          onOpenGeneralFacilityModal={(fac) => {
            setForcedTab('general');
            setSelectedFacility(fac);
          }}
        />
      )}

      {spccPlanDetailFacility && (
        <SPCCPlanDetailModal
          facility={spccPlanDetailFacility}
          onClose={() => setSpccPlanDetailFacility(null)}
          onFacilitiesChange={() => {
            loadInspections();
            if (onFacilitiesUpdated) onFacilitiesUpdated();
          }}
          onViewInspectionDetails={() => {
            setForcedTab('inspections');
            setSelectedFacility(spccPlanDetailFacility);
          }}
          onViewFacilityDetails={() => {
            setForcedTab('general');
            setSelectedFacility(spccPlanDetailFacility);
          }}
        />
      )}

      {showRefreshOptions && tempSettings && (
        <ModalPortal>
        <div
          className="fixed inset-0 z-[9999] flex items-end justify-center overflow-hidden bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
          onClick={() => {
            setShowRefreshOptions(false);
            setShowAdvanced(false);
          }}
        >
          <div
            ref={refreshDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-route-settings-dialog-title"
            className="flex max-h-[100dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-gray-200/80 bg-white shadow-2xl transition-colors duration-200 dark:border-white/10 dark:bg-gray-900 sm:max-h-[calc(100dvh-2rem)] sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="shrink-0 border-b border-gray-200/80 bg-gray-50/70 px-4 py-4 dark:border-gray-800 dark:bg-gray-800/50 sm:px-6">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 ring-1 ring-blue-600/15 dark:bg-blue-500/15 dark:text-blue-400 dark:ring-blue-400/25">
                    <Route className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 id="update-route-settings-dialog-title" className="text-base font-semibold tracking-tight text-gray-900 dark:text-white sm:text-lg">
                      Update route
                    </h3>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Choose the stops and timing rules for this route.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowRefreshOptions(false)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-gray-400 transition-colors hover:bg-gray-200/70 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700/70 dark:hover:text-white"
                  aria-label="Close Update route"
                >
                  <XIcon className="h-5 w-5" />
                </button>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-gray-700 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-200 dark:ring-gray-700">
                  <MapPin className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                  {routeStopCount ?? result.totalFacilities} stops · {result.totalDays} {result.totalDays === 1 ? 'day' : 'days'}
                </span>
                {homeBase?.address && (
                  <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-white px-2.5 py-1 text-xs text-gray-600 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-700">
                    <Home className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500" />
                    <span className="max-w-[180px] truncate sm:max-w-[240px]">{homeBase.address}</span>
                    {onConfigureHomeBase && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowRefreshOptions(false);
                          onConfigureHomeBase();
                        }}
                        className="ml-0.5 font-semibold text-blue-600 hover:text-blue-500 dark:text-blue-400 dark:hover:text-blue-300"
                      >
                        Edit
                      </button>
                    )}
                  </span>
                )}
              </div>
            </div>

            {/* Body */}
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
              {/* Daily Capacity Limits */}
              <section className="space-y-2.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Daily limits
                </h4>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div
                    className={`rounded-xl border p-3.5 transition-all ${
                      tempSettings.use_facilities_constraint
                        ? 'border-blue-500/50 bg-blue-50/30 dark:border-blue-500/35 dark:bg-blue-950/20'
                        : 'border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/35'
                    }`}
                  >
                    <label htmlFor="route-settings-use-facilities" className="flex cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        id="route-settings-use-facilities"
                        checked={tempSettings.use_facilities_constraint}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          use_facilities_constraint: e.target.checked,
                        })}
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>
                        <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                          <MapPin className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                          Maximum Facilities Per Day
                        </span>
                        <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                          Cap stops scheduled per day
                        </span>
                      </span>
                    </label>
                    <div className="relative mt-3">
                      <input
                        type="number"
                        min="1"
                        max="50"
                        value={tempSettings.max_facilities_per_day}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          max_facilities_per_day: parseInt(e.target.value) || 8,
                        })}
                        disabled={!tempSettings.use_facilities_constraint}
                        className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-14 text-sm font-medium tabular-nums text-gray-900 shadow-sm transition-colors focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400 dark:disabled:border-gray-800 dark:disabled:bg-gray-800/70 dark:disabled:text-gray-500"
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                        stops
                      </span>
                    </div>
                  </div>

                  <div
                    className={`rounded-xl border p-3.5 transition-all ${
                      tempSettings.use_hours_constraint
                        ? 'border-blue-500/50 bg-blue-50/30 dark:border-blue-500/35 dark:bg-blue-950/20'
                        : 'border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/35'
                    }`}
                  >
                    <label htmlFor="route-settings-use-hours" className="flex cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        id="route-settings-use-hours"
                        checked={tempSettings.use_hours_constraint}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          use_hours_constraint: e.target.checked,
                        })}
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>
                        <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                          <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                          Maximum Hours Per Day
                        </span>
                        <span className="mt-0.5 block text-xs text-gray-500 dark:text-gray-400">
                          Total drive time + visit time combined
                        </span>
                      </span>
                    </label>
                    <div className="relative mt-3">
                      <input
                        type="number"
                        min="1"
                        max="24"
                        step="0.5"
                        value={tempSettings.max_hours_per_day}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          max_hours_per_day: parseFloat(e.target.value) || 8,
                        })}
                        disabled={!tempSettings.use_hours_constraint}
                        className="w-full min-w-0 rounded-xl border border-gray-300 bg-white px-3 py-2 pr-14 text-sm font-medium tabular-nums text-gray-900 shadow-sm transition-colors focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400 dark:disabled:border-gray-800 dark:disabled:bg-gray-800/70 dark:disabled:text-gray-500"
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400 dark:text-gray-500">
                        hours
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              {/* Workday Constraints */}
              <section className="space-y-2.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Workday Constraints
                </h4>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                    <label htmlFor="route-settings-start-time" className="flex cursor-pointer items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                      <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      Start Time for All Days
                    </label>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Departure time from home base each day</p>
                    <input
                      id="route-settings-start-time"
                      type="time"
                      value={tempSettings.start_time || '08:00'}
                      onChange={(e) => setTempSettings({
                        ...tempSettings,
                        start_time: e.target.value || '08:00',
                      })}
                      className="mt-2.5 w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                    />
                  </div>

                  <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                    <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                      <Home className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      Return to Home Base By
                    </label>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Hard arrival deadline (includes return drive)</p>
                    <div className="relative mt-2.5">
                      <input
                        type="time"
                        value={tempSettings.return_by_time ?? ''}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          return_by_time: e.target.value || '',
                        })}
                        className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                      />
                      {(tempSettings.return_by_time ?? '') !== '' && (
                        <button
                          type="button"
                          onClick={() => setTempSettings({ ...tempSettings, return_by_time: '' })}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                          title="Clear"
                        >
                          <XIcon className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    {seasonalReturnBy && (
                      <div className="mt-2">
                        <button
                          type="button"
                          onClick={() => setTempSettings({ ...tempSettings, return_by_time: seasonalReturnBy })}
                          className="inline-flex items-center gap-1 rounded-lg bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-300/60 hover:bg-amber-100 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-400/25 dark:hover:bg-amber-500/25"
                        >
                          Use sunset ({seasonalReturnByLabel} · {getSeasonLabel()})
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                    <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                      <Clock className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      Lunch / Break Time (minutes)
                    </label>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Added at the midpoint of each day's route</p>
                    <div className="relative mt-2.5">
                      <input
                        type="number"
                        min="0"
                        max="120"
                        step="5"
                        value={tempSettings.lunch_break_minutes ?? 0}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          lunch_break_minutes: parseInt(e.target.value) || 0,
                        })}
                        className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                      />
                      {(tempSettings.lunch_break_minutes ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => setTempSettings({ ...tempSettings, lunch_break_minutes: 0 })}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                          title="Clear"
                        >
                          <XIcon className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 p-3.5 dark:border-gray-800 dark:bg-gray-800/40">
                    <label className="flex items-center gap-1.5 text-sm font-semibold text-gray-900 dark:text-white">
                      <Navigation className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      Max Drive Time Per Day
                    </label>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Daily driving cap in minutes (0 = no limit)</p>
                    <div className="relative mt-2.5">
                      <input
                        type="number"
                        min="0"
                        max="720"
                        step="15"
                        value={tempSettings.max_drive_time_minutes ?? 0}
                        onChange={(e) => setTempSettings({
                          ...tempSettings,
                          max_drive_time_minutes: parseInt(e.target.value) || 0,
                        })}
                        className="w-full min-w-0 max-w-full rounded-xl border border-gray-300 bg-white px-3 py-2 pr-8 text-sm font-medium tabular-nums text-gray-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/25 dark:border-gray-700 dark:bg-gray-900 dark:text-white dark:focus:border-blue-400"
                      />
                      {(tempSettings.max_drive_time_minutes ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => setTempSettings({ ...tempSettings, max_drive_time_minutes: 0 })}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                          title="Clear"
                        >
                          <XIcon className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </section>

              {/* Advanced Clustering Options */}
              {(() => {
                const t = tempSettings.clustering_tightness ?? 0.75;
                const b = tempSettings.cluster_balance_weight ?? 0.35;
                const isPreset = (pt: number, pb: number) => Math.abs(t - pt) < 0.05 && Math.abs(b - pb) < 0.05;
                const activePresetLabel = isPreset(0.8, 0.3)
                  ? 'Tight Loops'
                  : isPreset(0.65, 0.5)
                    ? 'Balanced'
                    : isPreset(0.3, 0.8)
                      ? 'Even Days'
                      : isPreset(0.9, 0.1)
                        ? 'Minimal Driving'
                        : `${Math.round(t * 100)}% / ${Math.round(b * 100)}%`;

                return (
                  <div className="rounded-xl border border-gray-200/80 bg-gray-50/50 dark:border-gray-800 dark:bg-gray-800/40">
                    <button
                      type="button"
                      onClick={() => setShowAdvanced(!showAdvanced)}
                      className="flex min-h-11 w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold text-gray-700 transition-colors hover:text-gray-900 dark:text-gray-200 dark:hover:text-white"
                      aria-expanded={showAdvanced}
                    >
                      <span className="flex items-center gap-2">
                        <Settings className="h-4 w-4 text-gray-400 dark:text-gray-500" />
                        <span>Advanced Clustering Options</span>
                      </span>
                      <span className="flex items-center gap-2">
                        <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-gray-600 ring-1 ring-gray-200/80 dark:bg-gray-800 dark:text-gray-300 dark:ring-gray-700">
                          {activePresetLabel}
                        </span>
                        {showAdvanced ? <ChevronUp className="h-4 w-4 text-gray-400" /> : <ChevronDown className="h-4 w-4 text-gray-400" />}
                      </span>
                    </button>

                    {showAdvanced && (
                      <div className="space-y-4 border-t border-gray-200/70 px-4 py-4 dark:border-gray-800">
                        <div>
                          <p className="mb-2 text-xs font-semibold text-gray-600 dark:text-gray-300">Quick Presets</p>
                          <div className="flex flex-wrap gap-2">
                            {[
                              { label: 'Tight Loops', t: 0.8, b: 0.3 },
                              { label: 'Balanced', t: 0.65, b: 0.5 },
                              { label: 'Even Days', t: 0.3, b: 0.8 },
                              { label: 'Minimal Driving', t: 0.9, b: 0.1 },
                            ].map(preset => (
                              <button
                                key={preset.label}
                                type="button"
                                onClick={() => setTempSettings({ ...tempSettings, clustering_tightness: preset.t, cluster_balance_weight: preset.b })}
                                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                                  isPreset(preset.t, preset.b)
                                    ? 'bg-blue-600 text-white shadow-sm'
                                    : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800'
                                }`}
                              >
                                {preset.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="grid gap-4 sm:grid-cols-2">
                          <div>
                            <label className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-gray-700 dark:text-gray-200">
                              <span>Geographic Tightness</span>
                              <span className="tabular-nums text-blue-600 dark:text-blue-400">{(t * 100).toFixed(0)}%</span>
                            </label>
                            <input
                              type="range"
                              min="0"
                              max="1"
                              step="0.05"
                              value={t}
                              onChange={(e) => setTempSettings({
                                ...tempSettings,
                                clustering_tightness: parseFloat(e.target.value),
                              })}
                              className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-gray-200 accent-blue-600 dark:bg-gray-700"
                            />
                            <div className="mt-1 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                              <span>Looser</span>
                              <span>Balanced</span>
                              <span>Tighter</span>
                            </div>
                          </div>

                          <div>
                            <label className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-gray-700 dark:text-gray-200">
                              <span>Day Balance Weight</span>
                              <span className="tabular-nums text-blue-600 dark:text-blue-400">{(b * 100).toFixed(0)}%</span>
                            </label>
                            <input
                              type="range"
                              min="0"
                              max="1"
                              step="0.05"
                              value={b}
                              onChange={(e) => setTempSettings({
                                ...tempSettings,
                                cluster_balance_weight: parseFloat(e.target.value),
                              })}
                              className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-gray-200 accent-blue-600 dark:bg-gray-700"
                            />
                            <div className="mt-1 flex justify-between text-[11px] text-gray-500 dark:text-gray-400">
                              <span>Geography</span>
                              <span>Balanced</span>
                              <span>Even Days</span>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Footer */}
            <div className="shrink-0 border-t border-gray-200/80 bg-gray-50/70 px-4 py-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] dark:border-gray-800 dark:bg-gray-800/50 sm:px-6">
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={() => {
                    setShowRefreshOptions(false);
                    setShowAdvanced(false);
                  }}
                  className="min-h-11 rounded-xl border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 dark:hover:text-white sm:mr-auto"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleRefreshTimesOnly}
                  className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-blue-300 bg-blue-50/60 px-4 text-sm font-semibold text-blue-700 transition-colors hover:bg-blue-100/80 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-300 dark:hover:bg-blue-500/20"
                  title="Keep current days & stop order, and recalculate arrival/departure times only"
                >
                  <Clock className="h-4 w-4" />
                  Refresh schedule only
                </button>
                <button
                  type="button"
                  onClick={handleRefreshWithSettings}
                  className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-500"
                  title="Fully re-optimize routes with new constraints"
                >
                  <RefreshCw className="h-4 w-4" />
                  Re-optimize route
                </button>
              </div>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Export Routes Popup */}
      <ResetRouteStatusModal
        open={showResetRouteStatus}
        routeName={currentRouteName}
        teamNumber={teamNumber}
        stopCount={routeStopCount ?? result.totalFacilities}
        defaultScope={effectiveKind === 'spcc_inspection' || effectiveKind === 'spcc_plan' || effectiveKind === 'ldar' ? effectiveKind : 'all'}
        canReset={Boolean(currentRouteId && accountId && teamNumber)}
        offline={planRouteProgress?.isOnline === false}
        resetting={Boolean(planRouteProgress?.resetting)}
        error={planRouteProgress?.error}
        onClose={() => { if (!planRouteProgress?.resetting) setShowResetRouteStatus(false); }}
        onReset={async (scope, requestId) => {
          if (!planRouteProgress?.resetRouteStatus) return;
          await planRouteProgress.resetRouteStatus(scope, requestId);
          setShowResetRouteStatus(false);
          setResetSuccessMessage('Route status reset. Both maps and the route list now use the committed status.');
        }}
      />
      <p className="sr-only" aria-live="polite">{resetSuccessMessage}</p>

      {showExportPopup && (
        <ModalPortal>
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-[2000] p-4"
          onClick={() => setShowExportPopup(false)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full transition-colors duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b dark:border-gray-700 flex items-center justify-between">
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">Export Routes</h3>
              <button
                onClick={() => setShowExportPopup(false)}
                className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
              >
                <Undo2 className="w-5 h-5 text-gray-500 dark:text-gray-400" />
              </button>
            </div>
            <div className="p-4">
              <ExportRoutes result={result} facilities={facilities} homeBase={homeBase} />
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Save Route Popup — Update vs Save as New when a route is loaded */}
      {showSaveRoutePopup && onSaveCurrentRoute && (
        <SaveRouteDialog
          initialName={currentRouteName ?? saveName}
          loadedRouteName={currentRouteName}
          onSave={async (name, mode) => {
            const success = await onSaveCurrentRoute(name, mode);
            if (success !== false) {
              setSaveName('');
              setShowSaveRoutePopup(false);
            }
          }}
          onCancel={() => {
            setSaveName('');
            setShowSaveRoutePopup(false);
          }}
        />
      )}

      {/* Load Route Popup */}
      {showLoadRoutePopup && onLoadRoute && accountId && (
        <ModalPortal>
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-[2000] p-4"
          onClick={() => setShowLoadRoutePopup(false)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-2xl w-full transition-colors duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b dark:border-gray-700 flex items-center justify-between">
              <h3 className="text-xl font-bold text-gray-900 dark:text-white">Load Saved Route</h3>
              <button
                onClick={() => setShowLoadRoutePopup(false)}
                className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
              >
                <Undo2 className="w-5 h-5 text-gray-500 dark:text-gray-400" />
              </button>
            </div>
            <div className="p-4">
              <SavedRoutesManager
                accountId={accountId}
                currentRouteId={currentRouteId}
                onRouteRenamed={onRouteRenamed}
                onLoadRoute={async (route) => {
                  const loaded = await onLoadRoute(route);
                  if (loaded === false) return false;
                  setShowLoadRoutePopup(false);
                  return true;
                }}
                onSaveCurrentRoute={onSaveCurrentRoute
                  ? (name) => onSaveCurrentRoute(name, 'update')
                  : undefined}
                autoOpen={true}
                hideButtons={true}
              />
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Export Surveys Popup */}
      {showExportSurveysPopup && accountId && (
        <ExportSurveys
          facilityIds={Array.from(selectedFacilityIds)}
          facilities={facilities}
          userId={userId}
          accountId={accountId}
          onClose={() => setShowExportSurveysPopup(false)}
        />
      )}

      {/* Per-Day Start Times Modal */}
      {showStartTimeModal && (
        <ModalPortal>
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[2000] flex items-center justify-center p-4" onClick={() => setShowStartTimeModal(false)}>
          <div
            className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-md max-h-full flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Day Start Times</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">Set when you leave homebase each day</p>
              </div>
              <button
                onClick={() => setShowStartTimeModal(false)}
                className="p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                <XIcon className="w-5 h-5 text-gray-500 dark:text-gray-400" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto min-h-0 flex-1 space-y-3">
              {result.routes.map(route => (
                <div key={route.day} className="flex items-center justify-between gap-4 p-3 bg-gray-50 dark:bg-gray-700/50 rounded-xl">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-full bg-blue-500 text-white flex items-center justify-center text-sm font-bold">
                      {route.day}
                    </div>
                    <div>
                      <span className="text-sm font-medium text-gray-900 dark:text-white">Day {route.day}</span>
                      <span className="text-xs text-gray-500 dark:text-gray-400 ml-2">
                        {route.facilities.filter(f => isFacilityVisible(f.name, f.id)).length} stops
                      </span>
                      {dayReturnByTimes[route.day] && (
                        <p className="text-xs text-blue-600 dark:text-blue-400 mt-0.5">
                          Must leave its last site by {formatTimeTo12Hour(dayReturnByTimes[route.day])} — sites refit to what fits
                        </p>
                      )}
                    </div>
                  </div>
                  <input
                    type="time"
                    value={tempDayStartTimes[route.day] || settings?.start_time || '08:00'}
                    onChange={(e) => setTempDayStartTimes(prev => ({ ...prev, [route.day]: e.target.value }))}
                    className="px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  />
                </div>
              ))}
            </div>

            <div className="shrink-0 px-6 py-4 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between gap-3">
              <button
                onClick={() => {
                  const defaultTime = settings?.start_time || '08:00';
                  const resetTimes: Record<number, string> = {};
                  result.routes.forEach(r => { resetTimes[r.day] = defaultTime; });
                  setTempDayStartTimes(resetTimes);
                }}
                className="px-3 py-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                Reset All
              </button>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowStartTimeModal(false)}
                  className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    if (routeEditBusy) {
                      alert(ROUTE_BUSY_MESSAGE);
                      return;
                    }
                    const startTimes = tempDayStartTimes;
                    // The re-clock and its refit are one route edit, and the
                    // refit works from the routes just saved (and these start
                    // times) — not the pre-Apply plan, which it used to save
                    // straight back over the new times.
                    await runLocalEdit(async () => {
                      const savedRoutes = await applyDayStartTimes(startTimes);
                      if (!savedRoutes) return false;
                      setShowStartTimeModal(false);
                      // A later start eats into a deadline day's window, so
                      // re-pack anything that no longer fits. If the refit
                      // bails, the start times above stay saved.
                      const returnByTimes = returnByTimesOf(savedRoutes);
                      if (Object.values(returnByTimes).some(Boolean)) {
                        await runRefitUnlocked(returnByTimes, savedRoutes, false, startTimes);
                      }
                      return true;
                    });
                  }}
                  disabled={routeEditBusy}
                  className="px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 rounded-lg shadow-sm transition-all disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {localEditBusy || isRefitting ? 'Saving…' : 'Apply'}
                </button>
              </div>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Per-Day "Be Back By" Modal — opened from a day's Home Base row. */}
      {returnByModalDay !== null && (() => {
        const route = result.routes.find(r => r.day === returnByModalDay);
        if (!route) return null;

        const elapsedMinutes = getRouteElapsedMinutes(route);
        const startTime = getDayStartTime(route.day);
        // The deadline is about finishing in the field, so everything here is
        // measured against the last facility's departure — the drive home is
        // allowed to run past it.
        const currentLeaveTime = route.lastFacilityDepartureTime || route.endTime || startTime;
        const currentReturnBy = dayReturnByTimes[returnByModalDay];
        const slackMinutes = timeToMinutesLocal(tempReturnByTime) - timeToMinutesLocal(currentLeaveTime);
        // A deadline earlier than the day's own start leaves nowhere to put
        // anything — the day would empty out completely.
        const beforeStart = timeToMinutesLocal(tempReturnByTime) <= timeToMinutesLocal(startTime);

        return (
          <ModalPortal>
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[2000] flex items-center justify-center p-4" onClick={() => !isRefitting && setReturnByModalDay(null)}>
            <div
              className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-md max-h-full flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="shrink-0 px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Leave for Home Base By — Day {route.day}</h3>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                    The latest this day may finish its last site
                  </p>
                </div>
                <button
                  onClick={() => setReturnByModalDay(null)}
                  disabled={isRefitting}
                  className="p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-40"
                >
                  <XIcon className="w-5 h-5 text-gray-500 dark:text-gray-400" />
                </button>
              </div>

              <div className="p-6 space-y-4 overflow-y-auto min-h-0 flex-1">
                <div>
                  <label className="text-sm font-medium text-gray-700 dark:text-gray-200 flex items-center gap-1.5">
                    <Home className="w-4 h-4" />
                    Leave the last site by
                  </label>
                  <input
                    type="time"
                    value={tempReturnByTime}
                    onChange={(e) => setTempReturnByTime(e.target.value)}
                    className="mt-2 w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  />
                </div>

                <div className="p-3 bg-gray-50 dark:bg-gray-700/50 rounded-xl text-sm space-y-1.5">
                  <p className="text-gray-700 dark:text-gray-200">
                    Day {route.day} leaves home at <span className="font-semibold">{formatTimeTo12Hour(startTime)}</span>
                    {' '}and currently finishes its last site at{' '}
                    <span className="font-semibold">{formatTimeTo12Hour(currentLeaveTime)}</span>
                    {' '}({route.facilities.length} {route.facilities.length === 1 ? 'site' : 'sites'},{' '}
                    {Math.floor(elapsedMinutes / 60)}h {elapsedMinutes % 60}m including the drive home).
                  </p>
                  {!beforeStart && slackMinutes > 0 && (
                    <p className="text-gray-600 dark:text-gray-300 text-xs flex items-start gap-1.5">
                      <TrendingUp className="w-4 h-4 flex-shrink-0 mt-px text-green-600" />
                      About {Math.floor(slackMinutes / 60)}h {slackMinutes % 60}m of room — the nearest sites from later
                      days get pulled forward to fill it, and the days behind them shift up.
                    </p>
                  )}
                  {!beforeStart && slackMinutes < 0 && (
                    <p className="text-gray-600 dark:text-gray-300 text-xs flex items-start gap-1.5">
                      <Navigation className="w-4 h-4 flex-shrink-0 mt-px text-orange-500" />
                      About {Math.floor(-slackMinutes / 60)}h {-slackMinutes % 60}m too long — whatever doesn't fit moves
                      back into the following days.
                    </p>
                  )}
                  {beforeStart && (
                    <p className="text-red-600 dark:text-red-400 text-xs font-medium flex items-start gap-1.5">
                      <AlertCircle className="w-4 h-4 flex-shrink-0 mt-px" />
                      That's at or before this day's {formatTimeTo12Hour(startTime)} departure — nothing would fit, and
                      every site would move to a later day.
                    </p>
                  )}
                  <p className="text-gray-500 dark:text-gray-400 text-xs">
                    The start time doesn't move, and the drive home may still run past this time. Days left with no
                    sites are deleted and the rest renumber.
                  </p>
                </div>

                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Stays in force afterwards: Refresh Times re-packs the day, and a day that drifts past its deadline is
                  refit automatically.
                </p>
              </div>

              <div className="shrink-0 px-6 py-4 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between gap-3">
                <button
                  onClick={async () => {
                    const cleared = await clearDayReturnBy(returnByModalDay);
                    if (cleared) setReturnByModalDay(null);
                  }}
                  disabled={!currentReturnBy || routeEditBusy}
                  className="px-3 py-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                  title={currentReturnBy ? 'Remove this day\'s cut-off (the plan stays as it is)' : 'No cut-off set for this day'}
                >
                  Clear
                </button>
                <div className="flex gap-2">
                  <button
                    onClick={() => setReturnByModalDay(null)}
                    disabled={isRefitting}
                    className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={async () => {
                      if (routeEditBusy) {
                        alert(ROUTE_BUSY_MESSAGE);
                        return;
                      }
                      const ok = await runRefit({ ...dayReturnByTimes, [returnByModalDay]: tempReturnByTime });
                      if (ok) setReturnByModalDay(null);
                    }}
                    disabled={!tempReturnByTime || routeEditBusy}
                    className="px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 rounded-lg shadow-sm transition-all disabled:opacity-50 flex items-center gap-2"
                  >
                    {isRefitting && <RefreshCw className="w-4 h-4 animate-spin" />}
                    {isRefitting ? 'Refitting…' : 'Apply'}
                  </button>
                </div>
              </div>
            </div>
          </div>
          </ModalPortal>
        );
      })()}
    </div>
  );
}

// ---------------------------------------------------------------------------
// DayActionsPopover
// ---------------------------------------------------------------------------
//
// Floating popover anchored to (x, y) from the click event. Shows the
// reassign-to-day buttons that mirror the map popup, plus a quick "View
// details" escape hatch into FacilityDetailModal. Closes on Escape,
// outside-click, or after a successful reassign.
//
// Positioning: clamps to the viewport so we never render off-screen.
// Renders into the document body via a fixed wrapper so parent overflow
// containers can't clip us.

interface DayActionsPopoverProps {
  facility: Facility;
  x: number;
  y: number;
  routes: { day: number; facilities: { name: string }[] }[];
  nextRouteDayNumber: number;
  /** A route edit is in flight: the move buttons are disabled. */
  disabled?: boolean;
  onReassign: (targetDay: number) => void;
  onViewDetails: () => void;
  onClose: () => void;
}

// Day colours come from the shared palette (getRouteDayColor) so the popover
// buttons match the map's day lines and Survey Mode.

function DayActionsPopover({ facility, x, y, routes, nextRouteDayNumber, disabled = false, onReassign, onViewDetails, onClose }: DayActionsPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  // Final coords after viewport clamping. Calculated post-render so we
  // can measure the popover's own size and shift it back inside the
  // viewport edge when the click was near the right or bottom.
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: x, top: y });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const onDocClick = (e: MouseEvent) => {
      if (!popoverRef.current) return;
      if (popoverRef.current.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    // Defer outside-click registration by one tick so the click that
    // opened the popover doesn't immediately close it.
    const t = window.setTimeout(() => window.addEventListener('click', onDocClick), 0);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onDocClick);
      window.clearTimeout(t);
    };
  }, [onClose]);

  // After first paint, measure and clamp so the popover never escapes
  // the viewport. Cheap one-shot.
  useEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 12;
    const maxLeft = window.innerWidth - rect.width - margin;
    const maxTop = window.innerHeight - rect.height - margin;
    const left = Math.max(margin, Math.min(maxLeft, x));
    const top = Math.max(margin, Math.min(maxTop, y));
    if (left !== coords.left || top !== coords.top) {
      setCoords({ left, top });
    }
    // Run once on mount; deps would re-clamp on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const currentDay = facility.day_assignment ?? null;
  const newDayNumber = nextRouteDayNumber;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Day actions for ${facility.name}`}
      className="fixed z-[9999] w-72 rounded-lg shadow-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3"
      style={{ left: coords.left, top: coords.top }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-900 dark:text-white truncate" title={facility.name}>
            {facility.name}
          </p>
          {currentDay && currentDay > 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              Currently on Day {currentDay}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="flex-shrink-0 p-1 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700"
        >
          <XIcon className="w-4 h-4" />
        </button>
      </div>

      <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1.5">
        Move to day
      </p>
      <div className="grid grid-cols-3 gap-1.5 mb-3">
        {routes.map((r) => {
          const color = getRouteDayColor(r.day);
          const isCurrent = r.day === currentDay;
          return (
            <button
              key={r.day}
              type="button"
              onClick={() => onReassign(r.day)}
              disabled={isCurrent || disabled}
              title={isCurrent ? 'Already on this day' : disabled ? 'The route is still saving' : `Move to Day ${r.day} (${r.facilities.length} stops)`}
              className={`px-2 py-1.5 rounded-md text-xs font-semibold text-white transition-transform ${isCurrent ? 'cursor-default opacity-60' : disabled ? 'cursor-not-allowed opacity-50' : 'hover:scale-105'}`}
              style={{
                backgroundColor: color,
                textShadow: '0 1px 2px rgba(0,0,0,0.5)',
                border: isCurrent ? '2px solid #1F2937' : '2px solid transparent',
              }}
            >
              D{r.day} ({r.facilities.length})
            </button>
          );
        })}
        {(() => {
          const color = getRouteDayColor(newDayNumber);
          return (
            <button
              key="new-day"
              type="button"
              onClick={() => onReassign(newDayNumber)}
              disabled={disabled}
              title={disabled ? 'The route is still saving' : 'Create a new day for this facility'}
              className={`px-2 py-1.5 rounded-md text-xs font-semibold transition-transform bg-white dark:bg-gray-800 ${disabled ? 'cursor-not-allowed opacity-50' : 'hover:scale-105'}`}
              style={{
                color,
                border: `2px dashed ${color}`,
              }}
            >
              + D{newDayNumber}
            </button>
          );
        })()}
      </div>

      <button
        type="button"
        onClick={onViewDetails}
        className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-md transition-colors"
      >
        <FileText className="w-3.5 h-3.5" />
        View facility details
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SaveRouteDialog
// ---------------------------------------------------------------------------
//
// Modal shown when the user clicks Save. When a route is already loaded
// (loadedRouteName is set) it offers two actions side-by-side:
//
//   • Update "<loadedRouteName>" — overwrites the loaded row in place
//   • Save as New                — inserts a fresh route_plans row
//
// When no route is loaded the modal collapses to a single primary
// Save button (creates a new row). The name input is pre-populated
// with the loaded route's name so the user can rename in place during
// an Update without retyping.

interface SaveRouteDialogProps {
  initialName: string;
  loadedRouteName?: string | null;
  onSave: (name: string, mode: 'update' | 'new') => void | Promise<void>;
  onCancel: () => void;
}

function SaveRouteDialog({ initialName, loadedRouteName, onSave, onCancel }: SaveRouteDialogProps) {
  const [name, setName] = useState(initialName ?? '');
  const inputRef = useRef<HTMLInputElement | null>(null);
  // In-flight guard. The ref catches a double tap or Enter + click in the
  // same frame (before `saving` re-renders); the state drives the buttons.
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    // Auto-focus + select the input on open so the user can either
    // hit Enter to Update or start typing to rename.
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(t);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const resolvedName = () =>
    name.trim() || `Route ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}`;

  const runSave = async (mode: 'update' | 'new') => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await Promise.resolve(onSave(resolvedName(), mode));
    } finally {
      // Always re-enable, so a failed save (dialog left open) can be retried.
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };
  const handleUpdate = () => { void runSave('update'); };
  const handleSaveAsNew = () => { void runSave('new'); };

  const isLoaded = Boolean(loadedRouteName && loadedRouteName.trim());
  // Truncate the loaded name to keep the button label compact.
  const displayLoadedName = loadedRouteName && loadedRouteName.length > 28
    ? `${loadedRouteName.slice(0, 28)}…`
    : loadedRouteName;

  return (
    <ModalPortal>
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-[2000] p-4"
      onClick={onCancel}
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full p-6 transition-colors duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-1">
          Save Route
        </h3>
        {isLoaded && (
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
            Currently loaded: <span className="font-semibold text-gray-700 dark:text-gray-200">{loadedRouteName}</span>
          </p>
        )}

        <label className="block text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">
          Name
        </label>
        <input
          ref={inputRef}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Enter route name (optional)"
          className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-blue-500 focus:border-transparent mb-2"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              // Enter follows the primary action: Update when a route
              // is loaded (in-place save), Save (new) otherwise.
              if (isLoaded) {
                handleUpdate();
              } else {
                handleSaveAsNew();
              }
            }
          }}
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          Leave empty to use a timestamped name.
        </p>

        {isLoaded ? (
          <div className="flex flex-col sm:flex-row gap-2">
            <button
              onClick={onCancel}
              className="sm:w-24 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleSaveAsNew}
              disabled={saving}
              className="flex-1 px-3 py-2 text-sm font-medium bg-blue-100 hover:bg-blue-200 dark:bg-blue-900/40 dark:hover:bg-blue-900/60 text-blue-700 dark:text-blue-300 rounded-lg transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              title="Save the current route as a brand-new entry, leaving the loaded one untouched"
            >
              Save as New
            </button>
            <button
              onClick={handleUpdate}
              disabled={saving}
              className="flex-1 px-3 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              title={`Overwrite "${loadedRouteName}" with the current route`}
            >
              {saving ? 'Saving…' : `Update ${displayLoadedName ? `"${displayLoadedName}"` : ''}`}
            </button>
          </div>
        ) : (
          <div className="flex gap-3">
            <button
              onClick={onCancel}
              className="flex-1 px-4 py-2 text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleSaveAsNew}
              disabled={saving}
              className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </div>
    </div>
    </ModalPortal>
  );
}
