import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Navigation, AlertCircle, FileText, RefreshCw, Filter, ChevronDown, ChevronUp, History, Eye, List, Clock, Compass, Target, TrendingUp, Search, X, Calendar, Download, Route, MapPin, Stamp, Camera, CheckCircle, Wind, Flame, ClipboardList } from 'lucide-react';
import ExportSurveys from './ExportSurveys';
import { Facility, FacilitySurveyData, Inspection, PlanRouteRunStop, RouteStatusScope, supabase, SurveyField, UserSettings, SPCCPlan, SurveyType as DBSurveyType } from '../lib/supabase';
import { OptimizationResult } from '../services/routeOptimizer';
import InspectionForm from './InspectionForm';
import InspectionViewer from './InspectionViewer';
import NavigationPopup from './NavigationPopup';
import FacilityInspectionsManager from './FacilityInspectionsManager';
import SPCCPlanDetailModal from './SPCCPlanDetailModal';
import LDARFacilityDetailModal from './LDARFacilityDetailModal';
import LDARSurveyModal from './LDARSurveyModal';
import LDARLeakModal from './LDARLeakModal';
import FacilitySurveyView from './FacilitySurveyView';
import SPCCStatusBadge from './SPCCStatusBadge';
import SPCCInspectionBadge from './SPCCInspectionBadge';
import { GateCodeBadge } from './GateCodeField';
import { getEffectiveInspectionTimestamp, getFacilityInspectionExpiry, getNewestCompletedInspection, isFacilityInspectionCurrent, isInspectionValid } from '../utils/inspectionUtils';
import { getFacilityLdarCompliance, facilityNeedsLdarAttention, getLdarPlanFileHref, LDAR_FREQUENCY_LABELS } from '../utils/ldar';
import { useAuth } from '../contexts/AuthContext';
import { useAccount } from '../contexts/AccountContext';
import { getRouteStatusRenderModel, resolveInspectionDisplayStatus, type InspectionDisplayStatus, type RouteStatusRenderModel } from '../utils/routeStatus';
import { APP_TIME_ZONE, parseLocalDate } from '../utils/dateUtils';
import { statePersistence, restoreScrollPosition, setupScrollPersistence, getScrollPosition } from '../utils/statePersistence';
import { getRouteDayColor } from '../utils/routeDayColors';
import { locationErrorMessage } from '../utils/mapLocation';
import { newestCompletedAt, pickRecoverableBackup, snoozeBackup } from '../utils/inspectionDeviceBackup';
import { fetchAllPages } from '../lib/fetchAllPages';
import { getAllOfflineMutations } from '../lib/offlineDb';
import { getBermDisplayLabel } from '../utils/spccPlans';
import { getCoords } from '../utils/coordinates';
import { draftStarterName, formatDraftTimestamp, pickLatestDraft } from '../utils/inspectionDraft';
import { prefetchInspectionTemplate } from '../utils/inspectionTemplateCache';
import {
  cacheAccountInspections,
  cacheAccountSpccPlans,
  getCachedAccountInspections,
  getCachedAccountSpccPlans,
  mergeInspectionsWithOfflineQueue,
  mergeSpccPlansWithOfflineQueue,
  onOfflineSyncChange,
  onOfflineSyncCompleted,
} from '../lib/offlineSyncEngine';

const EMPTY_INSPECTIONS: Inspection[] = [];

// A GPS fix closer than this to the last applied one (same accuracy tier) is
// dropped without any setState: parked or walking slowly, the list, the open
// inspection form and the counters no longer re-render every second.
const GPS_COMMIT_DISTANCE_M = 25;
const accuracyTier = (accuracy: number) => (accuracy < 50 ? 0 : accuracy < 100 ? 1 : 2);

// Queued inspection writes. When one leaves the queue (synced or discarded),
// a server list fetched before that is out of date.
const INSPECTION_MUTATION_KINDS = new Set<string>(['inspection_upsert', 'inspection_edit', 'inspection_timestamp', 'inspection_delete']);

// Facility ids per spcc_plans request: keeps each URL well under proxy limits.
const PLAN_ID_CHUNK = 200;

// One formatter for the per-row "Insp:" date instead of toLocaleDateString
// per row per render. Created on first use, never at import time.
let rowInspectionDayFormat: Intl.DateTimeFormat | null = null;
function formatRowInspectionDay(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'Invalid Date';
  if (!rowInspectionDayFormat) {
    rowInspectionDayFormat = new Intl.DateTimeFormat('en-US', { timeZone: APP_TIME_ZONE, month: 'short', day: 'numeric' });
  }
  return rowInspectionDayFormat.format(date);
}

/** Planned (day, stop) for each facility on the route. Route stops match by
 *  facility id; legacy stops saved without an id fall back to name plus
 *  coordinates, then to a name that only one facility has. First occurrence
 *  wins, matching the map's D{day}-{N} labels. */
function buildRoutePositionIndex(result: OptimizationResult | null | undefined, facilities: Facility[]) {
  const positions = new Map<string, { day: number; stop: number }>();
  const byName = new Map<string, Facility[]>();
  for (const f of facilities) {
    const list = byName.get(f.name);
    if (list) list.push(f);
    else byName.set(f.name, [f]);
  }
  const days = [...(result?.routes ?? [])].sort((a, b) => a.day - b.day);
  for (const dayRoute of days) {
    (dayRoute.facilities ?? []).forEach((rf: { id?: string; name: string; latitude: number; longitude: number }, idx: number) => {
      let id: string | undefined = rf.id;
      if (!id) {
        const sameName = byName.get(rf.name) ?? [];
        const lat = Number(rf.latitude);
        const lng = Number(rf.longitude);
        const atSameSpot = sameName.find(f => {
          const c = getCoords(f);
          return !!c && Math.abs(c.lat - lat) < 0.0001 && Math.abs(c.lng - lng) < 0.0001;
        });
        id = atSameSpot?.id ?? (sameName.length === 1 ? sameName[0].id : undefined);
      }
      if (id && !positions.has(id)) positions.set(id, { day: dayRoute.day, stop: idx + 1 });
    });
  }
  return positions;
}

interface SurveyModeProps {
  result: OptimizationResult;
  /** All eligible facilities (account-wide, minus sold). The component filters
   *  this further based on `routeFacilityIds` and the in-component
   *  "Show off-route" toggle. */
  facilities: Facility[];
  /** Facility IDs that belong to the currently active custom route, or null
   *  when no custom route is active. When non-null, the off-route toggle
   *  becomes available; when null, every facility is treated as "on route"
   *  (no concept of off-route exists, toggle is hidden). */
  routeFacilityIds?: string[] | null;
  userId: string;
  teamNumber: number;
  accountId: string;
  userRole?: 'owner' | 'admin' | 'user';
  onFacilitiesChange?: () => void;
  onShowOnMap?: (latitude: number, longitude: number) => void;
  // Widened 2026-05-20: 'all' | 'spcc_inspection' | 'spcc_plan' | <UUID>
  surveyType?: string;
  onSurveyTypeChange?: (surveyType: string) => void;
  /** All survey types loaded for this account. Used to map UUID surveyType values
   *  back to view modes via system_kind. Optional for backward compatibility. */
  dbSurveyTypes?: DBSurveyType[];
  planRouteStopsByFacilityId?: Map<string, PlanRouteRunStop>;
  onPlanRouteStopChange?: (facilityId: string, completed: boolean) => Promise<boolean>;
  planRouteSavingFacilityId?: string | null;
  onInspectionRouteStopCompleted?: (
    facilityId: string,
    source: 'inspection' | 'manual_internal' | 'manual_external',
    sourceRecordId: string,
  ) => Promise<boolean>;
  onLdarRouteStopCompleted?: (facilityId: string, surveyId: string) => Promise<boolean>;
  routeStatusStopsByScope?: Record<RouteStatusScope, Map<string, PlanRouteRunStop>>;
  routeStatusRunInitialized?: Record<RouteStatusScope, boolean>;
  getFieldsForType?: (surveyTypeId: string) => SurveyField[];
  getSurveyData?: (facilityId: string, surveyTypeId: string) => FacilitySurveyData[];
  getCompletionStatus?: (facilityId: string, surveyTypeId: string) => { completed: number; total: number; percent: number };
  onSurveyDataSaved?: () => void;
}

interface FacilityWithDistance extends Facility {
  distance: number;
  bearing: number;
  day?: number;
  routeOrderNumber?: number;
  /** Route Order with a fix: the first stop not yet done. */
  routeFocus?: boolean;
  /** Route Order with a fix: done stops before routeFocus, listed last and dimmed. */
  routeEarlier?: boolean;
  /** Route Order with a fix and off-route shown: the one nearest off-route
   *  site that still needs work, listed first because it is nearer than the
   *  route's next stop. Styled neutral so the route stop stays the main step. */
  routeNearby?: boolean;
}

type FilterType = 'all' | 'incomplete' | 'completed' | 'expired' | 'draft';
type ViewModeType = 'all' | 'inspections' | 'plans' | 'ldar';
type SPCCPlanStatusType = 'valid' | 'recertified' | 'expiring' | 'expired' | 'overdue' | 'pending' | 'missing';

export default function SurveyMode({ result, facilities, routeFacilityIds, userId, teamNumber, accountId, userRole = 'user', onFacilitiesChange, onShowOnMap, surveyType: externalSurveyType, onSurveyTypeChange: _onSurveyTypeChange, dbSurveyTypes, planRouteStopsByFacilityId, onPlanRouteStopChange, planRouteSavingFacilityId, onInspectionRouteStopCompleted, onLdarRouteStopCompleted, routeStatusStopsByScope, routeStatusRunInitialized, getFieldsForType, getSurveyData, getCompletionStatus, onSurveyDataSaved }: SurveyModeProps) {
  const { user: authUser, supabaseUser, loading: authLoading } = useAuth();
  const { canAccessMode } = useAccount();
  const canAccessLdarMode = canAccessMode('ldar');
  const activeCustomSurveyType = useMemo(
    () => dbSurveyTypes?.find(t => t.id === externalSurveyType && !t.system_kind) ?? null,
    [dbSurveyTypes, externalSurveyType],
  );
  const [customSurveyFacility, setCustomSurveyFacility] = useState<Facility | null>(null);

  const mapSurveyTypeToViewMode = (st: string | undefined): ViewModeType | null => {
    if (!st) return null;
    if (st === 'spcc_plan') return 'plans';
    if (st === 'spcc_inspection') return 'inspections';
    if (st === 'ldar') return canAccessLdarMode ? 'ldar' : 'all';
    if (st === 'all') return 'all';
    const row = dbSurveyTypes?.find(t => t.id === st);
    if (row?.system_kind === 'spcc_plan') return 'plans';
    if (row?.system_kind === 'spcc_inspection') return 'inspections';
    if (row?.system_kind === 'ldar') return canAccessLdarMode ? 'ldar' : 'all';
    return 'all';
  };

  const [currentPosition, setCurrentPosition] = useState<{ lat: number; lng: number } | null>(null);
  const [inspectingFacility, setInspectingFacility] = useState<Facility | null>(null);
  const [clonedResponses, setClonedResponses] = useState<Inspection['responses'] | undefined>(undefined);
  const [viewingInspection, setViewingInspection] = useState<Inspection | null>(null);
  const [navigationTarget, setNavigationTarget] = useState<Facility | null>(null);
  const [inspections, setInspections] = useState<Inspection[]>([]);
  const [filter, setFilter] = useState<FilterType>(() => {
    return statePersistence.get<FilterType>('surveyMode_filter', 'all') ?? 'all';
  });
  const [expandedFacility, setExpandedFacility] = useState<string | null>(() => {
    return statePersistence.get<string>('surveyMode_expandedFacility', undefined) ?? null;
  });
  const [userSettings, setUserSettings] = useState<UserSettings | null>(null);
  const [managingInspectionsFacility, setManagingInspectionsFacility] = useState<Facility | null>(null);
  const [spccPlanDetailFacility, setSpccPlanDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailFacility, setLdarDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailTab, setLdarDetailTab] = useState<'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory'>('schedule');
  const [ldarSurveyFacility, setLdarSurveyFacility] = useState<Facility | null>(null);
  const [ldarLeakFacility, setLdarLeakFacility] = useState<Facility | null>(null);
  const watchIdRef = useRef<number | null>(null);
  // Last fix applied to state; later fixes within a few metres are dropped.
  const committedFixRef = useRef<{ lat: number; lng: number; accuracy: number } | null>(null);
  // Last geolocation error code (1 denied, 2 unavailable, 3 timeout), read by
  // the visibility handler, which is a closure from mount.
  const locationErrorCodeRef = useRef<number | null>(null);
  const retriedAfterDenyRef = useRef(false);
  const [locationErrorCode, setLocationErrorCode] = useState<number | null>(null);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationAccuracy, setLocationAccuracy] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState(() => {
    return statePersistence.get<string>('surveyMode_searchQuery', '') ?? '';
  });
  const [showSearch, setShowSearch] = useState(false);
  const [sortBy, setSortBy] = useState<'distance' | 'name' | 'status' | 'route'>(() => {
    return statePersistence.get<'distance' | 'name' | 'status' | 'route'>('surveyMode_sortBy', 'distance') ?? 'distance';
  });
  const [selectedFacilityId, setSelectedFacilityId] = useState<string | null>(() => {
    return statePersistence.get<string>('surveyMode_selectedFacilityId', undefined) ?? null;
  });
  const [selectedFacilityIds, setSelectedFacilityIds] = useState<Set<string>>(new Set());
  const [showExportPopup, setShowExportPopup] = useState(false);
  const [, setIsRestoringState] = useState(true);
  const scrollCleanupRef = useRef<(() => void) | null>(null);
  const listAttachedOnceRef = useRef(false);
  // InspectionForm/InspectionViewer are early returns, so opening either
  // unmounts #facility-list-container. Persistence follows the element:
  // re-bind on every container mount. Must stay stable ([] deps) or React
  // re-runs it every render and snaps the list back.
  const facilityListRef = useCallback((el: HTMLDivElement | null) => {
    scrollCleanupRef.current?.();
    scrollCleanupRef.current = null;
    if (!el) return;
    // First mount: rows are not rendered yet; the 300 ms timer in the mount
    // effect restores. Restoring here would clamp against the empty list.
    if (listAttachedOnceRef.current) {
      const saved = getScrollPosition('facility-list-container');
      if (saved > 0) el.scrollTop = saved; // rows already in the DOM: restore before paint
    }
    listAttachedOnceRef.current = true;
    scrollCleanupRef.current = setupScrollPersistence('facility-list-container');
  }, []);
  const lastInspectionLoadRef = useRef<number>(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showDraftRecovery, setShowDraftRecovery] = useState(false);
  const [recoveredDraftFacility, setRecoveredDraftFacility] = useState<Facility | null>(null);
  const [recoveredDraftKey, setRecoveredDraftKey] = useState<string | null>(null);
  // Backups already offered this visit (key|timestamp), so one is not re-offered.
  const offeredBackupsRef = useRef(new Set<string>());
  // The recovery prompt waits for inspections (cache or server) so it can
  // skip backups a completed inspection has replaced.
  const [inspectionsLoaded, setInspectionsLoaded] = useState(false);
  const mountedRef = useRef(true);
  const inspectionsRef = useRef<Inspection[]>([]);
  // Which facility's form is open right now, for async completions that land
  // after the user has already moved on to another site.
  const openFormFacilityIdRef = useRef<string | null>(null);
  inspectionsRef.current = inspections;
  // loadInspections is single-flight with one trailing rerun.
  const inspectionLoadRef = useRef<{ running: Promise<void> | null; rerun: boolean }>({ running: null, rerun: false });
  // Bumped whenever a server list is applied; a local re-merge that started
  // before it must not overwrite it.
  const serverApplySeqRef = useRef(0);
  const pendingInspectionMutationIdsRef = useRef<Set<string> | null>(null);
  const planLoadSeqRef = useRef(0);
  const [viewMode, setViewModeInternal] = useState<ViewModeType>(() => {
    const fromProp = mapSurveyTypeToViewMode(externalSurveyType);
    if (fromProp) return fromProp;
    const saved = statePersistence.get<ViewModeType>('surveyMode_viewMode', 'inspections') ?? 'inspections';
    if (saved === 'ldar' && !authLoading && !canAccessLdarMode) return 'inspections';
    return saved;
  });

  useEffect(() => {
    if (!authLoading && !canAccessLdarMode && viewMode === 'ldar') {
      setViewModeInternal('all');
    }
  }, [authLoading, canAccessLdarMode, viewMode]);

  // "Show off-route facilities" toggle. Only meaningful when a custom route
  // is active (routeFacilityIds non-null). When ON, the list expands to every
  // eligible facility and off-route ones are visually dimmed + tagged so the
  // tech doesn't accidentally start a survey at the wrong place. Persisted
  // to localStorage so the choice sticks across visits.
  const [showOffRoute, setShowOffRoute] = useState<boolean>(() => {
    return statePersistence.get<boolean>('surveyMode_showOffRoute', false) ?? false;
  });

  // Set of route facility IDs for O(1) on-route lookup.
  const routeFacilityIdSet = useMemo(
    () => new Set(routeFacilityIds || []),
    [routeFacilityIds]
  );
  // `null` means there is no explicit membership filter. An empty array is a
  // real, explicitly empty route and must not expand back to every facility.
  const isCustomRouteActive = routeFacilityIds !== null && routeFacilityIds !== undefined;

  // Inspections grouped by facility once per list change, keeping the list's
  // order (newest first from the server), so [0] is still the latest record.
  const inspectionsByFacility = useMemo(() => {
    const map = new Map<string, Inspection[]>();
    for (const inspection of inspections) {
      const list = map.get(inspection.facility_id);
      if (list) list.push(inspection);
      else map.set(inspection.facility_id, [inspection]);
    }
    return map;
  }, [inspections]);
  const inspectionsFor = (facilityId: string) => inspectionsByFacility.get(facilityId) ?? EMPTY_INSPECTIONS;

  // Display status and route render model for every facility, computed once
  // per data change instead of several full inspection scans per row per
  // render. The key list must cover every input or badges go stale: route
  // stop maps and the three run-initialized booleans (not the object, which
  // App rebuilds every render), plan stops, view mode, LDAR access, and the
  // calendar day (expiring/expired flips at midnight on the next render).
  const statusDay = new Date().toDateString();
  const facilityStatusById = useMemo(() => {
    const map = new Map<string, {
      status: InspectionDisplayStatus;
      routeModel: RouteStatusRenderModel;
      /** Off-route sites only: not done by the same test a route stop uses
       *  (showRouteCheck), judged on compliance since off-route sites have
       *  no run stop. Feeds the Route Order "Nearby" suggestion. */
      offRouteNeedsWork?: boolean;
    }>();
    for (const facility of facilities) {
      const routeModel = computeFacilityRouteRenderModel(facility);
      const offRouteNeedsWork = isCustomRouteActive && !routeFacilityIdSet.has(facility.id)
        ? !computeFacilityRouteRenderModel(facility, { complianceOnly: true }).showRouteCheck
        : undefined;
      map.set(facility.id, { status: computeInspectionStatus(facility, routeModel), routeModel, offRouteNeedsWork });
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    facilities,
    inspectionsByFacility,
    routeFacilityIdSet,
    isCustomRouteActive,
    viewMode,
    canAccessLdarMode,
    routeStatusStopsByScope?.spcc_inspection,
    routeStatusStopsByScope?.spcc_plan,
    routeStatusStopsByScope?.ldar,
    planRouteStopsByFacilityId,
    routeStatusRunInitialized?.spcc_inspection,
    routeStatusRunInitialized?.spcc_plan,
    routeStatusRunInitialized?.ldar,
    statusDay,
  ]);

  const routePositionById = useMemo(() => buildRoutePositionIndex(result, facilities), [result, facilities]);

  // The visible list is derived during render (no effect + setState second
  // render). Distances and route positions:
  const facilitiesWithDistanceBase = useMemo(
    () => buildFacilitiesWithDistance(),
    // Build the list whether or not we have a GPS fix. Gating this on
    // currentPosition meant a denied/unavailable or still-acquiring location
    // left the list permanently empty — in the field that reads as "this
    // account has no sites", and the empty state blamed the user's filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentPosition, facilities, result, inspections, routeFacilityIds, showOffRoute, sortBy, teamNumber],
  );
  // ...then the sort, which for Status and Route Order needs the statuses.
  const facilitiesWithDistance = useMemo(
    () => sortFacilitiesWithDistance(facilitiesWithDistanceBase),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [facilitiesWithDistanceBase, sortBy, currentPosition, facilityStatusById, routePositionById, isCustomRouteActive, showOffRoute, routeFacilityIdSet],
  );

  // Per-facility SPCC plan rows (multi-berm). Loaded once; the per-row
  // history dropdown reads from this map when surveyType === 'spcc_plan' or
  // 'all'. Keyed by facility_id.
  const [plansByFacility, setPlansByFacility] = useState<Record<string, SPCCPlan[]>>({});

  // Sync from external surveyType. Handles both the legacy SPCC enum strings
  // and post-migration UUIDs (via system_kind lookup in mapSurveyTypeToViewMode).
  useEffect(() => {
    if (authLoading && externalSurveyType === 'ldar') return;
    const mapped = mapSurveyTypeToViewMode(externalSurveyType);
    if (mapped && mapped !== viewMode) setViewModeInternal(mapped);
  }, [externalSurveyType, dbSurveyTypes, canAccessLdarMode, authLoading]);

  // Persist UI state to localStorage
  useEffect(() => {
    if (selectedFacilityId) {
      statePersistence.set('surveyMode_selectedFacilityId', selectedFacilityId);
    } else {
      statePersistence.remove('surveyMode_selectedFacilityId');
    }
  }, [selectedFacilityId]);

  useEffect(() => {
    if (expandedFacility) {
      statePersistence.set('surveyMode_expandedFacility', expandedFacility);
    } else {
      statePersistence.remove('surveyMode_expandedFacility');
    }
  }, [expandedFacility]);

  useEffect(() => {
    statePersistence.set('surveyMode_filter', filter);
  }, [filter]);

  useEffect(() => {
    statePersistence.set('surveyMode_searchQuery', searchQuery, { debounceMs: 300 });
  }, [searchQuery]);

  useEffect(() => {
    statePersistence.set('surveyMode_sortBy', sortBy);
  }, [sortBy]);

  useEffect(() => {
    statePersistence.set('surveyMode_viewMode', viewMode);
  }, [viewMode]);

  useEffect(() => {
    statePersistence.set('surveyMode_showOffRoute', showOffRoute);
  }, [showOffRoute]);

  useEffect(() => {
    console.log('[SurveyMode] Component mounted/updated', { userId, accountId, timestamp: new Date().toISOString() });
    lastInspectionLoadRef.current = Date.now();
    // Have the inspection form's template on hand before Inspect is tapped.
    prefetchInspectionTemplate(accountId || userId);
    loadUserSettings();
    loadInspections();
    // Plans load from the facilitiesIdKey effect below (also on mount).
    startLocationTracking();

    // Scroll persistence is bound by the list's callback ref (facilityListRef).
    // Restore scroll position after data loads
    const restoreTimer = setTimeout(() => {
      restoreScrollPosition('facility-list-container', () => {
        setIsRestoringState(false);
      });
    }, 300);

    // Handle page visibility changes - VERY conservative reload strategy
    const handleVisibilityChange = () => {
      const now = Date.now();
      const timeSinceLastLoad = now - lastInspectionLoadRef.current;
      console.log('[SurveyMode] Visibility change', {
        hidden: document.hidden,
        timeSinceLastLoad: Math.round(timeSinceLastLoad / 1000) + 's',
        timestamp: new Date().toISOString()
      });

      // This handler is a closure from mount: read refs only, never state.
      // The list element keeps its own scrollTop across app switches, so no
      // scroll restore here (it used to jump to a stale or other-tab offset).
      if (!document.hidden) {
        // Only reload if it's been more than 30 minutes (1800000ms)
        if (timeSinceLastLoad > 1800000 && navigator.onLine !== false) {
          console.log('[SurveyMode] Tab visible after 30+ min absence, reloading data');
          lastInspectionLoadRef.current = now;
          loadInspections();
          loadPlans();
        } else {
          console.log('[SurveyMode] Tab visible, state preserved (no reload)');
        }
        // Coming back from Settings after allowing location: restart the
        // watch if it died. A healthy watch is left alone.
        const lastLocationError = locationErrorCodeRef.current;
        if (lastLocationError === 1 || lastLocationError === 2 || (watchIdRef.current === null && !!navigator.geolocation)) {
          startLocationTracking();
        }
      } else {
        // Selected/expanded cards are already saved by their effects on every
        // change; writing them here used mount-time values and brought back
        // a card the user had since changed or collapsed.
        console.log('[SurveyMode] Tab hidden, preserving all state');
      }
    };

    // iOS Safari specific lifecycle events - NO automatic reloads on pageshow
    const handlePageHide = () => {
      console.log('[SurveyMode] Page hiding (iOS Safari)', { timestamp: new Date().toISOString() });
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      console.log('[SurveyMode] Page showing (iOS Safari)', {
        persisted: event.persisted,
        timestamp: new Date().toISOString()
      });
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      console.log('[SurveyMode] Component unmounting', { timestamp: new Date().toISOString() });
      clearTimeout(restoreTimer);
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow as EventListener);
      statePersistence.cleanup();
    };
  }, [userId, accountId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load plan rows on mount and whenever the parent's facility list changes
  // (e.g. saving a new route). This is the only mount-time plan load; an
  // account switch remounts SurveyMode.
  const facilitiesIdKey = useMemo(() => facilities.map(f => f.id).sort().join(','), [facilities]);
  useEffect(() => {
    if (facilities.length > 0) loadPlans();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facilitiesIdKey, accountId]);

  // Offer to resume an on-device inspection backup once inspections are on
  // hand (cache or server), so backups a completed inspection replaced are
  // skipped. Never while a form or viewer is open.
  useEffect(() => {
    if (!inspectionsLoaded || inspectingFacility || viewingInspection) return;
    const found = pickRecoverableBackup(new Set(facilities.map(f => f.id)), inspections);
    if (!found) {
      // Fresher data replaced the backup being offered: take the prompt down.
      setShowDraftRecovery(false);
      setRecoveredDraftFacility(null);
      setRecoveredDraftKey(null);
      return;
    }
    const offerId = `${found.key}|${found.backup.timestamp}`;
    if (offeredBackupsRef.current.has(offerId)) return;
    const facility = facilities.find(f => f.id === found.facilityId);
    if (!facility) return;
    offeredBackupsRef.current.add(offerId);
    setRecoveredDraftFacility(facility);
    setRecoveredDraftKey(found.key);
    setShowDraftRecovery(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectionsLoaded, inspections, facilitiesIdKey, accountId, inspectingFacility, viewingInspection]);

  useEffect(() => {
    const handleOnline = () => {
      lastInspectionLoadRef.current = Date.now();
      void loadUserSettings();
      void loadInspections();
      void loadPlans();
    };

    // A sync change only re-merges the list with the offline queue locally.
    // The network list is refetched only when a queued inspection write has
    // left the queue (synced or discarded), on sync completion and online.
    // Before, every change event (3+ per flush, and every 30 s heartbeat
    // while anything sat in the queue) downloaded the whole list.
    let changeTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubChange = onOfflineSyncChange(() => {
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout(() => {
        changeTimer = undefined;
        void (async () => {
          await applyLocalInspections();
          const now = await getPendingInspectionMutationIds();
          const before = pendingInspectionMutationIdsRef.current;
          pendingInspectionMutationIdsRef.current = now;
          if (before && navigator.onLine !== false && [...before].some(id => !now.has(id))) {
            void loadInspections();
          }
        })();
      }, 300);
    });
    const unsubCompleted = onOfflineSyncCompleted((res) => {
      if (res.syncedMutations + res.syncedMedia > 0 && navigator.onLine !== false) {
        void loadInspections();
        void loadPlans();
      }
    });

    window.addEventListener('online', handleOnline);
    return () => {
      if (changeTimer) clearTimeout(changeTimer);
      window.removeEventListener('online', handleOnline);
      unsubChange();
      unsubCompleted();
    };
    // Rebind when the active account or route facility set changes so the
    // reconnect refresh cannot apply data to a previous field workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, facilitiesIdKey, userId]);

  async function loadUserSettings() {
    if (navigator.onLine === false) return;
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', accountId)
        .maybeSingle();

      if (error) throw error;
      if (data) setUserSettings(data);
    } catch (err) {
      console.error('Error loading user settings:', err);
    }
  }

  async function getPendingInspectionMutationIds(): Promise<Set<string>> {
    try {
      const mutations = await getAllOfflineMutations(accountId);
      return new Set(mutations.filter(m => INSPECTION_MUTATION_KINDS.has(m.kind)).map(m => m.id));
    } catch {
      return new Set();
    }
  }

  // Re-merge the current list (or, before the first load, the device cache)
  // with the offline queue. No network.
  async function applyLocalInspections() {
    const serverSeqAtStart = serverApplySeqRef.current;
    try {
      const base = inspectionsRef.current.length > 0
        ? inspectionsRef.current
        : await getCachedAccountInspections(accountId);
      const localMerged = await mergeInspectionsWithOfflineQueue(accountId, base);
      // A server list applied meanwhile is newer than this merge.
      if (!mountedRef.current || serverApplySeqRef.current !== serverSeqAtStart) return;
      if (localMerged.length > 0 || navigator.onLine === false) {
        inspectionsRef.current = localMerged;
        setInspections(localMerged);
        setInspectionsLoaded(true);
      }
    } catch {
      // ignore cache errors
    }
  }

  // One paged download of the account's inspections. Full rows (select '*'):
  // draft resume, clone, the viewer and the shared offline cache need
  // responses and signatures.
  async function fetchInspectionsOnce(): Promise<'applied' | 'stale' | 'error'> {
    try {
      const pendingBefore = await getPendingInspectionMutationIds();
      const { data, error } = await fetchAllPages<Inspection>(() =>
        supabase
          .from('inspections')
          .select('*')
          .eq('account_id', accountId)
          .order('conducted_at', { ascending: false })
          .order('id', { ascending: false }),
      );
      // fetchAllPages returns partial rows with an error: never apply those.
      if (error) throw error;
      if (!mountedRef.current) return 'applied';
      // A queued write that left the queue during the download (synced or
      // discarded) is not reflected in this snapshot: fetch again.
      const pendingAfter = await getPendingInspectionMutationIds();
      for (const id of pendingBefore) {
        if (!pendingAfter.has(id)) return 'stale';
      }
      // Offset paging can repeat a row at a page boundary.
      const seen = new Set<string>();
      const rows = (data || []).filter(row => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        return true;
      });
      const merged = await mergeInspectionsWithOfflineQueue(accountId, rows);
      if (!mountedRef.current) return 'applied';
      serverApplySeqRef.current += 1;
      pendingInspectionMutationIdsRef.current = pendingAfter;
      inspectionsRef.current = merged;
      setInspections(merged);
      void cacheAccountInspections(accountId, merged);
      return 'applied';
    } catch (err) {
      console.error('Error loading inspections:', err);
      return 'error';
    }
  }

  // Single-flight: a call while a load is running asks for one more pass and
  // shares the running promise, so callers awaiting it (e.g. after a save)
  // still get a fetch that started after their change.
  function loadInspections(): Promise<void> {
    const state = inspectionLoadRef.current;
    if (state.running) {
      state.rerun = true;
      return state.running;
    }
    const run = (async () => {
      try {
        await applyLocalInspections();
        let staleRetries = 0;
        do {
          state.rerun = false;
          if (navigator.onLine === false || !mountedRef.current) break;
          const outcome = await fetchInspectionsOnce();
          if (outcome === 'stale') {
            if (++staleRetries >= 3) break;
            state.rerun = true;
          }
          // On 'error', stop unless a rerun was requested during the attempt.
        } while (state.rerun && mountedRef.current);
      } finally {
        state.running = null;
        if (mountedRef.current) setInspectionsLoaded(true);
      }
    })();
    state.running = run;
    return run;
  }

  // Load per-berm SPCC plan rows for every facility in this account so the
  // per-row "History" dropdown can show plan history (PE stamp / recert)
  // when surveyType === 'spcc_plan' or 'all'. Full rows: the account cache
  // is shared with the route map, which reads every column.
  async function loadPlans() {
    // Only the newest call may apply its result.
    const seq = ++planLoadSeqRef.current;
    const groupPlans = (list: SPCCPlan[]) => {
      const grouped: Record<string, SPCCPlan[]> = {};
      list.forEach(p => {
        if (!grouped[p.facility_id]) grouped[p.facility_id] = [];
        grouped[p.facility_id].push(p);
      });
      Object.keys(grouped).forEach(fid => {
        grouped[fid].sort((a, b) => a.berm_index - b.berm_index);
      });
      return grouped;
    };

    try {
      const cached = await getCachedAccountSpccPlans(accountId);
      const localMerged = await mergeSpccPlansWithOfflineQueue(accountId, cached);
      if (seq === planLoadSeqRef.current && (localMerged.length > 0 || navigator.onLine === false)) {
        setPlansByFacility(groupPlans(localMerged));
      }
    } catch {
      // ignore cache errors
    }

    if (navigator.onLine === false) return;
    try {
      const facilityIds = Array.from(new Set(facilities.map(f => f.id).filter(Boolean)));
      if (facilityIds.length === 0) {
        if (seq === planLoadSeqRef.current) setPlansByFacility({});
        return;
      }
      // Chunked so the id list never makes the URL too long, and paged so
      // the 1,000-row cap can't silently drop plans. Any error keeps the cache.
      const fetched: SPCCPlan[] = [];
      for (let i = 0; i < facilityIds.length; i += PLAN_ID_CHUNK) {
        const chunk = facilityIds.slice(i, i + PLAN_ID_CHUNK);
        const { data, error } = await fetchAllPages<SPCCPlan>(() =>
          supabase
            .from('spcc_plans')
            .select('*')
            .in('facility_id', chunk)
            .order('id'),
        );
        if (error) throw error;
        fetched.push(...(data || []));
        if (seq !== planLoadSeqRef.current) return;
      }
      // Merge into the shared account cache by facility instead of replacing
      // it: the route map caches plans for facilities this list doesn't have
      // (sold sites). Plans deleted at the fetched facilities still drop out.
      const fetchedFacilityIds = new Set(facilityIds);
      let cachedAll: SPCCPlan[] = [];
      try {
        cachedAll = await getCachedAccountSpccPlans(accountId);
      } catch {
        cachedAll = [];
      }
      const combined = [...cachedAll.filter(p => !fetchedFacilityIds.has(p.facility_id)), ...fetched];
      const merged = await mergeSpccPlansWithOfflineQueue(accountId, combined);
      if (seq !== planLoadSeqRef.current) return;
      void cacheAccountSpccPlans(accountId, merged);
      setPlansByFacility(groupPlans(merged));
    } catch (err) {
      console.error('Error loading SPCC plans:', err);
    }
  }

  function startLocationTracking() {
    if (!navigator.geolocation) {
      locationErrorCodeRef.current = 2;
      setLocationErrorCode(2);
      setLocationError('Location is not available on this device or browser.');
      return;
    }

    // Never stack watches: a restart (Retry, coming back from Settings)
    // clears the old one first.
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }

    const options = {
      enableHighAccuracy: true,
      maximumAge: 10000,
      // A cold GPS start often needs more than 5 s; a timeout does not stop
      // the watch, it only showed a false red error.
      timeout: 20000
    };

    try {
      watchIdRef.current = navigator.geolocation.watchPosition(
        (position) => {
          const lat = position.coords.latitude;
          const lng = position.coords.longitude;
          const accuracy = position.coords.accuracy;
          const last = committedFixRef.current;
          // Drop fixes within a few metres of the last applied one (same
          // accuracy tier, no error to clear) before any setState. The first
          // fix, and the first after an error, always applies.
          if (
            last &&
            locationErrorCodeRef.current === null &&
            accuracyTier(accuracy) === accuracyTier(last.accuracy) &&
            calculateDistance(last.lat, last.lng, lat, lng) < GPS_COMMIT_DISTANCE_M
          ) {
            return;
          }
          committedFixRef.current = { lat, lng, accuracy };
          locationErrorCodeRef.current = null;
          retriedAfterDenyRef.current = false;
          setCurrentPosition({ lat, lng });
          setLocationAccuracy(accuracy);
          setLocationError(null);
          setLocationErrorCode(null);
        },
        (error) => {
          // A timeout with a fix already on screen: keep the last fix, the
          // watch carries on by itself.
          if (error.code === 3 && committedFixRef.current) return;
          const repeatDenial = error.code === 1 && retriedAfterDenyRef.current;
          locationErrorCodeRef.current = error.code;
          setLocationErrorCode(error.code);
          if (error.code === 1) {
            // A denied watch is dead; Retry or coming back starts a new one.
            if (watchIdRef.current !== null) {
              navigator.geolocation.clearWatch(watchIdRef.current);
              watchIdRef.current = null;
            }
            // Some WebViews keep the denial until the app restarts.
            setLocationError(repeatDenial
              ? 'Location is still blocked. If you just allowed it in Settings, close and reopen Survey-Route, then try again.'
              : locationErrorMessage(1));
          } else if (error.code === 3) {
            setLocationError('Waiting for GPS… Your location will appear when your device finds it.');
          } else {
            setLocationError(locationErrorMessage(error.code));
          }
        },
        options
      );
    } catch {
      locationErrorCodeRef.current = 2;
      setLocationErrorCode(2);
      setLocationError(locationErrorMessage(2));
    }
  }

  function retryLocation() {
    if (locationErrorCodeRef.current === 1) retriedAfterDenyRef.current = true;
    startLocationTracking();
  }

  function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371e3;
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;

    const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c;
  }

  function calculateBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;

    const y = Math.sin(Δλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
    const θ = Math.atan2(y, x);
    const bearing = ((θ * 180) / Math.PI + 360) % 360;

    return bearing;
  }

  function buildFacilitiesWithDistance(): FacilityWithDistance[] {
    // Source for the visible list:
    //   - No custom route active → every passed-in facility (existing behavior).
    //   - Custom route active + "Show off-route" OFF → only route members.
    //   - Custom route active + "Show off-route" ON → every facility, with
    //     off-route ones visually de-emphasized in the row renderer.
    const sourceFacilities = isCustomRouteActive && !showOffRoute
      ? facilities.filter(f => routeFacilityIdSet.has(f.id))
      : facilities;

    return sourceFacilities.map(facility => {
      // Facilities with no coordinates on file have no measurable distance or
      // bearing — park them at the end of the list instead of pretending they
      // sit at 0,0 off the coast of Africa.
      const coords = getCoords(facility);

      // Unknown distance (no fix yet) sorts last, same as a facility with no
      // coordinates — it is "not measurable", not "zero miles away".
      const distance = coords && currentPosition
        ? calculateDistance(
            currentPosition.lat,
            currentPosition.lng,
            coords.lat,
            coords.lng
          )
        : Infinity;

      const bearing = coords && currentPosition
        ? calculateBearing(
            currentPosition.lat,
            currentPosition.lng,
            coords.lat,
            coords.lng
          )
        : 0;

      const position = routePositionById.get(facility.id);

      return {
        ...facility,
        distance,
        bearing,
        day: position?.day,
        // The stop number within its day, shown with the day colour.
        routeOrderNumber: position?.stop,
      };
    });
  }

  function sortFacilitiesWithDistance(base: FacilityWithDistance[]): FacilityWithDistance[] {
    const sorted: FacilityWithDistance[] = [...base];

    switch (sortBy) {
      case 'distance':
        // Without a fix every distance is Infinity, which would leave the
        // list in arbitrary order. Fall back to something stable.
        sorted.sort((a, b) =>
          currentPosition ? a.distance - b.distance : a.name.localeCompare(b.name),
        );
        break;
      case 'name':
        sorted.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case 'status':
        sorted.sort((a, b) => {
          const statusA = getInspectionStatus(a);
          const statusB = getInspectionStatus(b);
          const order = { incomplete: 0, draft: 1, expired: 2, completed: 3 };
          return order[statusA] - order[statusB];
        });
        break;
      case 'route': {
        // Planned (day, stop) order. Nothing is filtered out: every stop
        // stays listed (and counted). Facilities not on the route come last,
        // nearest first with a fix, by name without one.
        sorted.sort((a, b) => {
          const pa = routePositionById.get(a.id);
          const pb = routePositionById.get(b.id);
          if (pa && pb) return pa.day - pb.day || pa.stop - pb.stop;
          if (pa) return -1;
          if (pb) return 1;
          return currentPosition ? a.distance - b.distance : a.name.localeCompare(b.name);
        });
        if (!currentPosition) break;
        // With a fix, start at the first stop not yet done on the first day
        // that still has one. The done stops before it are not hidden: they
        // follow the remaining stops, dimmed.
        const routeCount = sorted.findIndex(f => !routePositionById.has(f.id));
        const routeEnd = routeCount === -1 ? sorted.length : routeCount;
        const focusIdx = sorted.findIndex((f, i) => i < routeEnd && !getFacilityRouteRenderModel(f).showRouteCheck);

        // With off-route sites shown, the one nearest off-route site that
        // still needs work goes first if it is nearer than the route's next
        // stop (or the route has no stop left). The tail is already nearest
        // first, so the first match wins and the scan stops once a site is
        // no nearer than the next stop. Only one is promoted.
        let nearbyIdx = -1;
        if (isCustomRouteActive && showOffRoute) {
          const focusDistance = focusIdx === -1 ? Infinity : sorted[focusIdx].distance;
          for (let i = routeEnd; i < sorted.length; i++) {
            const f = sorted[i];
            if (!(f.distance < focusDistance)) break;
            if (!routeFacilityIdSet.has(f.id) && facilityStatusById.get(f.id)?.offRouteNeedsWork) {
              nearbyIdx = i;
              break;
            }
          }
        }
        const nearby = nearbyIdx === -1 ? [] : [{ ...sorted[nearbyIdx], routeNearby: true }];
        const tail = nearbyIdx === -1
          ? sorted.slice(routeEnd)
          : [...sorted.slice(routeEnd, nearbyIdx), ...sorted.slice(nearbyIdx + 1)];

        if (focusIdx === -1) return [...nearby, ...sorted.slice(0, routeEnd), ...tail];
        const remaining = sorted.slice(focusIdx, routeEnd);
        remaining[0] = { ...remaining[0], routeFocus: true };
        const earlier = sorted.slice(0, focusIdx).map(f => ({ ...f, routeEarlier: true }));
        return [...nearby, ...remaining, ...earlier, ...tail];
      }
    }

    return sorted;
  }

  // Cached lookups; the compute* versions run once per data change.
  function getInspectionStatus(facility: Facility): InspectionDisplayStatus {
    return facilityStatusById.get(facility.id)?.status ?? computeInspectionStatus(facility);
  }

  function getFacilityRouteRenderModel(facility: Facility): RouteStatusRenderModel {
    return facilityStatusById.get(facility.id)?.routeModel ?? computeFacilityRouteRenderModel(facility);
  }

  function computeInspectionStatus(facility: Facility, routeModel?: RouteStatusRenderModel): InspectionDisplayStatus {
    const facilityInspections = inspectionsFor(facility.id);
    const newestCompleted = getNewestCompletedInspection(facilityInspections);
    let lifecycleStatus: InspectionDisplayStatus = 'incomplete';

    if (isFacilityInspectionCurrent(facility, facilityInspections)) {
      lifecycleStatus = 'completed';
    } else {
      const expiry = getFacilityInspectionExpiry(facility, newestCompleted);
      if (expiry.status === 'expired' || expiry.status === 'expiring' || expiry.status === 'initial_overdue') {
        lifecycleStatus = 'expired';
      } else if (!newestCompleted && !facility.spcc_inspection_date && facilityInspections.some(i => i.status === 'draft')) {
        lifecycleStatus = 'draft';
      }
    }

    const isCurrentRouteStop = !routeFacilityIds || routeFacilityIdSet.has(facility.id);
    const currentRouteInspectionStop = routeStatusStopsByScope?.spcc_inspection.get(facility.id);
    const currentRouteStatus = isCurrentRouteStop && routeStatusRunInitialized?.spcc_inspection && currentRouteInspectionStop
      ? (routeModel ?? computeFacilityRouteRenderModel(facility)).routeStatusByDomain.spcc_inspection
      : undefined;

    return resolveInspectionDisplayStatus(lifecycleStatus, currentRouteStatus);
  }

  /** complianceOnly: judge the site as if it were a route stop with no
   *  initialized runs, i.e. on compliance alone. Used for off-route sites,
   *  which have no run stop, so "done" means the same thing it does for a
   *  route stop before a run exists. */
  function computeFacilityRouteRenderModel(facility: Facility, opts?: { complianceOnly?: boolean }): RouteStatusRenderModel {
    const complianceOnly = opts?.complianceOnly ?? false;
    const facilityInspections = inspectionsFor(facility.id);
    const planStatus = getSPCCPlanStatus(facility);
    const includeLdar = viewMode === 'ldar' || canAccessLdarMode;
    const ldarCurrent = includeLdar && !facilityNeedsLdarAttention(facility);
    const kind =
      viewMode === 'inspections'
        ? 'spcc_inspection'
        : viewMode === 'plans'
          ? 'spcc_plan'
          : viewMode === 'ldar' && canAccessLdarMode
            ? 'ldar'
            : 'all';
    return getRouteStatusRenderModel({
      surveyTypeKind: kind,
      isCurrentRouteStop: complianceOnly || !routeFacilityIds || routeFacilityIdSet.has(facility.id),
      inspectionRunInitialized: complianceOnly ? false : (routeStatusRunInitialized?.spcc_inspection ?? false),
      planRunInitialized: complianceOnly ? false : (routeStatusRunInitialized?.spcc_plan ?? false),
      ldarRunInitialized: includeLdar && !complianceOnly ? (routeStatusRunInitialized?.ldar ?? false) : false,
      inspectionStop: routeStatusStopsByScope?.spcc_inspection.get(facility.id),
      planStop: routeStatusStopsByScope?.spcc_plan.get(facility.id) ?? planRouteStopsByFacilityId?.get(facility.id),
      ldarStop: includeLdar ? routeStatusStopsByScope?.ldar?.get(facility.id) : undefined,
      inspectionComplianceCurrent: isFacilityInspectionCurrent(facility, facilityInspections),
      planComplianceCurrent: planStatus === 'valid' || planStatus === 'recertified',
      ldarComplianceCurrent: ldarCurrent,
    });
  }

  function getSPCCPlanStatus(facility: Facility): SPCCPlanStatusType {
    // Check recertified_date first — if within 5 years, it's recertified
    if (facility.recertified_date) {
      const recertDate = parseLocalDate(facility.recertified_date);
      const recertRecertification = new Date(recertDate);
      recertRecertification.setFullYear(recertRecertification.getFullYear() + 5);
      const today = new Date();
      const daysUntil = Math.ceil((recertRecertification.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
      if (daysUntil > 90) {
        return 'recertified';
      }
      // If recertification is expiring/expired, fall through to PE stamp logic
    }

    // Check if plan exists
    if (!facility.spcc_plan_url || !facility.spcc_pe_stamp_date) {
      // Check First Prod Date
      if (facility.first_prod_date) {
        const firstProd = parseLocalDate(facility.first_prod_date);
        const sixMonthsLater = new Date(firstProd);
        sixMonthsLater.setMonth(sixMonthsLater.getMonth() + 6);
        const today = new Date();

        if (today > sixMonthsLater) {
          return 'overdue';
        }

        const daysUntilDue = Math.ceil((sixMonthsLater.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
        if (daysUntilDue <= 30) {
          return 'pending'; // Warning state - due soon
        }

        return 'pending';
      }
      return 'missing';
    }

    // Check Recertification (5 years)
    const peStampDate = parseLocalDate(facility.spcc_pe_stamp_date);
    const recertificationDate = new Date(peStampDate);
    recertificationDate.setFullYear(recertificationDate.getFullYear() + 5);
    const today = new Date();

    if (today > recertificationDate) {
      return 'expired';
    }

    const daysUntilExpire = Math.ceil((recertificationDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (daysUntilExpire <= 90) { // 3 month warning
      return 'expiring';
    }

    return 'valid';
  }

  function getBorderColorClass(facility: Facility, status: string): string {
    if (status !== 'completed') {
      return 'border border-gray-200';
    }

    // Check completion type for color
    if (facility.spcc_completion_type === 'internal') {
      return 'border-2 border-blue-500';
    } else if (facility.spcc_completion_type === 'external') {
      return 'border-2 border-yellow-500';
    }

    // Default to blue for regular completed inspections
    return 'border-2 border-blue-500';
  }

  function getFilteredFacilities(): FacilityWithDistance[] {
    let filtered = facilitiesWithDistance;

    if (filter !== 'all') {
      filtered = filtered.filter(f => {
        if (filter === 'completed') return getFacilityRouteRenderModel(f).showRouteCheck;
        if (filter === 'incomplete') return !getFacilityRouteRenderModel(f).showRouteCheck;
        if (filter === 'draft') {
          if (viewMode === 'ldar') return (f.ldar_open_leaks_count ?? 0) > 0;
          return viewMode !== 'plans' && getInspectionStatus(f) === 'draft';
        }
        if (viewMode === 'plans') {
          const planStatus = getSPCCPlanStatus(f);
          return planStatus === 'expired' || planStatus === 'expiring' || planStatus === 'overdue';
        }
        if (viewMode === 'ldar') {
          const ldarComp = getFacilityLdarCompliance(f);
          return ldarComp.status === 'overdue' || ldarComp.status === 'due_soon_30';
        }
        return getInspectionStatus(f) === 'expired';
      });
    }

    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(f =>
        f.name.toLowerCase().includes(query) ||
        f.address?.toLowerCase().includes(query)
      );
    }

    return filtered;
  }

  function getDirectionLabel(bearing: number): string {
    const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const index = Math.round(bearing / 45) % 8;
    return directions[index];
  }

  function formatDistance(meters: number): string {
    // Infinity = no coordinates on file (or no fix). toFixed() would print
    // the literal "Infinitykm".
    if (!Number.isFinite(meters)) return '--';
    if (meters < 1000) {
      return `${Math.round(meters)}m`;
    }
    return `${(meters / 1609.34).toFixed(1)}mi`;
  }

  async function handleInspectionComplete(completedFacilityId: string) {
    await loadInspections();
    // The form usually closed already (onClose). If the user has since opened
    // another site's form, leave that one alone.
    if (openFormFacilityIdRef.current === completedFacilityId) {
      setInspectingFacility(null);
      setClonedResponses(undefined);
    }
    if (onFacilitiesChange) {
      onFacilitiesChange();
    }
  }

  openFormFacilityIdRef.current = inspectingFacility?.id ?? null;
  if (inspectingFacility) {
    const formFacilityId = inspectingFacility.id;
    return (
      <InspectionForm
        facility={inspectingFacility}
        userId={userId}
        teamNumber={teamNumber}
        accountId={accountId}
        initialDraft={clonedResponses ? null : pickLatestDraft(inspectionsFor(inspectingFacility.id), inspectingFacility.id)}
        completedAt={newestCompletedAt(inspectionsFor(inspectingFacility.id), inspectingFacility.id)}
        clonedResponses={clonedResponses}
        onSaved={() => handleInspectionComplete(formFacilityId)}
        onInspectionCompletedWithFacility={async (facility, inspectionId) => {
          await onInspectionRouteStopCompleted?.(facility.id, 'inspection', inspectionId);
        }}
        onClose={() => {
          setInspectingFacility(null);
          setClonedResponses(undefined);
        }}
      />
    );
  }

  if (viewingInspection) {
    const viewingFacility = facilities.find(f => f.id === viewingInspection.facility_id);
    if (!viewingFacility) {
      setViewingInspection(null);
      return null;
    }

    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 dark:from-gray-900 dark:via-gray-900 dark:to-gray-800">
        <InspectionViewer
          inspection={viewingInspection}
          facility={viewingFacility}
          onClose={() => setViewingInspection(null)}
          onClone={() => {
            setClonedResponses(viewingInspection.responses);
            setViewingInspection(null);
            setInspectingFacility(viewingFacility);
          }}
          canClone={true}
          userId={userId}
          accountId={accountId}
        />
      </div>
    );
  }

  // List work happens only when the list is on screen (not behind the form).
  const filteredFacilities = getFilteredFacilities();

  // Calculate counts based on view mode
  const incompleteCount = facilitiesWithDistance.filter(f => !getFacilityRouteRenderModel(f).showRouteCheck).length;

  const completedCount = facilitiesWithDistance.filter(f => getFacilityRouteRenderModel(f).showRouteCheck).length;

  const expiredCount = viewMode === 'plans'
    ? facilitiesWithDistance.filter(f => { const s = getSPCCPlanStatus(f); return s === 'expired' || s === 'expiring' || s === 'overdue'; }).length
    : viewMode === 'ldar'
      ? facilitiesWithDistance.filter(f => { const c = getFacilityLdarCompliance(f); return c.status === 'overdue' || c.status === 'due_soon_30'; }).length
      : facilitiesWithDistance.filter(f => getInspectionStatus(f) === 'expired').length;

  const draftCount = viewMode === 'plans'
    ? 0
    : viewMode === 'ldar'
      ? facilitiesWithDistance.filter(f => (f.ldar_open_leaks_count ?? 0) > 0).length
      : facilitiesWithDistance.filter(f => getInspectionStatus(f) === 'draft').length;

  const routeFocusFacility = sortBy === 'route' ? facilitiesWithDistance.find(f => f.routeFocus) : undefined;
  const hasRouteNearby = sortBy === 'route' && !!facilitiesWithDistance[0]?.routeNearby;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 transition-colors duration-200">
      <div className="sticky top-0 z-30 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 transition-colors duration-200">
        <div className="max-w-[700px] mx-auto px-4 py-3">
          <div className="flex items-center justify-between mb-3">
            <div>
              {/* "Survey Mode" label removed here — the global top nav already
                  renders it on both mobile and desktop. Keep just the subtitle
                  so we don't show the title twice. */}
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Team {teamNumber} Route
                {selectedFacilityIds.size > 0 && (
                  <span className="ml-2 text-blue-600 dark:text-blue-400">({selectedFacilityIds.size} selected)</span>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {selectedFacilityIds.size > 0 && (
                <button
                  onClick={() => setShowExportPopup(true)}
                  className="flex items-center gap-1 px-3 py-1.5 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors text-sm"
                >
                  <Download className="w-4 h-4" />
                  Export
                </button>
              )}
              <button
                onClick={async () => {
                  setIsRefreshing(true);
                  console.log('[SurveyMode] Manual refresh triggered');
                  await Promise.all([loadInspections(), loadPlans()]);
                  setIsRefreshing(false);
                }}
                disabled={isRefreshing}
                className={`p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors ${isRefreshing ? 'opacity-50 cursor-not-allowed' : ''}`}
                title="Refresh data"
              >
                <RefreshCw className={`w-4 h-4 text-gray-600 dark:text-gray-300 ${isRefreshing ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>
          {currentPosition && locationAccuracy && (
            <div className="flex items-center gap-2 px-3 py-1.5 bg-gray-50 dark:bg-gray-700 rounded-lg mb-3 text-xs transition-colors duration-200">
              <Target className={`w-3.5 h-3.5 ${locationAccuracy < 50 ? 'text-green-600' : locationAccuracy < 100 ? 'text-yellow-600' : 'text-orange-600'}`} />
              <span className="text-gray-600 dark:text-gray-300">
                Location: {locationAccuracy < 50 ? 'Excellent' : locationAccuracy < 100 ? 'Good' : 'Fair'} ({Math.round(locationAccuracy)}m)
              </span>
            </div>
          )}

          {locationError && locationErrorCode === 3 && (
            <div className="mb-3 p-2 bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg flex items-center gap-2">
              <Compass className="w-4 h-4 text-gray-500 dark:text-gray-300 flex-shrink-0" />
              <p className="text-xs text-gray-700 dark:text-gray-200">{locationError}</p>
            </div>
          )}

          {locationError && locationErrorCode !== 3 && (
            <div className="mb-3 p-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 flex-shrink-0" />
              <p className="flex-1 text-xs text-red-800 dark:text-red-300">{locationError}</p>
              <button
                type="button"
                onClick={retryLocation}
                className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-red-700 dark:text-red-200 bg-white dark:bg-red-900/40 border border-red-200 dark:border-red-700 rounded-md hover:bg-red-100 dark:hover:bg-red-900/60 flex-shrink-0"
              >
                <RefreshCw className="w-3 h-3" />
                Retry
              </button>
            </div>
          )}

          <div className={`grid ${viewMode === 'plans' ? 'grid-cols-4' : 'grid-cols-5'} gap-2 mb-3`}>
            <button
              onClick={() => setFilter('all')}
              className={`p-2 rounded-lg transition-all ${filter === 'all'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                }`}
            >
              <div className="text-lg font-bold">{facilitiesWithDistance.length}</div>
              <div className="text-[10px] opacity-90">All Sites</div>
            </button>
            <button
              onClick={() => setFilter('incomplete')}
              className={`p-2 rounded-lg transition-all ${filter === 'incomplete'
                ? 'bg-orange-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                }`}
            >
              <div className="text-lg font-bold">{incompleteCount}</div>
              <div className="text-[10px] opacity-90">{viewMode === 'plans' ? 'Missing' : viewMode === 'ldar' ? 'Needed' : 'Incomplete'}</div>
            </button>
            {(viewMode === 'inspections' || viewMode === 'all' || viewMode === 'ldar') && (
              <button
                onClick={() => setFilter('draft')}
                className={`p-2 rounded-lg transition-all ${filter === 'draft'
                  ? 'bg-yellow-600 text-white'
                  : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                  }`}
              >
                <div className="text-lg font-bold">{draftCount}</div>
                <div className="text-[10px] opacity-90">{viewMode === 'ldar' ? 'Open Leaks' : 'Draft'}</div>
              </button>
            )}
            <button
              onClick={() => setFilter('completed')}
              className={`p-2 rounded-lg transition-all ${filter === 'completed'
                ? 'bg-green-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                }`}
            >
              <div className="text-lg font-bold">{completedCount}</div>
              <div className="text-[10px] opacity-90">{viewMode === 'plans' ? 'Valid' : viewMode === 'ldar' ? 'Current' : 'Complete'}</div>
            </button>
            <button
              onClick={() => setFilter('expired')}
              className={`p-2 rounded-lg transition-all ${filter === 'expired'
                ? 'bg-red-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                }`}
            >
              <div className="text-lg font-bold">{expiredCount}</div>
              <div className="text-[10px] opacity-90">{viewMode === 'plans' || viewMode === 'ldar' ? 'Overdue' : 'Expired'}</div>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search facilities..."
                className="w-full px-3 py-2 pl-9 text-sm border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-800 text-gray-900 dark:text-white dark:text-white transition-colors duration-200"
              />
              <Search className="absolute left-3 top-2.5 w-4 h-4 text-gray-400 dark:text-gray-500" />
            </div>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'distance' | 'name' | 'status' | 'route')}
              className="px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-800 text-gray-900 dark:text-white dark:text-white transition-colors duration-200"
            >
              <option value="distance">Distance</option>
              <option value="route">Route Order</option>
              <option value="name">Name</option>
              <option value="status">Status</option>
            </select>
          </div>
        </div>
      </div>

      <div id="facility-list-container" ref={facilityListRef} className="max-w-[700px] mx-auto px-4 py-3" style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 280px)' }}>
        {sortBy === 'distance' && currentPosition && filteredFacilities.length > 0 && (
          <div className="mb-3 px-3 py-2 bg-gradient-to-r from-blue-50 to-blue-100 dark:from-blue-900 dark:to-blue-800 border border-blue-200 dark:border-blue-700 rounded-lg flex items-center gap-2">
            <div className="flex items-center gap-2 flex-1">
              <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center">
                <Compass className="w-4 h-4 text-white" />
              </div>
              <div>
                <p className="text-xs font-semibold text-blue-900 dark:text-blue-100">Sorted by Nearest Location</p>
                <p className="text-[10px] text-blue-700 dark:text-blue-200">Sites are ordered by distance from your current position</p>
              </div>
            </div>
            <TrendingUp className="w-4 h-4 text-blue-600" />
          </div>
        )}

        {sortBy === 'route' && filteredFacilities.length > 0 && (
          <div className="mb-3 px-3 py-2 bg-gradient-to-r from-green-50 to-green-100 dark:from-green-900 dark:to-green-800 border border-green-200 dark:border-green-700 rounded-lg flex items-center gap-2">
            <div className="flex items-center gap-2 flex-1">
              <div className="w-8 h-8 bg-green-600 rounded-lg flex items-center justify-center">
                <Route className="w-4 h-4 text-white" />
              </div>
              <div>
                <p className="text-xs font-semibold text-green-900 dark:text-green-100">Sorted by Route Order</p>
                <p className="text-[10px] text-green-700 dark:text-green-200">
                  {routeFocusFacility?.day && routeFocusFacility.routeOrderNumber
                    ? `${hasRouteNearby ? 'A nearer site not on the route is listed first. Next stop is' : 'Starting at'} Day ${routeFocusFacility.day}, stop ${routeFocusFacility.routeOrderNumber} (first stop not done yet). Earlier stops are listed after, dimmed.`
                    : hasRouteNearby
                      ? 'A nearby site not on the route is listed first, then planned day and stop order'
                      : 'Sites shown in planned day and stop order'}
                </p>
              </div>
            </div>
            <Target className="w-4 h-4 text-green-600" />
          </div>
        )}

        {(filteredFacilities.length > 0 || isCustomRouteActive) && (
          <div className="mb-2 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              {filteredFacilities.length > 0 && (
                <button
                  onClick={() => {
                    if (selectedFacilityIds.size === filteredFacilities.length) {
                      setSelectedFacilityIds(new Set());
                    } else {
                      setSelectedFacilityIds(new Set(filteredFacilities.map(f => f.id)));
                    }
                  }}
                  className="flex items-center gap-2 px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors bg-white dark:bg-gray-800 text-gray-900 dark:text-white dark:text-white"
                >
                  <input
                    type="checkbox"
                    checked={filteredFacilities.length > 0 && selectedFacilityIds.size === filteredFacilities.length}
                    readOnly
                    className="w-4 h-4 text-blue-600 rounded"
                  />
                  Select All ({filteredFacilities.length})
                </button>
              )}
              {selectedFacilityIds.size > 0 && selectedFacilityIds.size !== filteredFacilities.length && (
                <button
                  onClick={() => setSelectedFacilityIds(new Set())}
                  className="text-xs text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:text-white dark:hover:text-white"
                >
                  Clear Selection
                </button>
              )}
            </div>

            {/* "Show off-route facilities" toggle — only meaningful when a
                custom route is active. Lets a tech see nearby facilities
                that aren't in their current route (use case: drive to a
                neighboring site that needs a survey). Off-route rows are
                visually dimmed and tagged so they aren't confused with
                in-route ones. */}
            {isCustomRouteActive && (
              <button
                onClick={() => setShowOffRoute(!showOffRoute)}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  showOffRoute
                    ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700'
                    : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
                }`}
                title={showOffRoute ? 'Hide off-route facilities' : 'Show off-route facilities'}
              >
                <MapPin className="w-3.5 h-3.5" />
                {showOffRoute ? 'Showing All' : 'Show Off-Route'}
              </button>
            )}
          </div>
        )}

        <div className="space-y-2">
          {filteredFacilities.length === 0 ? (
            <div className="text-center py-12">
              <Filter className="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-3" />
              <h3 className="text-sm font-semibold text-gray-900 dark:text-white dark:text-white mb-1">No facilities found</h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">Try adjusting your filters or search</p>
            </div>
          ) : (
            filteredFacilities.map((facility, index) => {
              const status = getInspectionStatus(facility);
              const routeRenderModel = getFacilityRouteRenderModel(facility);
              const isExpanded = expandedFacility === facility.id;
              const facilityInspections = inspectionsFor(facility.id);
              const latestInspection = facilityInspections[0];
              const isEarlierRouteStop = sortBy === 'route' && !!facility.routeEarlier;
              const isRouteNearby = sortBy === 'route' && !!facility.routeNearby;
              // When a nearby off-route site sits above it, the route's next
              // stop gets a ring in its day colour so it still reads as the
              // main next step.
              const isEmphasizedRouteFocus = hasRouteNearby && sortBy === 'route' && !!facility.routeFocus;
              const facilityPlans = plansByFacility[facility.id] || [];
              // "On route" only matters when a custom route is active. Without
              // one, treat every visible facility as on-route (no badge). With
              // one, anything not in routeFacilityIdSet is off-route.
              const isOffRoute = isCustomRouteActive && !routeFacilityIdSet.has(facility.id);
              const isOnRouteHighlighted = isCustomRouteActive && !isOffRoute && showOffRoute;
              const isSelected = selectedFacilityId === facility.id;
              const planRouteStop = planRouteStopsByFacilityId?.get(facility.id);
              const isCompletedOnThisOuting = planRouteStop?.status === 'completed';
              const isSavingRouteStop = planRouteSavingFacilityId === facility.id;
              const showInspectionHistory = (viewMode === 'inspections' || viewMode === 'all') && facilityInspections.length > 0;
              const showPlanHistory = (viewMode === 'plans' || viewMode === 'all') && facilityPlans.some(p => p.pe_stamp_date || p.recertified_date || p.plan_url);
              const hasAnyHistory = showInspectionHistory || showPlanHistory;

              // Border/ring rules:
              //   - Off-route: faint dashed gray ring + dimmed bg, takes
              //     precedence over completion-color border so the tech
              //     immediately recognises "this isn't on my route".
              //   - On-route + showOffRoute ON: solid emerald ring so the
              //     route members stand out among the off-route ones.
              //   - Otherwise: existing completion-state border.
              let cardBorderClass: string;
              let cardBgClass = 'bg-white dark:bg-gray-800';
              if (isRouteNearby) {
                // Neutral, not dimmed: worth a look, but not a route stop.
                cardBorderClass = 'border border-gray-400 dark:border-gray-500';
                cardBgClass = 'bg-gray-50 dark:bg-gray-800/60';
              } else if (isOffRoute) {
                cardBorderClass = 'border border-dashed border-gray-300 dark:border-gray-600';
                cardBgClass = 'bg-gray-50 dark:bg-gray-800/60';
              } else if (isEmphasizedRouteFocus) {
                cardBorderClass = 'border-2 border-green-600 dark:border-green-500';
              } else if (isOnRouteHighlighted) {
                cardBorderClass = 'border-2 border-emerald-500';
              } else {
                cardBorderClass = getBorderColorClass(facility, routeRenderModel.showRouteCheck ? 'completed' : 'incomplete');
              }

              return (
                <div
                  key={facility.id}
                  // Row click expands the row's actions but never collapses
                  // them — collapsing is reserved for the explicit chevron in
                  // the actions area. This stops accidental taps on the row
                  // body from hiding Manage / History.
                  onClick={() => {
                    if (!isSelected) setSelectedFacilityId(facility.id);
                  }}
                  className={`${cardBgClass} rounded-lg shadow-sm hover:shadow-md transition-all cursor-pointer ${cardBorderClass} ${isEarlierRouteStop ? 'opacity-60' : isOffRoute && !isRouteNearby ? 'opacity-90' : ''}`}
                  style={isEmphasizedRouteFocus && facility.day
                    ? { borderColor: getRouteDayColor(facility.day), boxShadow: `0 0 0 2px ${getRouteDayColor(facility.day)}33` }
                    : undefined}
                >
                  <div className="p-3">
                    <div className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        checked={selectedFacilityIds.has(facility.id)}
                        onChange={(e) => {
                          const newSelected = new Set(selectedFacilityIds);
                          if (e.target.checked) {
                            newSelected.add(facility.id);
                          } else {
                            newSelected.delete(facility.id);
                          }
                          setSelectedFacilityIds(newSelected);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="mt-1 w-4 h-4 text-blue-600 rounded flex-shrink-0"
                      />
                      <div className="relative flex-shrink-0">
                        <div
                          className="w-8 h-8 rounded-lg flex items-center justify-center text-sm font-bold text-white"
                          style={{
                            backgroundColor: facility.day ? getRouteDayColor(facility.day) : '#9CA3AF'
                          }}
                        >
                          {sortBy === 'route' && facility.routeOrderNumber ? facility.routeOrderNumber : index + 1}
                        </div>
                        {sortBy === 'distance' && index === 0 && currentPosition && (
                          <div className="absolute -top-1 -right-1 w-3 h-3 bg-blue-600 rounded-full flex items-center justify-center" title="Nearest facility">
                            <Target className="w-2 h-2 text-white" />
                          </div>
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <div className="flex-1">
                            <h3 className="text-sm font-semibold text-gray-900 dark:text-white dark:text-white mb-0.5">{facility.name}</h3>
                            {facility.address && (
                              <p className="text-xs text-gray-500 dark:text-gray-400">{facility.address}</p>
                            )}
                          </div>

                          {currentPosition && (
                            <div className="text-right">
                              <div className="flex items-center gap-1 text-xs font-semibold text-gray-900 dark:text-white dark:text-white">
                                <Compass className="w-3 h-3 text-blue-600" />
                                {formatDistance(facility.distance)}
                              </div>
                              <div className="text-[10px] text-gray-500 dark:text-gray-400">{getDirectionLabel(facility.bearing)}</div>
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 mb-2">
                          {/* Route-membership pill — only rendered when a
                              custom route is active. Off-route is the loud
                              one (gray "Off Route" with a MapPin) so a tech
                              never confuses it with a route member. */}
                          {sortBy === 'route' && facility.routeFocus && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-green-600 text-white">
                              <Target className="w-2.5 h-2.5" />
                              Next Stop
                            </span>
                          )}
                          {isEarlierRouteStop && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
                              Earlier Stop
                            </span>
                          )}
                          {isRouteNearby && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 border border-gray-300 dark:border-gray-600">
                              <MapPin className="w-2.5 h-2.5" />
                              Nearby · not on route
                            </span>
                          )}
                          {isCustomRouteActive && isOffRoute && !isRouteNearby && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 border border-gray-300 dark:border-gray-600">
                              <MapPin className="w-2.5 h-2.5" />
                              Off Route
                            </span>
                          )}
                          {isCustomRouteActive && !isOffRoute && showOffRoute && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-700">
                              <Route className="w-2.5 h-2.5" />
                              On Route
                            </span>
                          )}

                          {/* Mode-aware status: SPCC plan badge in plans
                              mode, inspection badge in inspections mode,
                              both in 'all' mode. */}
                          {(viewMode === 'inspections' || viewMode === 'all') && (
                            <>
                              {status === 'completed' && <SPCCInspectionBadge className="text-[10px]" />}
                              {status === 'expired' && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-red-100 dark:bg-red-900 text-red-700 dark:text-red-200">
                                  <AlertCircle className="w-2.5 h-2.5" />
                                  Expired
                                </span>
                              )}
                              {status === 'draft' && (() => {
                                const draft = pickLatestDraft(facilityInspections, facility.id);
                                const starter = draft ? draftStarterName(draft) : null;
                                return (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-yellow-100 dark:bg-yellow-900 text-yellow-800 dark:text-yellow-200">
                                    <FileText className="w-2.5 h-2.5" />
                                    {starter ? `Draft · ${starter}` : 'Draft'}
                                  </span>
                                );
                              })()}
                              {status === 'incomplete' && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-orange-200">
                                  <Clock className="w-2.5 h-2.5" />
                                  Pending
                                </span>
                              )}
                            </>
                          )}

                          {!isOffRoute && (
                            <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold ${routeRenderModel.showRouteCheck ? 'bg-green-600 text-white' : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200'}`}>
                              {routeRenderModel.showRouteCheck ? <CheckCircle className="h-2.5 w-2.5" /> : <Clock className="h-2.5 w-2.5" />}
                              {routeRenderModel.showRouteCheck ? 'Route Complete' : 'Route Pending'}
                            </span>
                          )}

                          {facility.day && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-200">
                              <Calendar className="w-2.5 h-2.5" />
                              Day {facility.day}
                            </span>
                          )}

                          <GateCodeBadge hasGateLock={facility.has_gate_lock} gateCode={facility.gate_code} />

                          {(viewMode === 'plans' || viewMode === 'all') && (
                            <SPCCStatusBadge facility={facility} className="text-[10px]" />
                          )}

                          {canAccessLdarMode && viewMode === 'ldar' && (() => {
                            const ldarComp = getFacilityLdarCompliance(facility);
                            const tone =
                              ldarComp.status === 'overdue'
                                ? 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-200'
                                : ldarComp.status === 'due_soon_30' || ldarComp.status === 'pending_initial'
                                  ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200'
                                  : ldarComp.status === 'due_60'
                                    ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-200'
                                    : 'bg-teal-100 dark:bg-teal-900/40 text-teal-800 dark:text-teal-200';
                            const walkingPathUrl = getLdarPlanFileHref(facility);
                            return (
                              <>
                                <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${tone}`}>
                                  <Wind className="w-2.5 h-2.5" />
                                  {ldarComp.label}
                                </span>
                                <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200">
                                  {ldarComp.method} · {LDAR_FREQUENCY_LABELS[ldarComp.frequency]}
                                </span>
                                {ldarComp.openLeaksCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setLdarDetailTab('leaks');
                                      setLdarDetailFacility(facility);
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-red-600 text-white hover:bg-red-700"
                                  >
                                    <Flame className="w-2.5 h-2.5" />
                                    {ldarComp.openLeaksCount} Open Leak{ldarComp.openLeaksCount === 1 ? '' : 's'}
                                  </button>
                                )}
                                {walkingPathUrl && (
                                  <a
                                    href={walkingPathUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(event) => event.stopPropagation()}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-200 hover:underline"
                                  >
                                    <Navigation className="w-2.5 h-2.5" />
                                    Walking Path
                                  </a>
                                )}
                                {ldarComp.lastSurveyDate && (
                                  <span className="text-[10px] text-gray-500 dark:text-gray-400">
                                    LDAR: {parseLocalDate(ldarComp.lastSurveyDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}
                                  </span>
                                )}
                              </>
                            );
                          })()}

                          {canAccessLdarMode && viewMode === 'all' && (facility.ldar_open_leaks_count ?? 0) > 0 && (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setLdarDetailTab('leaks');
                                setLdarDetailFacility(facility);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-200 hover:bg-red-200"
                            >
                              <Flame className="w-2.5 h-2.5" />
                              {facility.ldar_open_leaks_count} LDAR Leak{(facility.ldar_open_leaks_count ?? 0) === 1 ? '' : 's'}
                            </button>
                          )}

                          {viewMode === 'plans' && !isOffRoute && onPlanRouteStopChange && (
                            <button
                              type="button"
                              disabled={isSavingRouteStop}
                              onClick={(event) => {
                                event.stopPropagation();
                                void onPlanRouteStopChange(facility.id, !isCompletedOnThisOuting);
                              }}
                              title={
                                isCompletedOnThisOuting
                                  ? 'Reopen this route stop only. Facility photo history stays intact.'
                                  : facility.photos_taken
                                    ? 'Photos are on file from an earlier visit. Complete this stop for the current outing.'
                                    : 'Complete this stop and record the photo visit.'
                              }
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold transition-colors disabled:opacity-50 ${
                                isCompletedOnThisOuting
                                  ? 'bg-green-600 text-white hover:bg-green-700'
                                  : 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-600'
                              }`}
                            >
                              {isSavingRouteStop ? (
                                <RefreshCw className="w-2.5 h-2.5 animate-spin" />
                              ) : (
                                <Camera className="w-2.5 h-2.5" />
                              )}
                              {isCompletedOnThisOuting ? 'Done This Outing' : 'Route Pending'}
                            </button>
                          )}

                          {activeCustomSurveyType && getCompletionStatus && (() => {
                            const comp = getCompletionStatus(facility.id, activeCustomSurveyType.id);
                            if (comp.total === 0) return null;
                            const isDone = comp.percent === 100;
                            return (
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${
                                  isDone
                                    ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
                                }`}
                              >
                                <ClipboardList className="w-2.5 h-2.5" />
                                {activeCustomSurveyType.name}: {comp.completed}/{comp.total}
                              </span>
                            );
                          })()}

                          {/* "Last:" mini-label adapts to mode — in plans
                              mode it shows the latest PE stamp / recert
                              date; in inspection mode the latest inspection
                              date; in 'all' mode whichever is more recent
                              is shown alongside its label. */}
                          {(viewMode === 'inspections' || viewMode === 'all') && latestInspection && (
                            <span className="text-[10px] text-gray-500 dark:text-gray-400">
                              Insp: {formatRowInspectionDay(getEffectiveInspectionTimestamp(latestInspection))}
                            </span>
                          )}
                          {(viewMode === 'plans' || viewMode === 'all') && (() => {
                            // Pick the most informative plan date: recertified
                            // wins over PE stamp because it's strictly more
                            // recent. Falls back to facility-level mirror so
                            // legacy single-berm rows still surface a date.
                            const allDates: string[] = [];
                            facilityPlans.forEach(p => {
                              if (p.recertified_date) allDates.push(p.recertified_date);
                              else if (p.pe_stamp_date) allDates.push(p.pe_stamp_date);
                            });
                            if (allDates.length === 0) {
                              if (facility.recertified_date) allDates.push(facility.recertified_date);
                              else if (facility.spcc_pe_stamp_date) allDates.push(facility.spcc_pe_stamp_date);
                            }
                            if (allDates.length === 0) return null;
                            const latest = allDates.sort().reverse()[0];
                            return (
                              <span className="text-[10px] text-gray-500">
                                Plan: {parseLocalDate(latest).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}
                              </span>
                            );
                          })()}
                        </div>

                        {isSelected && (
                          <>
                            {/* Explicit close chevron — replaces the old
                                "click row to collapse" behavior. Without it
                                there'd be no way to fold the action panel
                                back up once expanded. */}
                            <div className="flex items-center justify-end mb-1.5">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedFacilityId(null);
                                  setExpandedFacility(null);
                                }}
                                className="flex items-center gap-1 px-2 py-0.5 text-[10px] text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                                title="Collapse"
                              >
                                <ChevronUp className="w-3 h-3" />
                                Close
                              </button>
                            </div>

                            {/* Primary actions. In 'all' mode we show both
                                Inspect AND SPCC Plan side-by-side so the
                                tech can pick whichever is needed; in single-
                                mode views we show one primary action and a
                                Navigate button. */}
                            {activeCustomSurveyType ? (
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setNavigationTarget(facility);
                                  }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-xs font-medium"
                                >
                                  <Navigation className="w-3.5 h-3.5" />
                                  Navigate
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setCustomSurveyFacility(facility);
                                  }}
                                  style={{ backgroundColor: activeCustomSurveyType.color || '#2563eb' }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-white rounded-lg hover:opacity-90 transition-opacity text-xs font-medium"
                                >
                                  <ClipboardList className="w-3.5 h-3.5" />
                                  {activeCustomSurveyType.name}
                                </button>
                              </div>
                            ) : viewMode === 'all' ? (
                              <div className={`grid grid-cols-2 ${canAccessLdarMode ? 'sm:grid-cols-4' : 'sm:grid-cols-3'} gap-2`}>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setNavigationTarget(facility);
                                  }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-xs font-medium"
                                >
                                  <Navigation className="w-3.5 h-3.5" />
                                  Navigate
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setInspectingFacility(facility);
                                  }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors text-xs font-medium"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                  {status === 'completed' ? 'Re-inspect' : 'Inspect'}
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSpccPlanDetailFacility(facility);
                                  }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-violet-600 text-white rounded-lg hover:bg-violet-700 transition-colors text-xs font-medium"
                                >
                                  <Stamp className="w-3.5 h-3.5" />
                                  SPCC Plan
                                </button>
                                {canAccessLdarMode && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setLdarSurveyFacility(facility);
                                    }}
                                    className="flex items-center justify-center gap-1.5 px-3 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 transition-colors text-xs font-medium"
                                  >
                                    <Wind className="w-3.5 h-3.5" />
                                    LDAR
                                  </button>
                                )}
                              </div>
                            ) : viewMode === 'ldar' ? (
                              <div className="space-y-2">
                                <div className="grid grid-cols-3 gap-2">
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNavigationTarget(facility);
                                    }}
                                    className="flex items-center justify-center gap-1.5 px-2.5 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-xs font-medium"
                                  >
                                    <Navigation className="w-3.5 h-3.5" />
                                    Navigate
                                  </button>
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setLdarSurveyFacility(facility);
                                    }}
                                    className="flex items-center justify-center gap-1.5 px-2.5 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 transition-colors text-xs font-medium"
                                  >
                                    <Wind className="w-3.5 h-3.5" />
                                    Log Survey
                                  </button>
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setLdarLeakFacility(facility);
                                    }}
                                    className="flex items-center justify-center gap-1.5 px-2.5 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors text-xs font-medium"
                                  >
                                    <Flame className="w-3.5 h-3.5" />
                                    Tag Leak
                                  </button>
                                </div>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setLdarDetailTab('schedule');
                                    setLdarDetailFacility(facility);
                                  }}
                                  className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 bg-teal-50 dark:bg-teal-900/20 text-teal-700 dark:text-teal-300 rounded-lg border border-teal-200 dark:border-teal-800 text-xs font-semibold"
                                >
                                  LDAR Details, Schedule & Walking Path
                                </button>
                              </div>
                            ) : (
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setNavigationTarget(facility);
                                  }}
                                  className="flex items-center justify-center gap-1.5 px-3 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-xs font-medium"
                                >
                                  <Navigation className="w-3.5 h-3.5" />
                                  Navigate
                                </button>

                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (viewMode === 'plans') {
                                      setSpccPlanDetailFacility(facility);
                                    } else {
                                      console.log('[SurveyMode] Starting inspection', {
                                        facilityId: facility.id,
                                        facilityName: facility.name,
                                        userId,
                                        accountId,
                                        teamNumber,
                                        currentStatus: status,
                                        timestamp: new Date().toISOString()
                                      });
                                      setInspectingFacility(facility);
                                    }
                                  }}
                                  className={`flex items-center justify-center gap-1.5 px-3 py-2 text-white rounded-lg transition-colors text-xs font-medium ${viewMode === 'plans' ? 'bg-violet-600 hover:bg-violet-700' : 'bg-green-600 hover:bg-green-700'}`}
                                >
                                  {viewMode === 'plans' ? <Stamp className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                                  {viewMode === 'plans' ? 'SPCC Plan' : status === 'completed' ? 'Re-inspect' : 'Inspect'}
                                </button>
                              </div>
                            )}

                            {/* History toggle — label and count adapt to the
                                current view mode so the dropdown matches
                                what the tech is looking for. In 'all' mode
                                we show a generic "History" with the union
                                count when both data types exist. */}
                            {hasAnyHistory && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedFacility(isExpanded ? null : facility.id);
                                }}
                                className="w-full mt-2 flex items-center justify-center gap-1.5 px-3 py-1.5 bg-gray-50 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors text-xs font-medium border border-gray-200 dark:border-gray-600"
                              >
                                <History className="w-3 h-3" />
                                {viewMode === 'plans'
                                  ? `Plan History (${facilityPlans.filter(p => p.pe_stamp_date || p.recertified_date || p.plan_url).length})`
                                  : viewMode === 'inspections'
                                    ? `Inspection History (${facilityInspections.length})`
                                    : `History (${facilityInspections.length + facilityPlans.filter(p => p.pe_stamp_date || p.recertified_date || p.plan_url).length})`}
                                {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                              </button>
                            )}

                            {userRole !== 'user' && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setManagingInspectionsFacility(facility);
                                }}
                                className="w-full mt-1.5 flex items-center justify-center gap-1.5 px-3 py-1.5 bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors text-xs font-medium border border-gray-200 dark:border-gray-600"
                              >
                                <List className="w-3 h-3" />
                                Manage
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {isExpanded && hasAnyHistory && (
                      <div
                        className="mt-2 pt-2 border-t border-gray-200 dark:border-gray-700 space-y-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {/* Inspection history block — visible in 'inspections'
                            and 'all' modes when there are inspections. */}
                        {showInspectionHistory && (
                          <>
                            {viewMode === 'all' && (
                              <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 px-1">
                                Inspections
                              </p>
                            )}
                            {facilityInspections.slice(0, 3).map(inspection => (
                              <div
                                key={inspection.id}
                                className="flex items-center justify-between p-2 bg-gray-50 dark:bg-gray-700 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors"
                              >
                                <div className="flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-xs font-semibold text-gray-900 dark:text-white">
                                      {new Date(getEffectiveInspectionTimestamp(inspection)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}
                                    </span>
                                    {inspection.status === 'draft' ? (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-yellow-100 text-yellow-800">Draft</span>
                                    ) : (
                                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${isInspectionValid(inspection)
                                        ? 'bg-green-100 text-green-700'
                                        : 'bg-red-100 text-red-700'
                                        }`}>
                                        {isInspectionValid(inspection) ? 'Valid' : 'Expired'}
                                      </span>
                                    )}
                                  </div>
                                  {inspection.status === 'draft' ? (
                                    // Shared with the whole workspace; anyone can finish and sign it.
                                    <p className="text-[10px] text-gray-500 mt-0.5">
                                      Started by {draftStarterName(inspection) ?? 'a teammate'} · {formatDraftTimestamp(inspection.created_at)}
                                    </p>
                                  ) : inspection.inspector_name && (
                                    <p className="text-[10px] text-gray-500 mt-0.5">By {inspection.inspector_name}</p>
                                  )}
                                </div>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (inspection.status === 'draft') setInspectingFacility(facility);
                                    else setViewingInspection(inspection);
                                  }}
                                  className="p-1.5 text-blue-600 hover:bg-blue-50 rounded transition-colors"
                                  title={inspection.status === 'draft' ? 'Continue draft' : 'View'}
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ))}
                            {facilityInspections.length > 3 && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setManagingInspectionsFacility(facility);
                                }}
                                className="w-full text-xs text-blue-600 hover:text-blue-700 font-medium py-1.5 hover:bg-blue-50 rounded transition-colors"
                              >
                                View all {facilityInspections.length}
                              </button>
                            )}
                          </>
                        )}

                        {/* Plan history block — visible in 'plans' and 'all'
                            modes. One entry per berm with content; shows
                            recertified_date OR pe_stamp_date (recert wins),
                            plus a link to the PDF when present. Falls back
                            to legacy facility-level fields when no
                            multi-berm rows exist. */}
                        {showPlanHistory && (
                          <>
                            {viewMode === 'all' && (
                              <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 px-1 pt-1">
                                SPCC Plan
                              </p>
                            )}
                            {(() => {
                              // Build per-berm rows. If facilityPlans is empty
                              // but the facility has legacy fields, synthesise
                              // a single fake row so legacy single-berm
                              // facilities still show plan history.
                              const rows: Array<{
                                key: string;
                                bermLabel: string;
                                date: string | null;
                                isRecert: boolean;
                                planUrl: string | null;
                              }> = [];
                              if (facilityPlans.length > 0) {
                                facilityPlans.forEach(p => {
                                  const date = p.recertified_date || p.pe_stamp_date;
                                  if (date || p.plan_url) {
                                    rows.push({
                                      key: p.id,
                                      bermLabel: getBermDisplayLabel(p),
                                      date,
                                      isRecert: !!p.recertified_date,
                                      planUrl: p.plan_url,
                                    });
                                  }
                                });
                              } else if (facility.spcc_pe_stamp_date || facility.recertified_date || facility.spcc_plan_url) {
                                rows.push({
                                  key: 'legacy',
                                  bermLabel: 'SPCC Plan',
                                  date: facility.recertified_date || facility.spcc_pe_stamp_date || null,
                                  isRecert: !!facility.recertified_date,
                                  planUrl: facility.spcc_plan_url || null,
                                });
                              }
                              return rows.map(r => (
                                <div
                                  key={r.key}
                                  className="flex items-center justify-between p-2 bg-violet-50 dark:bg-violet-900/30 rounded-lg hover:bg-violet-100 dark:hover:bg-violet-900/50 transition-colors"
                                >
                                  <div className="flex-1">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="text-xs font-semibold text-gray-900 dark:text-white">
                                        {r.bermLabel}
                                      </span>
                                      {r.date && (
                                        <span className="text-[10px] text-gray-700 dark:text-gray-300">
                                          {parseLocalDate(r.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' })}
                                        </span>
                                      )}
                                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                                        r.isRecert
                                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300'
                                          : 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300'
                                      }`}>
                                        {r.isRecert ? 'Recertified' : 'PE Stamped'}
                                      </span>
                                    </div>
                                  </div>
                                  {r.planUrl && (
                                    <a
                                      href={r.planUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      onClick={(e) => e.stopPropagation()}
                                      className="p-1.5 text-violet-600 hover:bg-violet-100 dark:text-violet-300 dark:hover:bg-violet-900/50 rounded transition-colors"
                                      title="Open plan PDF"
                                    >
                                      <Eye className="w-3.5 h-3.5" />
                                    </a>
                                  )}
                                </div>
                              ));
                            })()}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setSpccPlanDetailFacility(facility);
                              }}
                              className="w-full text-xs text-violet-600 hover:text-violet-700 dark:text-violet-300 font-medium py-1.5 hover:bg-violet-50 dark:hover:bg-violet-900/30 rounded transition-colors"
                            >
                              Open SPCC Plan Details
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {navigationTarget && (
        (() => {
          // Guard against missing coordinates — popup would silently 404 in
          // Google/Apple Maps otherwise. Surface a clear message instead.
          // getCoords also rejects one blank coordinate (which Number() read
          // as 0) and out-of-range values, matching the list and map.
          const coords = getCoords(navigationTarget);
          if (!coords) {
            return (
              <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setNavigationTarget(null)}>
                <div className="bg-white dark:bg-gray-800 rounded-xl p-6 max-w-sm w-full shadow-2xl" onClick={(e) => e.stopPropagation()}>
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">No coordinates</h3>
                  <p className="text-sm text-gray-600 dark:text-gray-300 mb-4">
                    “{navigationTarget.name}” doesn't have a latitude / longitude on file, so we can't open Maps. Add coordinates to the facility to enable navigation.
                  </p>
                  <button onClick={() => setNavigationTarget(null)} className="w-full px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">Close</button>
                </div>
              </div>
            );
          }
          const { lat, lng } = coords;
          return (
            <NavigationPopup
              latitude={lat}
              longitude={lng}
              facilityName={navigationTarget.name}
              // Fall back to Google Maps + Earth when user_settings hasn't
              // been loaded yet (or doesn't exist for this account). The old
              // gate `userSettings &&` made Navigate silently no-op.
              mapPreference={userSettings?.map_preference || 'google'}
              includeGoogleEarth={userSettings?.include_google_earth ?? true}
              onClose={() => setNavigationTarget(null)}
              onShowOnMap={onShowOnMap ? () => {
                onShowOnMap(lat, lng);
              } : undefined}
            />
          );
        })()
      )}

      {managingInspectionsFacility && (
        <FacilityInspectionsManager
          facility={managingInspectionsFacility}
          userId={userId}
          userRole={userRole}
          onClose={() => setManagingInspectionsFacility(null)}
          onInspectionUpdated={() => {
            loadInspections();
            setManagingInspectionsFacility(null);
            if (onFacilitiesChange) {
              onFacilitiesChange();
            }
          }}
          onCloneInspection={(inspection) => {
            const targetFac = managingInspectionsFacility;
            setManagingInspectionsFacility(null);
            setClonedResponses(inspection.responses);
            setInspectingFacility(targetFac);
          }}
          onEditDraft={() => {
            const targetFac = managingInspectionsFacility;
            setClonedResponses(undefined);
            setManagingInspectionsFacility(null);
            setInspectingFacility(targetFac);
          }}
        />
      )}

      {spccPlanDetailFacility && (
        <SPCCPlanDetailModal
          facility={facilities.find(f => f.id === spccPlanDetailFacility.id) || spccPlanDetailFacility}
          onClose={() => setSpccPlanDetailFacility(null)}
          onFacilitiesChange={() => {
            loadInspections();
            if (onFacilitiesChange) onFacilitiesChange();
          }}
          onViewInspectionDetails={() => {
            setInspectingFacility(facilities.find(f => f.id === spccPlanDetailFacility.id) || spccPlanDetailFacility);
          }}
        />
      )}

      {canAccessLdarMode && ldarDetailFacility && (
        <LDARFacilityDetailModal
          facility={facilities.find(f => f.id === ldarDetailFacility.id) || ldarDetailFacility}
          accountId={accountId}
          userId={userId}
          initialTab={ldarDetailTab}
          onClose={() => setLdarDetailFacility(null)}
          onFacilityUpdated={() => onFacilitiesChange?.()}
          onLdarSurveyCompleted={(facId, survId) => {
            void onLdarRouteStopCompleted?.(facId, survId);
          }}
        />
      )}

      {canAccessLdarMode && ldarSurveyFacility && (
        <LDARSurveyModal
          isOpen={true}
          onClose={() => setLdarSurveyFacility(null)}
          accountId={accountId}
          userId={userId}
          facility={facilities.find(f => f.id === ldarSurveyFacility.id) || ldarSurveyFacility}
          onSaved={async (savedSurvey) => {
            if (savedSurvey.status === 'completed') {
              await onLdarRouteStopCompleted?.(ldarSurveyFacility.id, savedSurvey.id);
            }
            onFacilitiesChange?.();
          }}
        />
      )}

      {canAccessLdarMode && ldarLeakFacility && (
        <LDARLeakModal
          isOpen={true}
          onClose={() => setLdarLeakFacility(null)}
          accountId={accountId}
          userId={userId}
          facility={facilities.find(f => f.id === ldarLeakFacility.id) || ldarLeakFacility}
          onSaved={() => onFacilitiesChange?.()}
        />
      )}

      {activeCustomSurveyType && customSurveyFacility && (
        <FacilitySurveyView
          facility={facilities.find(f => f.id === customSurveyFacility.id) || customSurveyFacility}
          surveyType={activeCustomSurveyType}
          fields={getFieldsForType?.(activeCustomSurveyType.id) || []}
          existingData={getSurveyData?.(customSurveyFacility.id, activeCustomSurveyType.id) || []}
          userId={supabaseUser?.id || authUser?.authUserId || userId}
          onClose={() => setCustomSurveyFacility(null)}
          onSaved={() => {
            onSurveyDataSaved?.();
            onFacilitiesChange?.();
          }}
        />
      )}

      <button
        onClick={() => setShowSearch(!showSearch)}
        className="fixed bottom-[max(1.5rem,calc(env(safe-area-inset-bottom)+1rem))] right-6 w-14 h-14 bg-blue-600 text-white rounded-full shadow-lg hover:bg-blue-700 hover:shadow-xl transition-all flex items-center justify-center z-40"
        title="Quick Actions"
      >
        {showSearch ? <X className="w-6 h-6" /> : <Search className="w-6 h-6" />}
      </button>

      {showSearch && (
        <div className="fixed bottom-[calc(max(1.5rem,calc(env(safe-area-inset-bottom)+1rem))+4.5rem)] right-4 sm:right-6 bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 p-4 w-[calc(100vw-2rem)] max-w-xs z-40">
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-1 block">Search</label>
              <div className="relative">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search facilities..."
                  className="w-full px-3 py-2 pl-9 text-sm border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
                <Search className="absolute left-3 top-2.5 w-4 h-4 text-gray-400" />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-gray-700 dark:text-gray-200 dark:text-gray-200 mb-1 block">Sort By</label>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as 'distance' | 'name' | 'status' | 'route')}
                className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              >
                <option value="distance">Nearest First</option>
                <option value="route">Route Order</option>
                <option value="name">Alphabetical</option>
                <option value="status">By Status</option>
              </select>
            </div>
            <div className="pt-2 border-t border-gray-200 dark:border-gray-700">
              <div className="text-xs text-gray-500 dark:text-gray-400 space-y-1">
                <div className="flex justify-between">
                  <span>Total Sites:</span>
                  <span className="font-semibold text-gray-900 dark:text-white">{facilitiesWithDistance.length}</span>
                </div>
                <div className="flex justify-between">
                  <span>Showing:</span>
                  <span className="font-semibold text-gray-900 dark:text-white">{filteredFacilities.length}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {showExportPopup && (
        <ExportSurveys
          facilityIds={Array.from(selectedFacilityIds)}
          facilities={facilities}
          userId={userId}
          accountId={accountId}
          onClose={() => setShowExportPopup(false)}
        />
      )}

      {showDraftRecovery && recoveredDraftFacility && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-md w-full p-6 max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 bg-blue-100 dark:bg-blue-900/50 rounded-full flex items-center justify-center flex-shrink-0">
                <FileText className="w-6 h-6 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-gray-900 dark:text-white">Inspection Draft Found</h3>
                <p className="text-sm text-gray-600 dark:text-gray-400">Resume your in-progress inspection</p>
              </div>
            </div>

            <div className="bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700 rounded-lg p-4 mb-6">
              <p className="text-sm font-semibold text-blue-900 dark:text-blue-300 mb-1">{recoveredDraftFacility.name}</p>
              {recoveredDraftFacility.address && (
                <p className="text-xs text-blue-700 dark:text-blue-400">{recoveredDraftFacility.address}</p>
              )}
              <p className="text-xs text-blue-600 dark:text-blue-300 mt-2">
                You have unsaved work for this facility. Would you like to continue where you left off?
              </p>
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => {
                  // "Not now": keep the backup (it may be the only copy of
                  // these answers) but stop offering it. Opening the facility
                  // still restores it.
                  if (recoveredDraftKey) snoozeBackup(recoveredDraftKey);
                  setShowDraftRecovery(false);
                  setRecoveredDraftFacility(null);
                  setRecoveredDraftKey(null);
                }}
                className="flex-1 px-4 py-2.5 bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-white rounded-lg hover:bg-gray-300 dark:hover:bg-gray-600 font-medium transition-colors"
              >
                Dismiss
              </button>
              <button
                onClick={() => {
                  setInspectingFacility(recoveredDraftFacility);
                  setShowDraftRecovery(false);
                  setRecoveredDraftFacility(null);
                  setRecoveredDraftKey(null);
                }}
                className="flex-1 px-4 py-2.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium transition-colors"
              >
                Resume Inspection
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
