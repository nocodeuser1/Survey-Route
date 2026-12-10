import { useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import ModalPortal from './ModalPortal';
import { createPortal } from 'react-dom';
import L from 'leaflet';
import 'leaflet-rotate';
import { Square, Route, RefreshCw, Navigation, MapPin, Search, X, Menu, Building2, Navigation2, UserCog, CheckCircle, CheckSquare, Maximize2, Minimize2, Car, Crosshair, Home, SlidersHorizontal, Layers, ListFilter } from 'lucide-react';
import { OptimizationResult } from '../services/routeOptimizer';
import { HomeBase, supabase, UserSettings, Inspection, Facility, PlanRouteRunStop, RouteStatusScope, LDARLeak, SPCCPlan, LDARFacilityInventory } from '../lib/supabase';
import { fetchAllPages } from '../lib/fetchAllPages';
import { getRouteGeometry } from '../services/osrm';
import { getRouteDayColor } from '../utils/routeDayColors';
import { isFacilityInspectionCurrent } from '../utils/inspectionUtils';
import { getRouteStatusRenderModel } from '../utils/routeStatus';
import { getSPCCPlanStatus } from '../utils/spccStatus';
import NavigationPopup from './NavigationPopup';
import FacilityDetailModal from './FacilityDetailModal';
import { GateCodeBadge } from './GateCodeField';
import SPCCPlanDetailModal from './SPCCPlanDetailModal';
import LDARFacilityDetailModal from './LDARFacilityDetailModal';
import LDARSurveyModal from './LDARSurveyModal';
import LDARLeakModal from './LDARLeakModal';
import FacilityInspectionsManager from './FacilityInspectionsManager';
import InspectionForm from './InspectionForm';
import SpeedDisplay from './SpeedDisplay';
import MapFilterPanel, { type RegionOptionCount } from './MapFilterPanel';
import MapInvalidCoordsBanner, { type InvalidCoordFacilityItem } from './MapInvalidCoordsBanner';
import MapLocationDrawer from './MapLocationDrawer';
import { diagnoseCoordinates, getCoords, hasCoords } from '../utils/coordinates';
import { facilityNeedsLdarAttention } from '../utils/ldar';
import {
  MAP_BUCKET_META,
  createDefaultMapFilterState,
  evaluateFacilityMapStatus,
  pickWorstBucket,
  resolveFacilityRegionLabel,
  type FacilityMapEvaluation,
  type MapComplianceBucket,
  type MapEffectiveSurveyKind,
  type MapFilterState,
  type MapStatusLens,
} from '../utils/mapStatusEngine';
import {
  buildMapLocationGroups,
  summarizeGroupRouteStops,
  type MapLocationGroup,
} from '../utils/mapFacilityGrouping';
import { useAccount } from '../contexts/AccountContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { requestMapLocation } from '../utils/mapLocation';
import { newestCompletedAt } from '../utils/inspectionDeviceBackup';
import {
  cacheAccountLdarLeaks,
  cacheAccountSpccPlans,
  enqueueFacilityCreate,
  enqueueFacilityPatch,
  generateOfflineUuid,
  getCachedAccountLdarLeaks,
  getCachedAccountSpccPlans,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeLdarLeaksWithOfflineQueue,
  mergeSpccPlansWithOfflineQueue,
} from '../lib/offlineSyncEngine';

type BaseMapLayer = 'satellite' | 'street' | 'topo';
type LdarDetailTab = 'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory';

function readSavedBaseMapLayer(): BaseMapLayer {
  try {
    const saved = localStorage.getItem('sr_map_base_layer');
    if (saved === 'satellite' || saved === 'street' || saved === 'topo') {
      return saved;
    }
  } catch {
    // ignore storage access errors
  }
  return 'satellite';
}

function readSavedDueSoonDays(kind: MapEffectiveSurveyKind): number | null {
  try {
    const key = kind === 'ldar' ? 'sr_map_due_ldar' : 'sr_map_due_default';
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(1, Math.min(365, Math.round(parsed)));
  } catch {
    return null;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface RouteMapProps {
  result: OptimizationResult | null;
  homeBase: HomeBase | null;
  nextRouteDayNumber?: number;
  selectedDay?: number | null;
  /** Resolves true once the move is saved. facilityId is passed whenever the stop has one. */
  onReassignFacility?: (facilityIndex: number, fromDay: number, toDay: number, facilityId?: string) => boolean | Promise<boolean>;
  onBulkReassignFacilities?: (facilityKeys: string[], toDay: number) => boolean | Promise<boolean>;
  onRemoveFacilityFromRoute?: (facilityIndex: number, fromDay: number, facilityId?: string) => boolean | Promise<boolean>;
  /** True while a whole-plan route write is in flight; route-changing controls are disabled. */
  isRouteEditing?: boolean;
  /** Bump to re-fetch SPCC plans and LDAR leaks without remounting the map. */
  domainRefreshToken?: number;
  isFullScreen?: boolean;
  onUpdateRoute?: () => void;
  accountId?: string;
  settings?: UserSettings | null;
  inspections?: Inspection[];
  completedVisibility?: {
    hideAllCompleted: boolean;
    hideInternallyCompleted: boolean;
    hideExternallyCompleted: boolean;
    hideValidPlans: boolean;
    hideExpiringPlans: boolean;
    hideCurrentLdar?: boolean;
  };
  facilities?: Facility[];
  userId?: string;
  teamNumber?: number;
  onFacilitiesChange?: () => void;
  onShowOnMap?: (latitude: number, longitude: number) => void;
  targetCoords?: { latitude: number; longitude: number } | null;
  onNavigateToView?: (view: 'facilities' | 'route-planning' | 'survey' | 'settings') => void;
  onToggleHideCompleted?: () => void;
  onToggleMarkerScope?: () => void;
  onEnterFullscreen?: () => void;
  onExitFullscreen?: () => void;
  onClearTargetCoords?: () => void;
  onFacilityPatch?: (id: string, patch: Record<string, any>) => void;
  onAddFacilityToRoute?: (facilityId: string) => boolean | Promise<boolean>;
  /** Only a true result counts as saved. */
  onAddFacilitiesToRoute?: (facilityIds: string[]) => boolean | void | Promise<boolean | void>;
  navigationMode?: boolean;
  onNavigationModeChange?: (enabled: boolean) => void;
  onInspectionFormActiveChange?: (active: boolean) => void;
  onInspectionRouteStopCompleted?: (
    facilityId: string,
    source: 'inspection' | 'manual_internal' | 'manual_external',
    sourceRecordId: string,
  ) => Promise<boolean>;
  onLdarRouteStopCompleted?: (facilityId: string, surveyId: string) => Promise<boolean>;
  onManualInspectionCompletion?: (facilityId: string, completionType: 'internal' | 'external') => Promise<boolean>;
  triggerFitBounds?: number;
  onEditFacility?: (facility: Facility) => void;
  locationTracking?: boolean;
  onLocationTrackingChange?: (enabled: boolean) => void;
  // Widened 2026-05-20: 'all' | 'spcc_inspection' | 'spcc_plan' | <UUID for custom>.
  surveyType?: string;
  /**
   * Normalized survey-type discriminator added 2026-05-23.
   */
  surveyTypeKind?: 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom';
  showOnlyRouteFacilities?: boolean;
  planRouteStopsByFacilityId?: Map<string, PlanRouteRunStop>;
  routeStatusStopsByScope?: Record<RouteStatusScope, Map<string, PlanRouteRunStop>>;
  routeStatusRunInitialized?: Record<RouteStatusScope, boolean>;
  onPlanRouteStopChange?: (facilityId: string, completed: boolean) => Promise<boolean>;
  planRouteSavingFacilityId?: string | null;
}

type RouteFacilityIdentity = {
  id?: string;
  name: string;
};

/**
 * Resolve a saved route stop to its current facility row without allowing a
 * duplicate name to override a stable id. Only legacy saved stops that do not
 * contain an id are allowed to use the historical name fallback.
 */
function findCurrentFacilityForRouteStop(
  routeFacility: RouteFacilityIdentity,
  facilitiesById: Map<string, Facility>,
  facilities: Facility[],
): Facility | undefined {
  if (routeFacility.id) return facilitiesById.get(routeFacility.id);
  return facilities.find(facility => facility.name === routeFacility.name);
}

// Follow-me lands at this zoom the first time; after that it keeps whatever
// zoom you settle on. Panning or pinching pauses it, and it glides back this
// long after your finger lifts.
const FOLLOW_START_ZOOM = 16;
const FOLLOW_PAUSE_MS = 20_000;

// At this zoom and below, nearby markers merge into pixel-radius clusters, so
// every zoom step re-clusters. Above it markers stand alone and a zoom step
// needs no rebuild.
const CLUSTER_MAX_ZOOM = 11;

type RouteLinePoint = { latitude: number; longitude: number };
type RouteLineSpec = { day: number; locations: RouteLinePoint[] };

// Road geometry already fetched this session, keyed by the coordinate path.
// Module level so it survives remounts and the separate fullscreen map.
// Bounded: a full-detail day can hold thousands of points.
const ROAD_GEOMETRY_CACHE_LIMIT = 50;
const roadGeometryCache = new Map<string, [number, number][]>();
function roadGeometryKey(locations: RouteLinePoint[]): string {
  return locations.map(l => `${l.longitude},${l.latitude}`).join(';');
}
function readRoadGeometry(key: string): [number, number][] | undefined {
  const hit = roadGeometryCache.get(key);
  if (hit) {
    roadGeometryCache.delete(key);
    roadGeometryCache.set(key, hit);
  }
  return hit;
}
function storeRoadGeometry(key: string, coords: [number, number][]): void {
  roadGeometryCache.delete(key);
  roadGeometryCache.set(key, coords);
  while (roadGeometryCache.size > ROAD_GEOMETRY_CACHE_LIMIT) {
    const oldest = roadGeometryCache.keys().next().value;
    if (oldest === undefined) break;
    roadGeometryCache.delete(oldest);
  }
}

// The public OSRM server asks for about one request a second. Geometry
// requests go one at a time with at least this gap, across every map.
const ROAD_GEOMETRY_GAP_MS = 1100;
let lastRoadGeometryRequestAt = 0;
function waitForRoadGeometrySlot(signal: AbortSignal): Promise<void> {
  const wait = lastRoadGeometryRequestAt + ROAD_GEOMETRY_GAP_MS - Date.now();
  if (wait <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, wait);
    signal.addEventListener('abort', done);
  });
}

/**
 * Place a popover anchored at (x, y): above the point when it fits, otherwise
 * below; clamped inside the viewport. Returns the box's top-left and how far
 * the arrow sits from the box's centre.
 */
function placeAnchoredPopover(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margins: { top: number; bottom: number; side: number; gap: number },
): { left: number; top: number; arrowOffset: number; below: boolean } {
  const half = size.width / 2;
  const minCenter = margins.side + half;
  const maxCenter = viewport.width - margins.side - half;
  const center = minCenter > maxCenter
    ? viewport.width / 2
    : Math.min(maxCenter, Math.max(minCenter, anchor.x));
  const above = anchor.y - margins.gap - size.height >= margins.top;
  let top = above ? anchor.y - margins.gap - size.height : anchor.y + margins.gap;
  if (!above) {
    top = Math.min(top, viewport.height - margins.bottom - size.height);
    top = Math.max(margins.top, top);
  }
  const arrowLimit = Math.max(0, half - 16);
  const arrowOffset = Math.max(-arrowLimit, Math.min(arrowLimit, anchor.x - center));
  return { left: center - half, top, arrowOffset, below: !above };
}

export default function RouteMap({ result, homeBase, nextRouteDayNumber, selectedDay = null, onReassignFacility, onBulkReassignFacilities, onRemoveFacilityFromRoute, isRouteEditing = false, domainRefreshToken, isFullScreen = false, onUpdateRoute, accountId, settings, inspections = [], completedVisibility = { hideAllCompleted: false, hideInternallyCompleted: false, hideValidPlans: false, hideExpiringPlans: false, hideExternallyCompleted: false, hideCurrentLdar: false }, facilities = [], userId, teamNumber = 1, onFacilitiesChange, onFacilityPatch, onAddFacilityToRoute, onAddFacilitiesToRoute, onShowOnMap, targetCoords, onNavigateToView, onToggleHideCompleted, onToggleMarkerScope, onEnterFullscreen, onExitFullscreen, onClearTargetCoords, navigationMode: externalNavigationMode, onNavigationModeChange, onInspectionFormActiveChange, onInspectionRouteStopCompleted, onLdarRouteStopCompleted, onManualInspectionCompletion, triggerFitBounds, onEditFacility, locationTracking: externalLocationTracking, onLocationTrackingChange, surveyType = 'all', surveyTypeKind, showOnlyRouteFacilities = false, planRouteStopsByFacilityId, routeStatusStopsByScope, routeStatusRunInitialized }: RouteMapProps) {
  const { canAccessMode } = useAccount();
  const canAccessLdarMode = canAccessMode('ldar');
  const [localLdarRefreshSeq, setLocalLdarRefreshSeq] = useState(0);
  const { isOnline } = useOnlineStatus();
  const rawEffectiveKind: MapEffectiveSurveyKind =
    surveyTypeKind ??
    (surveyType === 'spcc_plan'
      ? 'spcc_plan'
      : surveyType === 'spcc_inspection'
        ? 'spcc_inspection'
        : surveyType === 'ldar'
          ? 'ldar'
          : 'all');
  const effectiveKind: MapEffectiveSurveyKind =
    rawEffectiveKind === 'ldar' && !canAccessLdarMode ? 'all' : rawEffectiveKind;
  const mapRef = useRef<L.Map | null>(null);
  const homeBaseRef = useRef(homeBase);
  homeBaseRef.current = homeBase;
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapWrapperRef = useRef<HTMLDivElement>(null);
  const [isMapActive, setIsMapActive] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [mapZoom, setMapZoom] = useState<number>(4);
  const [baseMapLayer, setBaseMapLayer] = useState<BaseMapLayer>(() => readSavedBaseMapLayer());
  const baseTileLayersRef = useRef<L.Layer[]>([]);
  const [userLocation, setUserLocation] = useState<L.LatLng | null>(null);
  const userLocationRef = useRef<L.LatLng | null>(null);
  const userMarkerRef = useRef<L.Marker | null>(null);

  const handleBaseMapLayerChange = useCallback((next: BaseMapLayer) => {
    setBaseMapLayer(next);
    try {
      localStorage.setItem('sr_map_base_layer', next);
    } catch {
      // ignore storage access errors
    }
  }, []);

  // Offline-safe domain hydration for LDAR leaks & multi-berm SPCC plans
  const [accountLeaks, setAccountLeaks] = useState<LDARLeak[]>([]);
  const [accountSpccPlans, setAccountSpccPlans] = useState<SPCCPlan[]>([]);

  useEffect(() => {
    let cancelled = false;
    if (!accountId) {
      setAccountLeaks([]);
      setAccountSpccPlans([]);
      return;
    }

    const hydrateDomainRecords = async () => {
      try {
        if (canAccessLdarMode) {
          const cachedLeaks = await getCachedAccountLdarLeaks(accountId);
          const mergedLeaks = await mergeLdarLeaksWithOfflineQueue(accountId, cachedLeaks);
          if (!cancelled) setAccountLeaks(mergedLeaks);
        } else if (!cancelled) {
          setAccountLeaks([]);
        }
      } catch {
        // ignore IndexedDB read errors
      }

      try {
        const cachedPlans = await getCachedAccountSpccPlans(accountId);
        const mergedPlans = await mergeSpccPlansWithOfflineQueue(accountId, cachedPlans);
        if (!cancelled) setAccountSpccPlans(mergedPlans);
      } catch {
        // ignore IndexedDB read errors
      }

      if (!isOnline) return;

      if (canAccessLdarMode) {
        try {
          const { data, error } = await fetchAllPages<LDARLeak>(() =>
            supabase
              .from('ldar_leaks')
              .select('*')
              .eq('account_id', accountId)
              .order('id'),
          );
          if (!error && data && !cancelled) {
            const merged = await mergeLdarLeaksWithOfflineQueue(accountId, data as LDARLeak[]);
            if (!cancelled) {
              setAccountLeaks(merged);
              void cacheAccountLdarLeaks(accountId, merged);
            }
          }
        } catch (err) {
          console.warn('[RouteMap] Failed to load account LDAR leaks:', err);
        }
      }

      try {
        const facilityIds = facilities.map(f => f.id).filter(Boolean);
        if (facilityIds.length === 0) {
          if (!cancelled) setAccountSpccPlans([]);
          return;
        }
        const allPlans: SPCCPlan[] = [];
        const chunkSize = 300;
        for (let i = 0; i < facilityIds.length; i += chunkSize) {
          const chunk = facilityIds.slice(i, i + chunkSize);
          const { data, error } = await supabase
            .from('spcc_plans')
            .select('*')
            .in('facility_id', chunk);
          if (error) throw error;
          if (data) allPlans.push(...(data as SPCCPlan[]));
        }
        if (!cancelled) {
          const merged = await mergeSpccPlansWithOfflineQueue(accountId, allPlans);
          if (!cancelled) {
            setAccountSpccPlans(merged);
            void cacheAccountSpccPlans(accountId, merged);
          }
        }
      } catch (err) {
        console.warn('[RouteMap] Failed to load account SPCC plans:', err);
      }
    };

    void hydrateDomainRecords();
    return () => {
      cancelled = true;
    };
  }, [accountId, isOnline, canAccessLdarMode, facilities.length, domainRefreshToken, localLdarRefreshSeq]);

  const leaksByFacilityId = useMemo(() => {
    const map = new Map<string, LDARLeak[]>();
    for (const leak of accountLeaks) {
      if (!leak.facility_id) continue;
      const list = map.get(leak.facility_id);
      if (list) list.push(leak);
      else map.set(leak.facility_id, [leak]);
    }
    return map;
  }, [accountLeaks]);

  const spccPlansByFacilityId = useMemo(() => {
    const map = new Map<string, SPCCPlan[]>();
    for (const plan of accountSpccPlans) {
      if (!plan.facility_id) continue;
      const list = map.get(plan.facility_id);
      if (list) list.push(plan);
      else map.set(plan.facility_id, [plan]);
    }
    map.forEach(list => {
      list.sort((a, b) => a.berm_index - b.berm_index);
    });
    return map;
  }, [accountSpccPlans]);

  const inspectionsByFacilityId = useMemo(() => {
    const map = new Map<string, Inspection[]>();
    for (const insp of inspections) {
      if (!insp.facility_id) continue;
      const list = map.get(insp.facility_id);
      if (list) list.push(insp);
      else map.set(insp.facility_id, [insp]);
    }
    return map;
  }, [inspections]);

  // Memoize completed facilities calculation to avoid recalculating on every render
  const completedFacilityIds = useMemo(() => {
    const completed = new Set<string>();
    const { hideAllCompleted, hideInternallyCompleted, hideExternallyCompleted, hideValidPlans, hideExpiringPlans } = completedVisibility;

    // Inspection-based hiding
    // hideAllCompleted or hideInternallyCompleted: also check inspections table
    // and spcc_inspection_date on the facility record (not just spcc_completion_type)
    if (hideAllCompleted || hideInternallyCompleted) {
      facilities
        .filter(f => {
          const facilityInspections = inspectionsByFacilityId.get(f.id) || [];
          return f.spcc_completion_type !== 'external' && isFacilityInspectionCurrent(f, facilityInspections);
        })
        .forEach(f => completed.add(f.id));
    }
    if (hideAllCompleted || hideExternallyCompleted) {
      facilities
        .filter(f => f.spcc_completion_type === 'external' && isFacilityInspectionCurrent(
          f, inspectionsByFacilityId.get(f.id) || [],
        ))
        .forEach(f => completed.add(f.id));
    }

    // Plan-based hiding
    if (hideValidPlans || hideExpiringPlans) {
      facilities.forEach(f => {
        const planStatus = getSPCCPlanStatus(f);
        if (hideValidPlans && (planStatus.status === 'valid' || planStatus.status === 'recertified')) {
          completed.add(f.id);
        }
        if (hideExpiringPlans && (planStatus.status === 'expiring' || planStatus.status === 'renewal_due')) {
          completed.add(f.id);
        }
      });
    }

    // LDAR-based hiding
    if (canAccessLdarMode && completedVisibility.hideCurrentLdar) {
      facilities.forEach(f => {
        if (!facilityNeedsLdarAttention(f)) {
          completed.add(f.id);
        }
      });
    }

    return completed;
  }, [facilities, inspectionsByFacilityId, completedVisibility, canAccessLdarMode]);

  // Stable lookup for current facility coordinates and status. Route rows with
  // ids never fall back to names, which prevents duplicate-name collisions.
  const facilitiesById = useMemo(() => {
    const map = new Map<string, Facility>();
    facilities.forEach(f => {
      if (f.id) map.set(f.id, f);
    });
    return map;
  }, [facilities]);

  // Helper to check if any completed facilities are hidden
  const hideCompletedFacilities = completedVisibility.hideAllCompleted || completedVisibility.hideInternallyCompleted || completedVisibility.hideExternallyCompleted || completedVisibility.hideValidPlans || completedVisibility.hideExpiringPlans || Boolean(canAccessLdarMode && completedVisibility.hideCurrentLdar);
  const markersRef = useRef<Map<string, { marker: L.Marker; day: number; wasSelectionMode: boolean; wasSelected: boolean }>>(new Map());
  const clusterMarkersRef = useRef<L.Marker[]>([]);
  const padUnitMarkersRef = useRef<L.Marker[]>([]);
  const polylinesRef = useRef<Map<number, L.Polyline>>(new Map());
  const frameFacilityPointsRef = useRef<L.LatLng[]>([]);
  const homeOverviewRef = useRef(false);
  const [frameControlContainer, setFrameControlContainer] = useState<HTMLElement | null>(null);
  const [filterControlContainer, setFilterControlContainer] = useState<HTMLElement | null>(null);
  const [frameCoverage, setFrameCoverage] = useState({ facilities: false, home: false, hasFacilities: false, hasHome: false, homeOverview: false });
  const homeMarkerRef = useRef<L.Marker | null>(null);
  const initialLoadRef = useRef(true);
  const lastFitBoundsTriggerRef = useRef(triggerFitBounds);
  const savedMapViewRef = useRef<{ center: L.LatLng; zoom: number } | null>(null);
  const mapViewRestoreTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Leaflet movestart..moveend: a fly, pan, zoom or drag owns the view, and a
  // marker rebuild must not save or restore a view in the middle of it.
  const mapMovingRef = useRef(false);
  const wasFullScreenRef = useRef(isFullScreen);
  const justNavigatedRef = useRef(false);
  const [selectionMode, setSelectionMode] = useState(false);
  // Use stable facility identity for multi-select. Route indexes are local to
  // each rebuilt day and can repeat across days, which previously caused one
  // selected marker to move a different stop carrying the same index.
  const [selectedFacilities, setSelectedFacilities] = useState<Set<string>>(new Set());
  // null = nothing picked; the selection bar falls back to the first visible day.
  const [bulkTargetDay, setBulkTargetDay] = useState<number | null>(null);
  const [isBulkApplying, setIsBulkApplying] = useState(false);
  const [showRoadRoutes, setShowRoadRoutes] = useState(false);
  const [isLoadingRoutes, setIsLoadingRoutes] = useState(false);
  // Saved Road Routes preference, per mount: load it once per account, and
  // never let a late read or a failed save overwrite what the user chose.
  const roadRoutesPrefRef = useRef<{
    accountId: string | undefined;
    loaded: boolean;
    userChose: boolean;
    pendingSave: boolean | null;
  }>({ accountId, loaded: false, userChose: false, pendingSave: null });
  const [navigationTarget, setNavigationTarget] = useState<{ latitude: number; longitude: number; name: string } | null>(null);
  const [surveyFacility, setSurveyFacility] = useState<Facility | null>(null);
  const [spccPlanDetailFacility, setSpccPlanDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailFacility, setLdarDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailInitialTab, setLdarDetailInitialTab] = useState<LdarDetailTab | undefined>(undefined);
  const [ldarSurveyFacility, setLdarSurveyFacility] = useState<Facility | null>(null);
  const [ldarSurveySubFacilityName, setLdarSurveySubFacilityName] = useState<string | null>(null);
  const [ldarLeakModalState, setLdarLeakModalState] = useState<{
    facility: Facility;
    existingLeak?: LDARLeak | null;
    initialSubFacilityName?: string | null;
    initialSection?: 'details' | 'repair' | 'confirm' | 'dor';
  } | null>(null);
  const [forcedTab, setForcedTab] = useState<'general' | 'inspections' | 'documents' | 'spcc' | 'ldar' | null>(null);
  const [inspectionsListFacility, setInspectionsListFacility] = useState<Facility | null>(null);
  const [inspectionFormState, setInspectionFormState] = useState<{
    facility: Facility;
    initialDraft?: Inspection | null;
    clonedResponses?: Inspection['responses'];
  } | null>(null);
  const [showAddFacilityModal, setShowAddFacilityModal] = useState(false);
  const [newFacilityName, setNewFacilityName] = useState('');
  const [newFacilityLat, setNewFacilityLat] = useState('');
  const [newFacilityLng, setNewFacilityLng] = useState('');
  const [addFacilityError, setAddFacilityError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; facility: Facility } | null>(null);
  const [contextMenuBusy, setContextMenuBusy] = useState(false);
  const [contextMenuPlacement, setContextMenuPlacement] = useState<{ left: number; top: number; arrowOffset: number; below: boolean } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isRouteEditingRef = useRef(isRouteEditing);
  isRouteEditingRef.current = isRouteEditing;
  const [isAddingFiltered, setIsAddingFiltered] = useState(false);
  // Phones in landscape are too short for the exit button under the top-left
  // control stack; it moves into the bottom-right button row instead.
  const [isShortLandscape, setIsShortLandscape] = useState(() =>
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(orientation: landscape) and (max-height: 500px)').matches));
  const surveyTypeKindRef = useRef(effectiveKind);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const [recentlyAssignedIds, setRecentlyAssignedIds] = useState<Set<string>>(new Set());
  const [assignSuccessMsg, setAssignSuccessMsg] = useState<string | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const fullscreenMenuRef = useRef<HTMLDivElement>(null);
  const fullscreenMenuButtonRef = useRef<HTMLButtonElement>(null);

  // Compliance filters, invalid coords banner, grouping & facility-focused mode
  const hasActiveRoute = Boolean(result && result.routes.length > 0);
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);
  const userToggledColorModeRef = useRef(false);
  const prevEffectiveKindRef = useRef<MapEffectiveSurveyKind>(effectiveKind);
  const prevHasRouteRef = useRef<boolean>(hasActiveRoute);
  const [mapFilter, setMapFilter] = useState<MapFilterState>(() => {
    const base = createDefaultMapFilterState(effectiveKind, hasActiveRoute);
    const savedDue = readSavedDueSoonDays(effectiveKind);
    return savedDue !== null ? { ...base, dueSoonDays: savedDue } : base;
  });

  const handleMapFilterChange = useCallback((next: MapFilterState) => {
    setMapFilter(prev => {
      if (next.colorMode !== prev.colorMode) {
        userToggledColorModeRef.current = true;
      }
      if (next.dueSoonDays !== prev.dueSoonDays) {
        try {
          const key = effectiveKind === 'ldar' ? 'sr_map_due_ldar' : 'sr_map_due_default';
          localStorage.setItem(key, String(next.dueSoonDays));
        } catch {
          // ignore storage errors
        }
      }
      return next;
    });
  }, [effectiveKind]);

  useEffect(() => {
    const prevKind = prevEffectiveKindRef.current;
    if (prevKind === effectiveKind) return;
    prevEffectiveKindRef.current = effectiveKind;

    setMapFilter(prev => {
      const savedDue = readSavedDueSoonDays(effectiveKind);
      const wasDefaultPrevDue = prev.dueSoonDays === (prevKind === 'ldar' ? 5 : 30);
      const nextDue =
        savedDue !== null
          ? savedDue
          : prevKind === 'ldar' || effectiveKind === 'ldar' || wasDefaultPrevDue
            ? (effectiveKind === 'ldar' ? 5 : 30)
            : prev.dueSoonDays;

      const validLenses: MapStatusLens[] =
        effectiveKind === 'ldar'
          ? ['surveys', 'leaks', 'both']
          : effectiveKind === 'spcc_inspection' || effectiveKind === 'spcc_plan'
            ? ['both']
            : canAccessLdarMode
              ? ['inspections', 'plans', 'leaks', 'both']
              : ['inspections', 'plans', 'both'];

      const nextLens: MapStatusLens = validLenses.includes(prev.statusLens)
        ? prev.statusLens
        : 'both';

      return {
        ...prev,
        dueSoonDays: nextDue,
        statusLens: nextLens,
      };
    });
  }, [effectiveKind, canAccessLdarMode]);

  useEffect(() => {
    if (prevHasRouteRef.current === hasActiveRoute) return;
    prevHasRouteRef.current = hasActiveRoute;
    setMapFilter(prev => {
      if (!hasActiveRoute) {
        userToggledColorModeRef.current = false;
        return prev.colorMode === 'status' ? prev : { ...prev, colorMode: 'status' };
      }
      if (!userToggledColorModeRef.current) {
        return prev.colorMode === 'route_day' ? prev : { ...prev, colorMode: 'route_day' };
      }
      return prev;
    });
  }, [hasActiveRoute]);

  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(null);
  const [focusedPrimaryFacilityId, setFocusedPrimaryFacilityId] = useState<string | null>(null);
  const [focusedUnitId, setFocusedUnitId] = useState<string | null>(null);
  const [focusedSeedFacilityIds, setFocusedSeedFacilityIds] = useState<string[]>([]);
  const [placingPinTarget, setPlacingPinTarget] = useState<{ parentFacility: Facility; subFacilityId: string } | null>(null);
  const preFocusViewRef = useRef<{ center: L.LatLng; zoom: number } | null>(null);

  const activeEligibleFacilities = useMemo(
    () => facilities.filter(f => f.status !== 'sold' && f.day_assignment !== -1),
    [facilities],
  );

  const invalidCoordItems = useMemo<InvalidCoordFacilityItem[]>(() => {
    const items: InvalidCoordFacilityItem[] = [];
    for (const f of activeEligibleFacilities) {
      const diagnostic = diagnoseCoordinates(f);
      if (!diagnostic.isValid || diagnostic.kind === 'likely_swapped_us') {
        items.push({ facility: f, diagnostic });
      }
    }
    return items;
  }, [activeEligibleFacilities]);

  const handleSaveFacilityCoordinates = useCallback(async (
    facilityId: string,
    lat: number,
    lng: number,
  ) => {
    const facility = facilitiesById.get(facilityId);
    const patch = { latitude: lat, longitude: lng };
    const applyLocal = () => {
      onFacilityPatch?.(facilityId, patch);
      onFacilitiesChange?.();
    };

    if (isOfflineNow()) {
      await enqueueFacilityPatch({
        accountId: accountId || '',
        facilityId,
        facilityName: facility?.name || 'Facility',
        patch,
        label: `Fix coordinates · ${facility?.name || facilityId}`,
      });
      applyLocal();
      return;
    }

    try {
      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facilityId);
      if (error) throw error;
      applyLocal();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: accountId || '',
          facilityId,
          facilityName: facility?.name || 'Facility',
          patch,
          label: `Fix coordinates · ${facility?.name || facilityId}`,
        });
        applyLocal();
        return;
      }
      throw err;
    }
  }, [accountId, facilitiesById, onFacilitiesChange, onFacilityPatch]);

  const mappedEligibleFacilities = useMemo(
    () => activeEligibleFacilities.filter(f => hasCoords(f)),
    [activeEligibleFacilities],
  );

  const evaluationsByFacilityId = useMemo(() => {
    const map = new Map<string, FacilityMapEvaluation>();
    for (const f of mappedEligibleFacilities) {
      map.set(
        f.id,
        evaluateFacilityMapStatus({
          facility: f,
          effectiveKind,
          filter: mapFilter,
          facilityInspections: inspectionsByFacilityId.get(f.id) || [],
          facilityLeaks: leaksByFacilityId.get(f.id) || [],
          facilityPlans: spccPlansByFacilityId.get(f.id) || [],
          canAccessLdar: canAccessLdarMode,
        }),
      );
    }
    return map;
  }, [
    mappedEligibleFacilities,
    effectiveKind,
    mapFilter,
    inspectionsByFacilityId,
    leaksByFacilityId,
    spccPlansByFacilityId,
    canAccessLdarMode,
  ]);

  const regionOptions = useMemo<RegionOptionCount[]>(() => {
    const counts = new Map<string, number>();
    for (const f of mappedEligibleFacilities) {
      const label =
        evaluationsByFacilityId.get(f.id)?.regionValue ??
        resolveFacilityRegionLabel(f, mapFilter.regionDimension);
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => {
        if (a.label === 'N/A' && b.label !== 'N/A') return -1;
        if (b.label === 'N/A' && a.label !== 'N/A') return 1;
        return a.label.localeCompare(b.label);
      });
  }, [mappedEligibleFacilities, evaluationsByFacilityId, mapFilter.regionDimension]);

  const bucketCounts = useMemo<Record<MapComplianceBucket, number>>(() => {
    const counts: Record<MapComplianceBucket, number> = {
      overdue: 0,
      due_soon: 0,
      upcoming: 0,
      no_deadline: 0,
    };
    for (const f of mappedEligibleFacilities) {
      const evaluation = evaluationsByFacilityId.get(f.id);
      if (!evaluation) continue;
      const regionMatches =
        mapFilter.selectedRegions === null ||
        mapFilter.selectedRegions.includes(evaluation.regionValue);
      const lensMatches =
        mapFilter.statusLens !== 'leaks' ||
        ((effectiveKind === 'ldar' || effectiveKind === 'all' || effectiveKind === 'custom') &&
          canAccessLdarMode &&
          evaluation.leakItems.length > 0);
      if (regionMatches && lensMatches) {
        counts[evaluation.bucket] += 1;
      }
    }
    return counts;
  }, [
    mappedEligibleFacilities,
    evaluationsByFacilityId,
    mapFilter.selectedRegions,
    mapFilter.statusLens,
    effectiveKind,
    canAccessLdarMode,
  ]);

  const visibleRoutes = useMemo(() => {
    if (!result) return [];
    return selectedDay !== null
      ? result.routes.filter(r => r.day === selectedDay)
      : result.routes;
  }, [result, selectedDay]);

  const { visibleRouteFacilityIds, routeDayByFacilityId } = useMemo(() => {
    const idSet = new Set<string>();
    const dayMap = new Map<string, { day: number; stopIndex: number; color: string; routeFacilityIndex?: number }>();

    visibleRoutes.forEach(route => {
      const color = getRouteDayColor(route.day);
      route.facilities.forEach((rf, idx) => {
        const resolved = findCurrentFacilityForRouteStop(rf, facilitiesById, facilities);
        const fid = resolved?.id || rf.id;
        if (fid) {
          idSet.add(fid);
          if (!dayMap.has(fid)) {
            dayMap.set(fid, {
              day: route.day,
              stopIndex: idx + 1,
              color,
              routeFacilityIndex: rf.index,
            });
          }
        }
      });
    });

    return { visibleRouteFacilityIds: idSet, routeDayByFacilityId: dayMap };
  }, [visibleRoutes, facilitiesById, facilities]);

  const availableRouteDays = useMemo(() => {
    if (!result) return [];
    return result.routes.map(r => ({
      day: r.day,
      count: r.facilities.length,
      color: getRouteDayColor(r.day),
    }));
  }, [result]);

  // Every stop on any day of the plan this map shows, resolved the same way as
  // the markers, so a selected day can't hide stops routed on another day.
  const allRouteFacilityIds = useMemo(() => {
    const ids = new Set<string>();
    result?.routes.forEach(route => route.facilities.forEach(rf => {
      const fid = findCurrentFacilityForRouteStop(rf, facilitiesById, facilities)?.id || rf.id;
      if (fid) ids.add(fid);
    }));
    return ids;
  }, [result, facilitiesById, facilities]);

  // What the route lines actually draw, as a string: one entry per visible day
  // with home base and the active stops' current coordinates. The line effect
  // keys on this, so zooming, selecting or an unrelated re-render never
  // redraws (or re-downloads) a line whose path hasn't changed.
  const routeLinesKey = useMemo(() => {
    if (!result || !homeBase) return '[]';
    const homeLat = Number(homeBase.latitude);
    const homeLng = Number(homeBase.longitude);
    if (!Number.isFinite(homeLat) || Math.abs(homeLat) > 90 ||
      !Number.isFinite(homeLng) || Math.abs(homeLng) > 180) return '[]';
    const home: RouteLinePoint = { latitude: homeLat, longitude: homeLng };
    const specs: RouteLineSpec[] = [];
    for (const route of visibleRoutes) {
      const stops: RouteLinePoint[] = [];
      for (const f of route.facilities) {
        const latestData = findCurrentFacilityForRouteStop(f, facilitiesById, facilities);
        if (latestData && completedFacilityIds.has(latestData.id)) continue;
        if (latestData && (
          latestData.day_assignment === -1 ||
          latestData.day_assignment === -2 ||
          latestData.status === 'sold'
        )) continue;
        stops.push({
          latitude: Number(latestData?.latitude ?? f.latitude),
          longitude: Number(latestData?.longitude ?? f.longitude),
        });
      }
      if (stops.length === 0) continue;
      specs.push({ day: route.day, locations: [home, ...stops, home] });
    }
    return JSON.stringify(specs);
  }, [result, homeBase, visibleRoutes, facilitiesById, facilities, completedFacilityIds]);

  const focusedSeedSet = useMemo(
    () => new Set(focusedSeedFacilityIds),
    [focusedSeedFacilityIds],
  );

  const visibleMappedFacilities = useMemo(() => {
    const hasRoutes = Boolean(result && result.routes.length > 0);
    return mappedEligibleFacilities.filter(f => {
      if (focusedGroupId && focusedSeedSet.has(f.id)) return true;
      const evaluation = evaluationsByFacilityId.get(f.id);
      if (evaluation && !evaluation.matchesFilter) return false;
      if (hideCompletedFacilities && completedFacilityIds.has(f.id) && !recentlyAssignedIds.has(f.id)) {
        return false;
      }
      if (
        showOnlyRouteFacilities &&
        hasRoutes &&
        !visibleRouteFacilityIds.has(f.id) &&
        !recentlyAssignedIds.has(f.id)
      ) {
        return false;
      }
      return true;
    });
  }, [
    mappedEligibleFacilities,
    focusedGroupId,
    focusedSeedSet,
    evaluationsByFacilityId,
    hideCompletedFacilities,
    completedFacilityIds,
    recentlyAssignedIds,
    showOnlyRouteFacilities,
    result,
    visibleRouteFacilityIds,
  ]);

  // Filtered facilities that "Add Filtered to Route" would actually add.
  const routeableFilteredIds = useMemo(
    () => visibleMappedFacilities.filter(f => !allRouteFacilityIds.has(f.id)).map(f => f.id),
    [visibleMappedFacilities, allRouteFacilityIds],
  );

  const locationGroups = useMemo(
    () =>
      buildMapLocationGroups({
        facilities: visibleMappedFacilities,
        evaluationsByFacilityId,
        effectiveKind,
        filter: mapFilter,
        leaksByFacilityId,
        spccPlansByFacilityId,
      }),
    [
      visibleMappedFacilities,
      evaluationsByFacilityId,
      effectiveKind,
      mapFilter,
      leaksByFacilityId,
      spccPlansByFacilityId,
    ],
  );

  const focusedGroup = useMemo<MapLocationGroup | null>(() => {
    if (!focusedGroupId) return null;
    const direct = locationGroups.find(g => g.id === focusedGroupId);
    if (direct) return direct;
    if (focusedPrimaryFacilityId) {
      return (
        locationGroups.find(g => g.facilities.some(f => f.id === focusedPrimaryFacilityId)) ??
        null
      );
    }
    return null;
  }, [focusedGroupId, focusedPrimaryFacilityId, locationGroups]);

  const focusLocationGroup = useCallback((
    group: MapLocationGroup,
    unitId: string | null,
    fly = true,
  ) => {
    if (!focusedGroupId && mapRef.current) {
      preFocusViewRef.current = {
        center: mapRef.current.getCenter(),
        zoom: mapRef.current.getZoom(),
      };
    }
    savedMapViewRef.current = null;
    if (mapViewRestoreTimeoutRef.current) {
      clearTimeout(mapViewRestoreTimeoutRef.current);
      mapViewRestoreTimeoutRef.current = null;
    }
    setFocusedSeedFacilityIds(group.facilities.map(f => f.id));
    setFocusedPrimaryFacilityId(group.primaryFacility.id);
    setFocusedGroupId(group.id);
    setFocusedUnitId(unitId);
    setPlacingPinTarget(null);
    if (unitId !== null) {
      setIsFilterPanelOpen(false);
    }

    if (fly && mapRef.current) {
      const targetUnit = unitId ? group.units.find(u => u.id === unitId) : null;
      const lat = targetUnit ? targetUnit.latitude : group.latitude;
      const lng = targetUnit ? targetUnit.longitude : group.longitude;
      const zoom = unitId
        ? Math.max(mapRef.current.getZoom(), 18)
        : Math.max(mapRef.current.getZoom(), 16);
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        mapRef.current.setView([lat, lng], zoom, { animate: false });
      } else {
        mapRef.current.flyTo([lat, lng], zoom, { duration: 0.6 });
      }
    }
  }, [focusedGroupId]);

  const exitFacilityFocus = useCallback(() => {
    savedMapViewRef.current = null;
    if (mapViewRestoreTimeoutRef.current) {
      clearTimeout(mapViewRestoreTimeoutRef.current);
      mapViewRestoreTimeoutRef.current = null;
    }
    setFocusedGroupId(null);
    setFocusedPrimaryFacilityId(null);
    setFocusedUnitId(null);
    setPlacingPinTarget(null);
    setFocusedSeedFacilityIds([]);
    if (mapRef.current) {
      padUnitMarkersRef.current.forEach(m => mapRef.current?.removeLayer(m));
      padUnitMarkersRef.current = [];
      if (preFocusViewRef.current) {
        const prevView = preFocusViewRef.current;
        preFocusViewRef.current = null;
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
          mapRef.current.setView(prevView.center, prevView.zoom, { animate: false });
        } else {
          mapRef.current.flyTo(prevView.center, prevView.zoom, { duration: 0.5 });
        }
      }
    }
  }, []);

  const [internalNavigationMode, setInternalNavigationMode] = useState(false);
  const navigationMode = externalNavigationMode !== undefined ? externalNavigationMode : internalNavigationMode;
  const navigationModeRef = useRef(navigationMode);
  navigationModeRef.current = navigationMode;
  const [gpsHeading, setGpsHeading] = useState<number | null>(null);
  const [gpsSpeed, setGpsSpeed] = useState<number | null>(null);
  const [estimatedSpeedLimit] = useState<number | null>(null);
  const previousPositionRef = useRef<GeolocationPosition | null>(null);
  const [autoCentering, setAutoCentering] = useState(true);
  const autoCenteringRef = useRef(true);
  const [isLocating, setIsLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const locationRequestCancelRef = useRef<(() => void) | null>(null);
  const programmaticLocationMoveRef = useRef(false);
  const headingHistoryRef = useRef<number[]>([]);
  const rotationAnimationRef = useRef<number | null>(null);
  const autoCenteringTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const userInteractedWithMapRef = useRef(false);
  const isDraggingRef = useRef(false);

  // Keep ref in sync with autoCentering state so polling closures see latest value
  useEffect(() => {
    autoCenteringRef.current = autoCentering;
  }, [autoCentering]);
  const [nextFacility, setNextFacility] = useState<{ facility: any, distance: number, routeIndex: number, facilityIndex: number } | null>(null);
  const [internalLocationTracking, setInternalLocationTracking] = useState(false);
  const locationTracking = externalLocationTracking !== undefined ? externalLocationTracking : internalLocationTracking;
  // Zoom follow-me keeps; null until a fresh follow first lands.
  const followZoomRef = useRef<number | null>(null);
  // Moving the map while following pauses it instead of switching it off.
  const [followPaused, setFollowPaused] = useState(false);
  const followPausedRef = useRef(false);
  const followResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userInteractingRef = useRef(false);
  const pauseFollowRef = useRef<() => void>(() => {});
  const locationTrackingRef = useRef(locationTracking);
  locationTrackingRef.current = locationTracking;
  const programmaticMoveCleanupRef = useRef<(() => void) | null>(null);
  // Phone-sized overflow for the embedded map toolbar. Five unlabelled icons
  // in a row read as noise on a phone, so only marker scope stays out (full
  // screen is the button in the map's corner); the rest live behind this
  // menu. Full screen has its own "Map tools" section in the navigation menu.
  const [showMapToolsMenu, setShowMapToolsMenu] = useState(false);
  const mapToolsMenuRef = useRef<HTMLDivElement>(null);
  const mapToolsButtonRef = useRef<HTMLButtonElement>(null);
  // The panel is portaled to document.body (see ModalPortal), so it is not a
  // DOM descendant of mapToolsMenuRef. Outside-click detection has to test it
  // separately or the pointerdown that opens an item would close the menu
  // before the click lands on it.
  const mapToolsPanelRef = useRef<HTMLDivElement>(null);

  // Marker-scope feedback. On a phone the toggle is icon-only, and in SPCC
  // Plan mode an all-eligible route already holds every facility that needs
  // a plan — the rest have valid plans, which Visibility hides by default —
  // so flipping to "all" often changed nothing on screen and read as broken.
  // Say what happened, and why when nothing new appeared.
  const [mapNotice, setMapNotice] = useState<{ text: string; showVisibilityLink: boolean } | null>(null);
  const mapNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousMarkerScopeRef = useRef(showOnlyRouteFacilities);
  useEffect(() => {
    // Compare with the last value rather than skipping the first run, so a
    // StrictMode double-invoke on mount can't announce a change that didn't happen.
    if (previousMarkerScopeRef.current === showOnlyRouteFacilities) return;
    previousMarkerScopeRef.current = showOnlyRouteFacilities;
    let notice: { text: string; showVisibilityLink: boolean };
    if (showOnlyRouteFacilities) {
      notice = { text: 'Showing route stops only', showVisibilityLink: false };
    } else {
      const routeIds = new Set<string>();
      const routeNames = new Set<string>();
      result?.routes.forEach(route => route.facilities.forEach(stop => {
        if (stop.id) routeIds.add(stop.id);
        else routeNames.add(stop.name);
      }));
      let revealed = 0;
      let hiddenByVisibility = 0;
      facilities.forEach(facility => {
        if (routeIds.has(facility.id) || routeNames.has(facility.name) || !getCoords(facility)) return;
        if (hideCompletedFacilities && completedFacilityIds.has(facility.id)) hiddenByVisibility++;
        else revealed++;
      });
      notice = revealed > 0
        ? { text: `Showing all facilities (+${revealed} not on this route)`, showVisibilityLink: false }
        : hiddenByVisibility > 0
          ? { text: `No new markers: the other ${hiddenByVisibility} are completed and hidden by Visibility`, showVisibilityLink: true }
          : { text: 'Every facility is already on this route', showVisibilityLink: false };
    }
    setMapNotice(notice);
    if (mapNoticeTimerRef.current) clearTimeout(mapNoticeTimerRef.current);
    mapNoticeTimerRef.current = setTimeout(() => setMapNotice(null), notice.showVisibilityLink ? 6000 : 3000);
    // Fires on the toggle only; the counts are read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showOnlyRouteFacilities]);
  useEffect(() => () => {
    if (mapNoticeTimerRef.current) clearTimeout(mapNoticeTimerRef.current);
  }, []);
  const [isTogglingNavMode, setIsTogglingNavMode] = useState(false);
  const navModeToggleTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const skipNextTrackingInitialPositionRef = useRef(false);
  const locationRequestGenerationRef = useRef(0);
  const locationRequestInFlightRef = useRef(false);

  const cancelPendingLocationRequest = useCallback(() => {
    if (mapViewRestoreTimeoutRef.current) clearTimeout(mapViewRestoreTimeoutRef.current);
    mapViewRestoreTimeoutRef.current = null;
    locationRequestCancelRef.current?.();
    locationRequestCancelRef.current = null;
    locationRequestGenerationRef.current += 1;
    locationRequestInFlightRef.current = false;
    setIsLocating(false);
  }, []);

  useEffect(() => () => {
    locationRequestCancelRef.current?.();
    if (mapViewRestoreTimeoutRef.current) clearTimeout(mapViewRestoreTimeoutRef.current);
    locationRequestGenerationRef.current += 1;
    locationRequestInFlightRef.current = false;
  }, []);

  // Leaflet popup listeners outlive individual renders, so retain the
  // normalized kind rather than the UUID-backed raw survey type value.
  useEffect(() => {
    surveyTypeKindRef.current = effectiveKind;
  }, [effectiveKind]);

  useEffect(() => {
    onInspectionFormActiveChange?.(Boolean(inspectionFormState));
  }, [inspectionFormState, onInspectionFormActiveChange]);

  const openInspectionForm = useCallback((
    facility: Facility,
    options?: { initialDraft?: Inspection | null; clonedResponses?: Inspection['responses'] },
  ) => {
    // One top-level form owns the screen. Closing every underlying facility
    // overlay first prevents the mobile form from being trapped behind the
    // history/details sheet or returning to a stale modal after Save.
    setInspectionsListFacility(null);
    setSurveyFacility(null);
    setForcedTab(null);
    setInspectionFormState({ facility, ...options });
  }, []);

  // Route facility click based on current surveyType
  const openFacilityModal = (facility: Facility) => {
    if (surveyTypeKindRef.current === 'spcc_plan') {
      setSpccPlanDetailFacility(facility);
    } else if (surveyTypeKindRef.current === 'ldar' && canAccessLdarMode) {
      setLdarDetailInitialTab(undefined);
      setLdarDetailFacility(facility);
    } else {
      setSurveyFacility(facility);
    }
  };

  useEffect(() => {
    if (!showMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      // The trigger owns its toggle. Closing on its pointerdown first would
      // rerender before click, making the same tap immediately reopen the menu.
      if (!fullscreenMenuRef.current?.contains(event.target as Node)
        && !fullscreenMenuButtonRef.current?.contains(event.target as Node)) {
        setShowMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowMenu(false);
        fullscreenMenuButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showMenu]);

  useEffect(() => {
    if (!showMapToolsMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !mapToolsMenuRef.current?.contains(target) &&
        !mapToolsPanelRef.current?.contains(target)
      ) {
        setShowMapToolsMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowMapToolsMenu(false);
        mapToolsButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showMapToolsMenu]);

  // Close universal search dropdown on outside pointerdown
  useEffect(() => {
    if (!isSearchFocused) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!searchContainerRef.current?.contains(event.target as Node)) {
        setIsSearchFocused(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isSearchFocused]);

  interface UniversalSearchHit {
    key: string;
    facility: Facility;
    subFacilityId?: string;
    title: string;
    subtitle: string;
    badge?: string;
    bucket: MapComplianceBucket;
    hasCoordinates: boolean;
  }

  const universalSearchResults = useMemo<UniversalSearchHit[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];

    const hits: UniversalSearchHit[] = [];
    const maxHits = 30;

    for (const f of activeEligibleFacilities) {
      if (hits.length >= maxHits) break;
      const facilityCoords = hasCoords(f);
      const apis = [
        f.well_api_1,
        f.well_api_2,
        f.well_api_3,
        f.well_api_4,
        f.well_api_5,
        f.well_api_6,
        f.well_api_7,
        f.well_api_8,
        f.well_api_9,
        f.well_api_10,
      ].filter(Boolean) as string[];

      const facilityFields = [
        f.name,
        f.historical_name,
        f.camino_facility_id,
        f.county,
        f.ldar_region_basin,
        ...apis,
      ]
        .filter(Boolean)
        .map(v => String(v).toLowerCase());

      const matchedFacility = facilityFields.some(field => field.includes(q));
      const matchedApi = apis.find(api => api.toLowerCase().includes(q));

      const facBucket = evaluationsByFacilityId.get(f.id)?.bucket ?? 'no_deadline';

      if (matchedFacility) {
        const metaParts = [
          resolveFacilityRegionLabel(f, 'region_basin'),
          f.county ? `${f.county} County` : null,
          matchedApi ? `API ${matchedApi}` : null,
          f.camino_facility_id ? `ID ${f.camino_facility_id}` : null,
        ].filter(v => v && v !== 'N/A');

        hits.push({
          key: `fac:${f.id}`,
          facility: f,
          title: f.name,
          subtitle: metaParts.join(' · ') || 'Facility',
          bucket: facBucket,
          hasCoordinates: facilityCoords,
        });
      }

      // Check sub-facilities
      const subs = Array.isArray(f.ldar_equipment_inventory?.sub_facilities)
        ? f.ldar_equipment_inventory.sub_facilities
        : [];
      for (const sub of subs) {
        if (hits.length >= maxHits) break;
        const subMatch =
          sub.name.toLowerCase().includes(q) ||
          (sub.sub_type && sub.sub_type.toLowerCase().includes(q));
        if (subMatch) {
          hits.push({
            key: `sub:${f.id}:${sub.id}`,
            facility: f,
            subFacilityId: sub.id,
            title: sub.name,
            subtitle: `${f.name} · ${sub.sub_type || 'Sub-Facility'}`,
            badge: 'Sub-Facility',
            bucket: facBucket,
            hasCoordinates: facilityCoords,
          });
        }
      }

      // Check open leaks
      const facLeaks = (leaksByFacilityId.get(f.id) || []).filter(l => l.status !== 'repaired');
      for (const leak of facLeaks) {
        if (hits.length >= maxHits) break;
        const leakMatch =
          leak.leak_tag_id.toLowerCase().includes(q) ||
          (leak.equipment_unit && leak.equipment_unit.toLowerCase().includes(q));
        if (leakMatch) {
          const matchingSub = leak.sub_facility_name
            ? subs.find(s => s.name.trim().toLowerCase() === leak.sub_facility_name!.trim().toLowerCase())
            : undefined;
          hits.push({
            key: `leak:${leak.id}`,
            facility: f,
            subFacilityId: matchingSub?.id,
            title: `${leak.equipment_unit || leak.component_type} #${leak.leak_tag_id}`,
            subtitle: `${f.name}${leak.sub_facility_name ? ` · ${leak.sub_facility_name}` : ''}`,
            badge: 'Open Leak',
            bucket: facBucket,
            hasCoordinates: facilityCoords,
          });
        }
      }
    }

    return hits;
  }, [searchQuery, activeEligibleFacilities, leaksByFacilityId, evaluationsByFacilityId]);

  const handleSelectUniversalSearchHit = useCallback((hit: UniversalSearchHit) => {
    const fac = hit.facility;
    setSearchQuery('');
    setIsSearchFocused(false);

    if (!hit.hasCoordinates || !hasCoords(fac)) {
      openFacilityModal(fac);
      return;
    }

    const existingGroup = locationGroups.find(g => g.facilities.some(f => f.id === fac.id));
    const targetGroup =
      existingGroup ??
      buildMapLocationGroups({
        facilities: [fac],
        evaluationsByFacilityId,
        effectiveKind,
        filter: mapFilter,
        leaksByFacilityId,
        spccPlansByFacilityId,
      })[0];

    if (!targetGroup) {
      openFacilityModal(fac);
      return;
    }

    const unitId = hit.subFacilityId
      ? `sub:${fac.id}:${hit.subFacilityId}`
      : `facility:${fac.id}`;

    focusLocationGroup(targetGroup, unitId, true);
  }, [
    locationGroups,
    evaluationsByFacilityId,
    effectiveKind,
    mapFilter,
    leaksByFacilityId,
    spccPlansByFacilityId,
    focusLocationGroup,
  ]);

  // Save the Road Routes choice. A save that fails (or is made offline) is
  // kept and retried on the next reconnect instead of being reverted by a
  // later read of the old value.
  const saveRoadRoutesPreference = async (value: boolean) => {
    const pref = roadRoutesPrefRef.current;
    const saveAccountId = pref.accountId;
    if (!saveAccountId) return;
    pref.pendingSave = value;
    if (!navigator.onLine) return;
    try {
      const { error } = await supabase
        .from('user_settings')
        .update({ show_road_routes: value })
        .eq('account_id', saveAccountId);
      if (error) throw error;
      if (roadRoutesPrefRef.current === pref && pref.pendingSave === value) pref.pendingSave = null;
    } catch (error) {
      console.error('Error saving road routes preference:', error);
    }
  };
  const saveRoadRoutesPreferenceRef = useRef(saveRoadRoutesPreference);
  saveRoadRoutesPreferenceRef.current = saveRoadRoutesPreference;

  // Load the Road Routes preference once per account. isOnline stays a
  // dependency so a map that mounted offline still loads it after reconnecting.
  useEffect(() => {
    if (roadRoutesPrefRef.current.accountId !== accountId) {
      roadRoutesPrefRef.current = { accountId, loaded: false, userChose: false, pendingSave: null };
    }
    const pref = roadRoutesPrefRef.current;
    if (!accountId || !isOnline) return;
    if (pref.pendingSave !== null) {
      void saveRoadRoutesPreferenceRef.current(pref.pendingSave);
      return;
    }
    if (pref.loaded || pref.userChose) return;

    let cancelled = false;
    const loadRoadRoutesPreference = async () => {
      try {
        const { data, error } = await supabase
          .from('user_settings')
          .select('show_road_routes')
          .eq('account_id', accountId)
          .maybeSingle();

        if (error) throw error;
        // A toggle made while this read was in flight wins.
        if (cancelled || roadRoutesPrefRef.current !== pref || pref.userChose) return;
        pref.loaded = true;

        if (data && data.show_road_routes !== undefined && data.show_road_routes !== null) {
          setShowRoadRoutes(Boolean(data.show_road_routes));
        }
      } catch (err) {
        console.error('Error loading road routes preference:', err);
      }
    };

    void loadRoadRoutesPreference();
    return () => {
      cancelled = true;
    };
  }, [accountId, isOnline]);

  // Check if coordinates were updated when component becomes visible
  useEffect(() => {
    const checkAndReload = () => {
      const lastUpdate = localStorage.getItem('facilities_coords_updated');
      if (lastUpdate && onFacilitiesChange && isOnline) {
        onFacilitiesChange();
        localStorage.removeItem('facilities_coords_updated');
      }
    };

    // Check on mount and when visibility changes
    checkAndReload();

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        checkAndReload();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [onFacilitiesChange, isOnline]);

  // Stable ref so the delegated add-to-route handler always sees fresh props.
  const onAddFacilityToRouteRef = useRef(onAddFacilityToRoute);
  useEffect(() => { onAddFacilityToRouteRef.current = onAddFacilityToRoute; }, [onAddFacilityToRoute]);

  // Global delegated click/touch listener for ".assign-day-btn" inside popups.
  // Attached once at the document level so it survives popup recreation when
  // markers re-render (e.g. on every keystroke in the search field).
  useEffect(() => {
    const handler = async (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const btn = target.closest('.assign-day-btn') as HTMLButtonElement | null;
      if (!btn) return;

      e.preventDefault();
      e.stopPropagation();

      const facilityId = btn.dataset.facilityId || '';
      const facilityName = btn.dataset.facilityName || 'facility';
      if (!facilityId) return;

      // Guard against double-fire (e.g. touchend + click).
      if (btn.dataset.assigning === '1') return;
      if (isRouteEditingRef.current) {
        setAssignSuccessMsg('Failed: your last route change is still saving');
        setTimeout(() => setAssignSuccessMsg(null), 3000);
        return;
      }
      btn.dataset.assigning = '1';

      try {
        if (!onAddFacilityToRouteRef.current) {
          throw new Error('Route updates are unavailable in this map.');
        }
        const saved = await onAddFacilityToRouteRef.current(facilityId);
        if (!saved) throw new Error('The route could not be updated.');

        // Close any open popup
        mapRef.current?.closePopup();

        // Keep facility visible after search is cleared.
        setRecentlyAssignedIds(prev => new Set(prev).add(facilityId));

        setAssignSuccessMsg(`Added ${facilityName} to the route`);
        setTimeout(() => setAssignSuccessMsg(null), 3000);
      } catch (err) {
        console.error('[RouteMap] Failed to assign facility to day:', err);
        setAssignSuccessMsg('Failed to add facility to route');
        setTimeout(() => setAssignSuccessMsg(null), 3000);
      } finally {
        // Reset guard after a moment in case the button persists.
        setTimeout(() => { if (btn) btn.dataset.assigning = '0'; }, 500);
      }
    };

    document.addEventListener('click', handler, true);
    return () => {
      document.removeEventListener('click', handler, true);
    };
  }, []);

  useEffect(() => {
    if (!mapContainerRef.current) return;
    let removeDragZoomListeners: (() => void) | null = null;

    if (!mapRef.current) {
      mapRef.current = L.map(mapContainerRef.current, {
        rotate: true,
        bearing: 0,
        touchRotate: false, // Disable by default, enable in navigation mode
        rotateControl: false, // Disable default rotate control
        scrollWheelZoom: false // Disabled by default; managed by activation logic
      } as any).setView([39.8283, -98.5795], 4);

      setMapZoom(mapRef.current.getZoom());
      setMapReady(true);

      // Add custom North reset control (only visible when map is rotated and in navigation mode)
      const northResetControl = L.Control.extend({
        options: {
          position: 'topleft'
        },
        onAdd: function () {
          const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control leaflet-control-custom-north');
          const link = L.DomUtil.create('a', 'text-white', container);
          link.href = '#';
          link.title = 'Reset to North';
          link.innerHTML = `<svg width="24" height="24" viewBox="0 0 29 29" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M10.5 14l4-8 4 8h-8z"/><path d="M10.5 16l4 8 4-8h-8z" fill="#BFDBFE"/></svg>`;
          link.style.width = '44px';
          link.style.height = '44px';
          link.style.display = 'flex';
          link.style.alignItems = 'center';
          link.style.justifyContent = 'center';
          link.style.backgroundColor = '#3b82f6'; // Blue background
          link.style.transition = 'background-color 0.2s';

          L.DomEvent
            .on(link, 'click', L.DomEvent.stopPropagation)
            .on(link, 'click', L.DomEvent.preventDefault)
            .on(link, 'click', function () {
              if (mapRef.current) {
                const map = mapRef.current as any;
                if (map.setBearing) {
                  map.setBearing(0); // Reset to North
                }
              }
            });

          container.style.display = 'none'; // Hidden by default
          return container;
        }
      });

      (mapRef.current as any).northResetControl = new northResetControl();
      (mapRef.current as any).northResetControl.addTo(mapRef.current);

      // Leaflet positions the controls below zoom/north; React supplies accessible
      // buttons and keeps their active states in sync with the actual viewport.
      const framingControl = L.Control.extend({
        options: { position: 'topleft' },
        onAdd: function () {
          const container = L.DomUtil.create('div', 'leaflet-control map-framing-controls');
          L.DomEvent.disableClickPropagation(container);
          L.DomEvent.disableScrollPropagation(container);
          setFrameControlContainer(container);
          return container;
        },
      });
      new framingControl().addTo(mapRef.current);

      // The filter toggle joins the same Leaflet stack so it always sits below
      // the framing buttons instead of guessing a fixed pixel offset.
      const filterToggleControl = L.Control.extend({
        options: { position: 'topleft' },
        onAdd: function () {
          const container = L.DomUtil.create('div', 'leaflet-control map-filter-toggle-control');
          L.DomEvent.disableClickPropagation(container);
          L.DomEvent.disableScrollPropagation(container);
          setFilterControlContainer(container);
          return container;
        },
      });
      new filterToggleControl().addTo(mapRef.current);

      // Add zoom event handler to force polyline updates during zoom and track zoom level
      // This fixes the issue where routes don't scale properly during zoom animations
      mapRef.current.on('zoomanim zoomend', () => {
        // Force all polylines to redraw by toggling their style
        polylinesRef.current.forEach((polyline) => {
          polyline.redraw();
        });
      });

      mapRef.current.on('zoomend', () => {
        if (mapRef.current) {
          setMapZoom(mapRef.current.getZoom());
        }
      });

      // A move already under way (the fly back out of facility focus, a
      // cluster fly-in, a drag) owns the view. The marker effect checks this
      // so it never snapshots a mid-flight view and snaps back to it.
      mapRef.current.on('movestart', () => { mapMovingRef.current = true; });
      mapRef.current.on('moveend', () => { mapMovingRef.current = false; });

      // Double-tap-hold-drag zoom for mobile. It engages only when a clean
      // one-finger tap is followed quickly by another one-finger touch near
      // it, so a staggered two-finger pinch or rotate, or rapid flick panning,
      // is never mistaken for it.
      const DOUBLE_TAP_MS = 300;
      const TAP_SLOP_PX = 15;
      const DOUBLE_TAP_SLOP_PX = 80;
      let isDraggingZoom = false;
      let dragStartY = 0;
      let dragStartZoom = 0;
      // The current one-finger touch, kept only while it still qualifies as a tap.
      let tapCandidate: { x: number; y: number; time: number } | null = null;
      // Where and when the last clean tap lifted.
      let lastTap: { x: number; y: number; time: number } | null = null;

      const mapElement = mapRef.current.getContainer();

      const endDragZoom = () => {
        if (!isDraggingZoom) return;
        isDraggingZoom = false;
        mapRef.current?.dragging.enable();
      };

      const handleDragZoomTouchStart = (e: TouchEvent) => {
        if (e.touches.length !== 1) {
          // A pinch or rotate: let Leaflet have it untouched.
          endDragZoom();
          tapCandidate = null;
          lastTap = null;
          return;
        }
        const touch = e.touches[0];
        const now = Date.now();
        const isSecondTap = Boolean(
          lastTap &&
          now - lastTap.time < DOUBLE_TAP_MS &&
          Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) <= DOUBLE_TAP_SLOP_PX,
        );
        lastTap = null;
        if (isSecondTap && mapRef.current) {
          e.preventDefault();
          isDraggingZoom = true;
          dragStartY = touch.clientY;
          dragStartZoom = mapRef.current.getZoom();
          // Disable map dragging temporarily
          mapRef.current.dragging.disable();
          tapCandidate = null;
          return;
        }
        tapCandidate = { x: touch.clientX, y: touch.clientY, time: now };
      };

      const handleDragZoomTouchMove = (e: TouchEvent) => {
        if (isDraggingZoom) {
          if (e.touches.length !== 1) {
            endDragZoom();
            return;
          }
          e.preventDefault();
          const currentY = e.touches[0].clientY;
          const deltaY = dragStartY - currentY;

          // Calculate zoom change: drag up (positive deltaY) = zoom out, drag down (negative deltaY) = zoom in
          const zoomChange = -deltaY / 100; // Sensitivity factor
          const newZoom = Math.max(1, Math.min(19, dragStartZoom + zoomChange));

          mapRef.current?.setZoom(newZoom, { animate: false });
          return;
        }
        if (tapCandidate) {
          const touch = e.touches[0];
          if (
            e.touches.length !== 1 ||
            !touch ||
            Math.hypot(touch.clientX - tapCandidate.x, touch.clientY - tapCandidate.y) > TAP_SLOP_PX
          ) {
            tapCandidate = null;
          }
        }
      };

      const handleDragZoomTouchEnd = (e: TouchEvent) => {
        endDragZoom();
        if (e.touches.length === 0) {
          const now = Date.now();
          lastTap = e.type === 'touchend' && tapCandidate && now - tapCandidate.time < DOUBLE_TAP_MS
            ? { x: tapCandidate.x, y: tapCandidate.y, time: now }
            : null;
          tapCandidate = null;
        }
        // Fix for map disappearing after touch: force map to recalculate size
        setTimeout(() => {
          if (mapRef.current) {
            mapRef.current.invalidateSize({ animate: false });
          }
        }, 50);
      };

      mapElement.addEventListener('touchstart', handleDragZoomTouchStart, { passive: false });
      mapElement.addEventListener('touchmove', handleDragZoomTouchMove, { passive: false });
      mapElement.addEventListener('touchend', handleDragZoomTouchEnd);
      mapElement.addEventListener('touchcancel', handleDragZoomTouchEnd);
      removeDragZoomListeners = () => {
        mapElement.removeEventListener('touchstart', handleDragZoomTouchStart);
        mapElement.removeEventListener('touchmove', handleDragZoomTouchMove);
        mapElement.removeEventListener('touchend', handleDragZoomTouchEnd);
        mapElement.removeEventListener('touchcancel', handleDragZoomTouchEnd);
      };
    }

    return () => {
      removeDragZoomListeners?.();
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        userMarkerRef.current = null;
        baseTileLayersRef.current = [];
      }
    };
  }, []);

  // Sync dynamic base tile layers (Satellite Hybrid | Street | Topo)
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    const prevLayers = baseTileLayersRef.current;
    const nextLayers: L.TileLayer[] = [];

    if (baseMapLayer === 'satellite') {
      nextLayers.push(
        L.tileLayer(
          'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          {
            attribution: 'Tiles © Esri — Maxar',
            maxNativeZoom: 19,
            maxZoom: 20,
            zIndex: 1,
            crossOrigin: 'anonymous',
          },
        ),
        L.tileLayer(
          'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
          {
            maxNativeZoom: 19,
            maxZoom: 20,
            opacity: 0.9,
            zIndex: 2,
            crossOrigin: 'anonymous',
          },
        ),
        L.tileLayer(
          'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
          {
            maxNativeZoom: 19,
            maxZoom: 20,
            opacity: 0.95,
            zIndex: 3,
            crossOrigin: 'anonymous',
          },
        ),
      );
    } else if (baseMapLayer === 'topo') {
      nextLayers.push(
        L.tileLayer(
          'https://services.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
          {
            attribution: 'Tiles © Esri — USGS, NOAA',
            maxNativeZoom: 19,
            maxZoom: 20,
            zIndex: 1,
            crossOrigin: 'anonymous',
          },
        ),
      );
    } else {
      const streetLayer = L.tileLayer(
        'https://services.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
        {
          attribution: 'Tiles © Esri, OpenStreetMap contributors',
          maxNativeZoom: 19,
          maxZoom: 20,
          zIndex: 1,
          crossOrigin: 'anonymous',
          className: 'sr-street-tiles',
        },
      );
      streetLayer.on('tileerror', (event: L.TileErrorEvent) => {
        const tile = event?.tile as HTMLImageElement | undefined;
        const coords = event?.coords as { x: number; y: number; z: number } | undefined;
        if (!tile || !coords || tile.dataset.fallbackTried === '1') return;
        tile.dataset.fallbackTried = '1';
        const sub = ['a', 'b', 'c', 'd'][Math.abs(coords.x + coords.y) % 4];
        tile.src = `https://${sub}.basemaps.cartocdn.com/rastertiles/voyager/${coords.z}/${coords.x}/${coords.y}.png`;
      });
      nextLayers.push(streetLayer);
    }

    // Mount incoming base layers first so Leaflet's zoom-bound layer set is never empty
    nextLayers.forEach(layer => {
      layer.addTo(map);
    });

    // Abort any in-flight tile fetches and remove outgoing base layers cleanly
    prevLayers.forEach(layer => {
      try {
        (layer as L.Layer & { _abortLoading?: () => void })._abortLoading?.();
        map.removeLayer(layer);
      } catch {
        // ignore if already removed
      }
    });

    baseTileLayersRef.current = nextLayers;
    map.invalidateSize({ pan: false, animate: false });
  }, [mapReady, baseMapLayer]);

  // 1-Click Sub-Facility Pad Pin Placement on Map Click
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    const container = map.getContainer();
    if (!placingPinTarget) {
      container.style.cursor = '';
      return;
    }

    container.style.cursor = 'crosshair';

    const handlePlacePinClick = async (e: L.LeafletMouseEvent) => {
      const lat = Number(e.latlng.lat.toFixed(6));
      const lng = Number(e.latlng.lng.toFixed(6));
      const latestParent =
        facilitiesById.get(placingPinTarget.parentFacility.id) || placingPinTarget.parentFacility;

      const existingInv = latestParent.ldar_equipment_inventory;
      const existingSubs = Array.isArray(existingInv?.sub_facilities)
        ? existingInv.sub_facilities
        : [];

      const updatedInv: LDARFacilityInventory = {
        ...(existingInv || {}),
        sub_facilities: existingSubs.map(sub =>
          sub.id === placingPinTarget.subFacilityId
            ? { ...sub, latitude: lat, longitude: lng }
            : sub,
        ),
      };

      const patch = { ldar_equipment_inventory: updatedInv };

      const applyPinLocal = () => {
        onFacilityPatch?.(latestParent.id, patch);
        onFacilitiesChange?.();
        setPlacingPinTarget(null);
        setAssignSuccessMsg('Saved sub-facility pad pin');
        setTimeout(() => setAssignSuccessMsg(null), 2500);
      };

      try {
        if (isOfflineNow()) {
          await enqueueFacilityPatch({
            accountId: accountId || '',
            facilityId: latestParent.id,
            facilityName: latestParent.name,
            patch,
            label: `Place sub-facility pad pin · ${latestParent.name}`,
          });
          applyPinLocal();
          return;
        }

        const { error } = await supabase
          .from('facilities')
          .update(patch)
          .eq('id', latestParent.id);
        if (error) throw error;
        applyPinLocal();
      } catch (err) {
        if (isOfflineOrNetworkError(err)) {
          await enqueueFacilityPatch({
            accountId: accountId || '',
            facilityId: latestParent.id,
            facilityName: latestParent.name,
            patch,
            label: `Place sub-facility pad pin · ${latestParent.name}`,
          });
          applyPinLocal();
          return;
        }
        console.error('[RouteMap] Failed to save sub-facility pad pin:', err);
        setAssignSuccessMsg('Failed to save sub-facility pad pin');
        setTimeout(() => setAssignSuccessMsg(null), 3000);
      }
    };

    map.on('click', handlePlacePinClick);
    return () => {
      container.style.cursor = '';
      map.off('click', handlePlacePinClick);
    };
  }, [mapReady, placingPinTarget, facilitiesById, accountId, onFacilityPatch, onFacilitiesChange]);

  // Map scroll-zoom activation: block wheel events at the DOM level until user clicks the map.
  // Previous attempts using Leaflet's scrollWheelZoom.disable() were unreliable, so we
  // intercept the wheel event in the capture phase and stop it before Leaflet ever sees it.
  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current;
    if (!map) return;
    const container = map.getContainer();

    // Fullscreen: always allow scroll zoom, no interception needed
    if (isFullScreen) {
      setIsMapActive(true);
      return;
    }

    // Non-fullscreen: start inactive
    let active = false;
    setIsMapActive(false);

    // Block wheel events from reaching Leaflet when inactive
    const blockWheel = (e: WheelEvent) => {
      if (!active) {
        e.stopPropagation();
        // Don't preventDefault — let the page scroll naturally
      }
    };

    const activateMap = () => {
      if (!active) {
        active = true;
        setIsMapActive(true);
      }
    };

    const deactivateOnClickOutside = (e: MouseEvent) => {
      if (!active) return;
      const wrapper = mapWrapperRef.current;
      if (wrapper && !wrapper.contains(e.target as Node)) {
        active = false;
        setIsMapActive(false);
      }
    };

    // Capture phase: intercept wheel before Leaflet's handler
    container.addEventListener('wheel', blockWheel, { capture: true, passive: true });
    container.addEventListener('mousedown', activateMap, true);
    document.addEventListener('mousedown', deactivateOnClickOutside);

    return () => {
      container.removeEventListener('wheel', blockWheel, true);
      container.removeEventListener('mousedown', activateMap, true);
      document.removeEventListener('mousedown', deactivateOnClickOutside);
    };
  }, [isFullScreen, mapReady]);

  const getFrameHomePoint = useCallback(() => {
    const home = homeBaseRef.current;
    if (!home) return null;
    const latitude = Number(home.latitude);
    const longitude = Number(home.longitude);
    return Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
      Number.isFinite(longitude) && Math.abs(longitude) <= 180
      ? L.latLng(latitude, longitude) : null;
  }, []);

  const syncFrameCoverage = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const viewport = map.getBounds();
    const points = frameFacilityPointsRef.current;
    const home = getFrameHomePoint();
    const facilitiesInView = points.length > 0 && points.every(point => viewport.contains(point));
    const homeInView = !!home && viewport.contains(home);
    if (!facilitiesInView || !homeInView) homeOverviewRef.current = false;
    const next = {
      facilities: facilitiesInView, home: homeInView,
      hasFacilities: points.length > 0, hasHome: !!home,
      homeOverview: homeOverviewRef.current,
    };
    setFrameCoverage(previous => Object.keys(next).every(key =>
      previous[key as keyof typeof previous] === next[key as keyof typeof next]) ? previous : next);
  }, [getFrameHomePoint]);

  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    map.on('moveend zoomend resize', syncFrameCoverage);
    syncFrameCoverage();
    return () => { map.off('moveend zoomend resize', syncFrameCoverage); };
  }, [mapReady, homeBase, syncFrameCoverage]);

  // Apply a facility request after the map is mounted and laid out. Cancel an
  // obsolete frame on rapid selection, fullscreen remount, or unmount.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    if (!targetCoords) {
      justNavigatedRef.current = false;
      return;
    }
    cancelPendingLocationRequest();
    setLocationError(null);
    autoCenteringRef.current = false;
    setAutoCentering(false);
    if (autoCenteringTimeoutRef.current) clearTimeout(autoCenteringTimeoutRef.current);
    if (locationTracking && !navigationMode) {
      if (onLocationTrackingChange) onLocationTrackingChange(false);
      else setInternalLocationTracking(false);
    }
    justNavigatedRef.current = true;
    initialLoadRef.current = false;
    savedMapViewRef.current = null;
    // Keep the chosen destination visible even if ordinary markers are filtered
    // out or no route/home base exists. This overlay never changes those filters.
    const targetMarker = L.marker([targetCoords.latitude, targetCoords.longitude], {
      title: 'Selected facility location',
      alt: 'Selected facility location',
      zIndexOffset: 2000,
      icon: L.divIcon({
        className: 'facility-focus-marker',
        html: '<div style="width:24px;height:24px;border:4px solid #16a34a;background:rgba(255,255,255,0.8);border-radius:50%;box-shadow:0 0 0 4px rgba(22,163,74,0.25)"></div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      }),
    }).addTo(map).bindPopup('Selected facility location');
    const frame = requestAnimationFrame(() => {
      if (mapRef.current !== map) return;
      map.stop();
      map.invalidateSize({ pan: false, animate: false });
      const point: L.LatLngExpression = [targetCoords.latitude, targetCoords.longitude];
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        map.setView(point, 18, { animate: false });
      } else {
        map.flyTo(point, 18, { animate: true, duration: 0.8 });
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (mapRef.current === map) map.removeLayer(targetMarker);
    };
    // Tracking changes are consequences, not new facility requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetCoords, mapReady, cancelPendingLocationRequest]);

  // Primitive copies, so a fresh-but-equal object from the parent on every
  // render doesn't rebuild every marker.
  const inspectionRunInitialized = routeStatusRunInitialized?.spcc_inspection ?? false;
  const planRunInitialized = routeStatusRunInitialized?.spcc_plan ?? Boolean(planRouteStopsByFacilityId);
  const ldarRunInitialized = routeStatusRunInitialized?.ldar ?? false;
  // Clustering is per pixel distance, so every zoom up to CLUSTER_MAX_ZOOM
  // regroups; above it a zoom step changes nothing the markers show.
  const clusterZoom = mapZoom <= CLUSTER_MAX_ZOOM ? mapZoom : CLUSTER_MAX_ZOOM + 1;

  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    // A move already under way owns the view: saving it mid-flight and
    // re-setting it 50ms later would cancel that move.
    const viewInMotion = mapMovingRef.current;

    // Save current map view before updating markers (skip on initial load or when focused/navigating)
    if (!initialLoadRef.current && !targetCoords && !focusedGroup && !viewInMotion) {
      savedMapViewRef.current = {
        center: map.getCenter(),
        zoom: map.getZoom(),
      };
    }

    // Update, create, or remove home marker depending on homeBase availability
    const homePoint = getFrameHomePoint();
    if (homePoint && homeBase) {
      if (!homeMarkerRef.current) {
        const homeIcon = L.divIcon({
          html: '<div style="background-color: #DC2626; width: 24px; height: 24px; border-radius: 50%; border: 3px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.3);"></div>',
          className: '',
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        });

        homeMarkerRef.current = L.marker(homePoint, {
          icon: homeIcon,
        })
          .addTo(map)
          .bindPopup(`<b>Home Base</b><br>${escapeHtml(homeBase.address || '')}`);
      } else {
        homeMarkerRef.current.setLatLng(homePoint);
        homeMarkerRef.current.setPopupContent(`<b>Home Base</b><br>${escapeHtml(homeBase.address || '')}`);
      }
    } else if (homeMarkerRef.current) {
      map.removeLayer(homeMarkerRef.current);
      homeMarkerRef.current = null;
    }

    // Clear previous markers before re-rendering
    padUnitMarkersRef.current.forEach(m => map.removeLayer(m));
    padUnitMarkersRef.current = [];
    clusterMarkersRef.current.forEach(m => map.removeLayer(m));
    clusterMarkersRef.current = [];
    markersRef.current.forEach(markerData => {
      map.removeLayer(markerData.marker);
    });
    markersRef.current.clear();

    const facilityPoints: L.LatLng[] = locationGroups.map(g => L.latLng(g.latitude, g.longitude));
    frameFacilityPointsRef.current = facilityPoints;
    syncFrameCoverage();

    const includeLdarInRouteStatus = effectiveKind === 'ldar' || canAccessLdarMode;
    const isPadFocusMode = Boolean(focusedGroup && focusedUnitId !== null);
    const shouldClusterZoomedOut =
      !isPadFocusMode &&
      !focusedGroup &&
      !selectionMode &&
      !navigationMode &&
      clusterZoom <= CLUSTER_MAX_ZOOM &&
      locationGroups.length > 1;

    const renderGroupMarker = (group: MapLocationGroup, dimmed: boolean) => {
      const primary = group.primaryFacility;
      // The routed stop this pad stands for: the primary if it is routed,
      // otherwise the first routed member. The context menu acts on it.
      const routeFacilityMatch =
        routeDayByFacilityId.has(primary.id)
          ? primary
          : group.facilities.find(f => routeDayByFacilityId.has(f.id)) ?? primary;
      // Every routed member of the pad, for the label, colour and check mark.
      const routeSummary = summarizeGroupRouteStops(group, routeDayByFacilityId);
      const routeInfo = routeSummary.primaryInfo ?? undefined;

      let showRouteCheck = false;
      let isExternalCompletion = false;
      if (routeInfo) {
        // A pad with several stops is only "done" when every one of them is.
        showRouteCheck = true;
        let allExternal = true;
        for (const { facility: stopFacility } of routeSummary.stops) {
          const facInspections = inspectionsByFacilityId.get(stopFacility.id) || [];
          const hasCompletedInspection = isFacilityInspectionCurrent(stopFacility, facInspections);
          const planResult = getSPCCPlanStatus(stopFacility);
          const hasValidSPCCPlan = planResult.status === 'valid' || planResult.status === 'recertified';
          const hasCurrentLdarCompliance = Boolean(
            includeLdarInRouteStatus && !facilityNeedsLdarAttention(stopFacility),
          );
          const routeStatusModel = getRouteStatusRenderModel({
            surveyTypeKind: effectiveKind,
            isCurrentRouteStop: true,
            inspectionRunInitialized,
            planRunInitialized,
            ldarRunInitialized: includeLdarInRouteStatus ? ldarRunInitialized : false,
            inspectionStop: routeStatusStopsByScope?.spcc_inspection.get(stopFacility.id),
            planStop:
              routeStatusStopsByScope?.spcc_plan.get(stopFacility.id) ??
              planRouteStopsByFacilityId?.get(stopFacility.id),
            ldarStop: includeLdarInRouteStatus ? routeStatusStopsByScope?.ldar?.get(stopFacility.id) : undefined,
            inspectionComplianceCurrent: hasCompletedInspection,
            planComplianceCurrent: hasValidSPCCPlan,
            ldarComplianceCurrent: hasCurrentLdarCompliance,
          });
          if (!routeStatusModel.showRouteCheck) showRouteCheck = false;
          if (!(stopFacility.spcc_completion_type === 'external' && hasCompletedInspection)) allExternal = false;
        }
        isExternalCompletion = showRouteCheck && allExternal;
      }

      const isManuallyRemoved = primary.day_assignment === -2 && !routeInfo;
      const isSelected =
        selectionMode &&
        group.facilities.some(f => selectedFacilities.has(`id:${f.id}`));

      const markerBgColor = isManuallyRemoved
        ? '#9CA3AF'
        : mapFilter.colorMode === 'route_day' && routeInfo
          ? routeInfo.color
          : MAP_BUCKET_META[group.worstBucket].fillColor;

      const wellDropletSvg =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="white" stroke="none"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';

      const markerContent = isManuallyRemoved
        ? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#DC2626" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>'
        : showRouteCheck && routeInfo
          ? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>'
          : mapFilter.colorMode === 'route_day' && routeInfo && routeSummary.label
            ? routeSummary.label.length > 5
              ? `<span style="font-size:9px;letter-spacing:-0.2px;">${routeSummary.label}</span>`
              : routeSummary.label
            : wellDropletSvg;

      const completionBorderColor = isExternalCompletion ? '#EAB308' : '#3B82F6';
      const borderColor = isSelected
        ? '#000000'
        : showRouteCheck && routeInfo
          ? completionBorderColor
          : '#ffffff';
      const borderWidth = isSelected ? '4px' : showRouteCheck && routeInfo ? '4px' : '3px';
      const boxShadow = isSelected
        ? '0 0 0 3px white, 0 0 0 6px #000000, 0 4px 6px rgba(0,0,0,0.4)'
        : showRouteCheck && routeInfo
          ? `0 0 0 3px white, 0 0 0 6px ${completionBorderColor}, 0 4px 6px rgba(0,0,0,0.3)`
          : '0 2px 6px rgba(0,0,0,0.35)';

      const markerSize = showRouteCheck && routeInfo ? 30 : 34;
      const markerAnchor = markerSize / 2;
      const opacity = dimmed ? 0.25 : isManuallyRemoved ? 0.65 : 1;

      const subCountBadgeHtml =
        group.subUnitCount > 0
          ? `<div style="position:absolute;top:-6px;right:-8px;min-width:18px;height:18px;padding:0 4px;border-radius:9999px;background:#0F172A;color:#FFFFFF;border:2px solid #FFFFFF;font-size:10px;font-weight:800;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 4px rgba(0,0,0,0.35);">+${group.subUnitCount}</div>`
          : '';

      const showUrgencyPip =
        mapFilter.colorMode === 'route_day' &&
        Boolean(routeInfo) &&
        !showRouteCheck &&
        !isManuallyRemoved &&
        (group.worstBucket === 'overdue' || group.worstBucket === 'due_soon');

      const urgencyPipHtml = showUrgencyPip
        ? `<div style="position:absolute;bottom:-3px;right:-3px;width:12px;height:12px;border-radius:50%;background:${MAP_BUCKET_META[group.worstBucket].fillColor};border:2px solid white;box-shadow:0 1px 2px rgba(0,0,0,0.3);"></div>`
        : '';

      const showPhotoBadge =
        effectiveKind === 'spcc_plan' &&
        group.subUnitCount === 0 &&
        planRouteStopsByFacilityId?.get(routeFacilityMatch.id)?.status === 'completed';

      const photoBadgeHtml = showPhotoBadge
        ? '<div style="position:absolute;top:-4px;right:-4px;width:16px;height:16px;border-radius:50%;background:#059669;border:2px solid white;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 3px rgba(0,0,0,0.3);"><svg width="9" height="9" viewBox="0 0 24 24" fill="white" stroke="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg></div>'
        : '';

      const markerIcon = L.divIcon({
        html: `<div style="position:relative;background-color:${markerBgColor};color:white;width:${markerSize}px;height:${markerSize}px;border-radius:50%;border:${borderWidth} solid ${borderColor};box-shadow:${boxShadow};display:flex;align-items:center;justify-content:center;font-weight:700;font-size:10px;opacity:${opacity};transition:opacity 0.2s ease;">${markerContent}${subCountBadgeHtml}${urgencyPipHtml}${photoBadgeHtml}</div>`,
        className: '',
        iconSize: [markerSize, markerSize],
        iconAnchor: [markerAnchor, markerAnchor],
      });

      const marker = L.marker([group.latitude, group.longitude], {
        icon: markerIcon,
        opacity,
      }).addTo(map);

      if (!dimmed) {
        marker.bindTooltip(
          `${escapeHtml(primary.name)}${group.subUnitCount > 0 ? ` (+${group.subUnitCount})` : ''}${routeSummary.stops.length > 1 ? `<br>${escapeHtml(routeSummary.tooltipStops)}` : ''}`,
          { direction: 'top', offset: [0, -14] },
        );
      }

      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e as any);
        if (selectionMode) {
          setSelectedFacilities(prev => {
            const next = new Set(prev);
            const allSelected = group.facilities.every(f => next.has(`id:${f.id}`));
            group.facilities.forEach(f => {
              const key = `id:${f.id}`;
              if (allSelected) next.delete(key);
              else next.add(key);
            });
            return next;
          });
          return;
        }
        focusLocationGroup(
          group,
          group.subUnitCount > 0 ? null : group.units[0]?.id ?? null,
          true,
        );
      });

      // Preserve desktop right-click and mobile long-press for Remove/Restore
      // from Route. The menu acts on the routed stop, not the pad's primary,
      // so it never marks an unrouted sibling as removed.
      marker.on('contextmenu', (e) => {
        L.DomEvent.stopPropagation(e as any);
        L.DomEvent.preventDefault(e as any);
        setContextMenu({
          x: (e.originalEvent as MouseEvent).clientX,
          y: (e.originalEvent as MouseEvent).clientY,
          facility: routeFacilityMatch,
        });
      });

      const markerElement = marker.getElement();
      if (markerElement) {
        // Long-press: a still finger for 600ms. Small jitter (under 10px) is
        // allowed, since iOS WKWebView has no native contextmenu fallback.
        let pressStart: { x: number; y: number } | null = null;
        let longPressFired = false;
        const clearLongPress = () => {
          if (longPressTimerRef.current) {
            clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = null;
          }
        };
        markerElement.addEventListener('touchstart', (e) => {
          clearLongPress();
          longPressFired = false;
          pressStart = null;
          const touches = (e as TouchEvent).touches;
          if (touches.length !== 1) return;
          const start = { x: touches[0].clientX, y: touches[0].clientY };
          pressStart = start;
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = null;
            longPressFired = true;
            setContextMenu({ x: start.x, y: start.y, facility: routeFacilityMatch });
          }, 600);
        });
        markerElement.addEventListener('touchmove', (e) => {
          const touches = (e as TouchEvent).touches;
          if (
            !pressStart ||
            touches.length !== 1 ||
            Math.hypot(touches[0].clientX - pressStart.x, touches[0].clientY - pressStart.y) > 10
          ) {
            clearLongPress();
          }
        });
        markerElement.addEventListener('touchend', (e) => {
          clearLongPress();
          // The menu just opened under this finger: keep the synthetic click
          // from closing it or also running the marker's tap action.
          if (longPressFired) {
            e.preventDefault();
            longPressFired = false;
          }
        });
        markerElement.addEventListener('touchcancel', () => {
          clearLongPress();
          longPressFired = false;
        });
      }

      markersRef.current.set(group.id, {
        marker,
        day: routeInfo?.day ?? 0,
        wasSelectionMode: selectionMode,
        wasSelected: isSelected,
      });
    };

    const groupsToRenderIndividually: MapLocationGroup[] = [];

    if (shouldClusterZoomedOut) {
      interface PixelCluster {
        seedPoint: L.Point;
        members: MapLocationGroup[];
      }
      const clusters: PixelCluster[] = [];
      const radiusPx = 58;
      // In route-day colours a stop keeps its own day colour and stop number:
      // only facilities that aren't on the route merge into clusters.
      const keepRouteStopsSeparate = mapFilter.colorMode === 'route_day' && routeDayByFacilityId.size > 0;

      for (const group of locationGroups) {
        if (keepRouteStopsSeparate && group.facilities.some(f => routeDayByFacilityId.has(f.id))) {
          groupsToRenderIndividually.push(group);
          continue;
        }
        const pt = map.latLngToContainerPoint([group.latitude, group.longitude]);
        let matched: PixelCluster | null = null;
        for (const c of clusters) {
          const dx = pt.x - c.seedPoint.x;
          const dy = pt.y - c.seedPoint.y;
          if (Math.hypot(dx, dy) <= radiusPx) {
            matched = c;
            break;
          }
        }
        if (matched) {
          matched.members.push(group);
        } else {
          clusters.push({ seedPoint: pt, members: [group] });
        }
      }

      for (const cluster of clusters) {
        if (cluster.members.length < 2) {
          groupsToRenderIndividually.push(cluster.members[0]);
          continue;
        }

        const totalCount = cluster.members.reduce((sum, m) => sum + m.facilities.length, 0);
        const worstBucket = pickWorstBucket(cluster.members.map(m => m.worstBucket));
        const breakdown: Record<MapComplianceBucket, number> = {
          overdue: 0,
          due_soon: 0,
          upcoming: 0,
          no_deadline: 0,
        };
        for (const m of cluster.members) {
          for (const f of m.facilities) {
            const b = evaluationsByFacilityId.get(f.id)?.bucket ?? m.worstBucket;
            breakdown[b] += 1;
          }
        }
        const breakdownParts: string[] = [];
        if (breakdown.overdue > 0) breakdownParts.push(`${breakdown.overdue} Overdue`);
        if (breakdown.due_soon > 0) breakdownParts.push(`${breakdown.due_soon} Due Soon`);
        if (breakdown.upcoming > 0) breakdownParts.push(`${breakdown.upcoming} Upcoming`);
        if (breakdown.no_deadline > 0) breakdownParts.push(`${breakdown.no_deadline} No Deadline`);
        const breakdownText = breakdownParts.join(', ');

        const avgLat =
          cluster.members.reduce((sum, m) => sum + m.latitude, 0) / cluster.members.length;
        const avgLng =
          cluster.members.reduce((sum, m) => sum + m.longitude, 0) / cluster.members.length;
        const px = Math.min(60, Math.max(36, Math.round(32 + Math.log2(totalCount) * 8)));
        const fill = MAP_BUCKET_META[worstBucket].fillColor;

        const clusterIcon = L.divIcon({
          html: `<div style="width:${px}px;height:${px}px;border-radius:50%;background:${fill};border:3px solid white;box-shadow:0 3px 10px rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;color:white;font-weight:800;font-size:${px >= 46 ? 13 : 12}px;">${totalCount}</div>`,
          className: '',
          iconSize: [px, px],
          iconAnchor: [px / 2, px / 2],
        });

        const clusterMarker = L.marker([avgLat, avgLng], {
          icon: clusterIcon,
          zIndexOffset: 200,
        }).addTo(map);

        clusterMarker.bindTooltip(`${totalCount} facilities — ${breakdownText}`, {
          direction: 'top',
          offset: [0, -(px / 2)],
        });

        clusterMarker.on('click', (e) => {
          L.DomEvent.stopPropagation(e as any);
          const bounds = L.latLngBounds(cluster.members.map(m => [m.latitude, m.longitude]));
          map.flyToBounds(bounds, { padding: [55, 55], maxZoom: 14, duration: 0.6 });
        });

        clusterMarkersRef.current.push(clusterMarker);
      }
    } else {
      for (const group of locationGroups) {
        if (isPadFocusMode && focusedGroup && group.id === focusedGroup.id) {
          continue;
        }
        groupsToRenderIndividually.push(group);
      }
    }

    groupsToRenderIndividually.forEach(group => {
      renderGroupMarker(group, isPadFocusMode);
    });

    // Case A — Facility-Focused Pad Mode: render crisp Pad Unit Markers for every unit in focusedGroup
    if (isPadFocusMode && focusedGroup) {
      for (const unit of focusedGroup.units) {
        const meta = MAP_BUCKET_META[unit.bucket];
        const isSelectedUnit = unit.id === focusedUnitId;

        let iconHtml: string;
        let iconSize: number;

        if (unit.isPrimaryParent) {
          iconSize = 24;
          const badgeHtml =
            focusedGroup.subUnitCount > 0
              ? `<div style="position:absolute;top:-7px;right:-9px;min-width:18px;height:18px;padding:0 4px;border-radius:9999px;background:#0F172A;color:#FFFFFF;border:2px solid #FFFFFF;font-size:10px;font-weight:800;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 4px rgba(0,0,0,0.35);">+${focusedGroup.subUnitCount}</div>`
              : '';
          iconHtml = `<div style="position:relative;width:24px;height:24px;border-radius:50%;background:${meta.fillColor};border:3px solid #ffffff;box-shadow:0 0 0 3px #111827, 0 4px 10px rgba(0,0,0,0.45);">${badgeHtml}</div>`;
        } else {
          iconSize = isSelectedUnit ? 22 : 18;
          const shadow = isSelectedUnit
            ? '0 0 0 3px #111827, 0 3px 8px rgba(0,0,0,0.45)'
            : '0 0 0 2px rgba(17,24,39,0.55), 0 2px 6px rgba(0,0,0,0.35)';
          iconHtml = `<div style="width:${iconSize}px;height:${iconSize}px;border-radius:50%;background:#ffffff;border:4.5px solid ${meta.ringColor};box-shadow:${shadow};"></div>`;
        }

        const unitIcon = L.divIcon({
          html: iconHtml,
          className: '',
          iconSize: [iconSize, iconSize],
          iconAnchor: [iconSize / 2, iconSize / 2],
        });

        const unitMarker = L.marker([unit.latitude, unit.longitude], {
          icon: unitIcon,
          zIndexOffset: isSelectedUnit ? 1200 : unit.isPrimaryParent ? 1050 : 1000,
        }).addTo(map);

        unitMarker.bindTooltip(`${escapeHtml(unit.name)} · ${escapeHtml(unit.unitType)}`, {
          direction: 'top',
          offset: [0, -(iconSize / 2) - 2],
        });

        unitMarker.on('click', (e) => {
          L.DomEvent.stopPropagation(e as any);
          setFocusedUnitId(unit.id);
        });

        padUnitMarkersRef.current.push(unitMarker);
      }
    }

    // Default framing & view preservation
    const fitBoundsRequested =
      triggerFitBounds !== lastFitBoundsTriggerRef.current &&
      Boolean(triggerFitBounds && triggerFitBounds > 0 && isFullScreen);
    lastFitBoundsTriggerRef.current = triggerFitBounds;
    const shouldFitBounds =
      !targetCoords &&
      !justNavigatedRef.current &&
      !locationTracking &&
      !navigationMode &&
      !focusedGroup &&
      (initialLoadRef.current || fitBoundsRequested);

    if (shouldFitBounds && facilityPoints.length > 0) {
      homeOverviewRef.current = false;
      map.fitBounds(L.latLngBounds(facilityPoints), { padding: [40, 40], maxZoom: 16, animate: false });
      initialLoadRef.current = false;
      savedMapViewRef.current = null;
    } else if (
      savedMapViewRef.current &&
      !viewInMotion &&
      !targetCoords &&
      !justNavigatedRef.current &&
      !locationTracking &&
      !navigationMode &&
      !focusedGroup
    ) {
      const savedView = savedMapViewRef.current;
      const viewGeneration = locationRequestGenerationRef.current;
      if (mapViewRestoreTimeoutRef.current) clearTimeout(mapViewRestoreTimeoutRef.current);
      mapViewRestoreTimeoutRef.current = setTimeout(() => {
        mapViewRestoreTimeoutRef.current = null;
        if (
          mapRef.current === map &&
          viewGeneration === locationRequestGenerationRef.current &&
          savedView &&
          !mapMovingRef.current
        ) {
          mapRef.current.setView(savedView.center, savedView.zoom, { animate: false });
        }
      }, 50);
    }
  }, [
    mapReady,
    clusterZoom,
    homeBase,
    locationGroups,
    focusedGroup,
    focusedUnitId,
    focusLocationGroup,
    mapFilter.colorMode,
    effectiveKind,
    canAccessLdarMode,
    evaluationsByFacilityId,
    routeDayByFacilityId,
    inspectionsByFacilityId,
    selectionMode,
    selectedFacilities,
    triggerFitBounds,
    isFullScreen,
    locationTracking,
    navigationMode,
    targetCoords,
    planRouteStopsByFacilityId,
    routeStatusStopsByScope,
    inspectionRunInitialized,
    planRunInitialized,
    ldarRunInitialized,
    getFrameHomePoint,
    syncFrameCoverage,
  ]);

  // Route lines, in their own layer. Keyed on the drawn path (routeLinesKey),
  // not on zoom, selection or parent re-renders. Each day is drawn straight
  // at once (or from cached road geometry), then swapped for the road shape
  // as it arrives, one request at a time.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;

    let specs: RouteLineSpec[] = [];
    try {
      specs = JSON.parse(routeLinesKey) as RouteLineSpec[];
    } catch {
      specs = [];
    }

    const controller = new AbortController();
    let stopped = false;
    const lines: L.Polyline[] = [];
    const linesByDay = new Map<number, L.Polyline>();
    const misses: Array<{ key: string; locations: RouteLinePoint[]; line: L.Polyline }> = [];

    for (const spec of specs) {
      const key = roadGeometryKey(spec.locations);
      const cached = showRoadRoutes ? readRoadGeometry(key) : undefined;
      const coords: L.LatLngExpression[] = cached ??
        spec.locations.map(point => [point.latitude, point.longitude] as L.LatLngExpression);
      const line = L.polyline(coords, {
        color: getRouteDayColor(spec.day),
        weight: 6,
        opacity: 0.8,
      }).addTo(map);
      lines.push(line);
      linesByDay.set(spec.day, line);
      if (showRoadRoutes && !cached) misses.push({ key, locations: spec.locations, line });
    }
    // The zoomanim/zoomend handler redraws these through polylinesRef.
    polylinesRef.current = linesByDay;

    const shouldFetch = misses.length > 0 && isOnline;
    setIsLoadingRoutes(shouldFetch);
    if (shouldFetch) {
      void (async () => {
        try {
          for (const miss of misses) {
            await waitForRoadGeometrySlot(controller.signal);
            if (stopped) return;
            lastRoadGeometryRequestAt = Date.now();
            const geometry = await getRouteGeometry(miss.locations, { signal: controller.signal });
            if (stopped) return;
            if (geometry && geometry.coordinates.length > 0) {
              storeRoadGeometry(miss.key, geometry.coordinates);
              miss.line.setLatLngs(geometry.coordinates as L.LatLngExpression[]);
            }
          }
        } catch (error) {
          if (!stopped) console.warn('[RouteMap] Road route geometry failed:', error);
        } finally {
          if (!stopped) setIsLoadingRoutes(false);
        }
      })();
    }

    return () => {
      stopped = true;
      controller.abort();
      if (polylinesRef.current === linesByDay) polylinesRef.current = new Map();
      if (mapRef.current === map) {
        lines.forEach(line => map.removeLayer(line));
      }
    };
  }, [mapReady, routeLinesKey, showRoadRoutes, isOnline]);

  // Copy coordinates to clipboard
  const handleCopyCoordinates = (latitude: number, longitude: number) => {
    const coords = `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;
    navigator.clipboard.writeText(coords).then(() => {
      alert('Coordinates copied to clipboard!');
    }).catch(err => {
      console.error('Failed to copy coordinates:', err);
      alert('Failed to copy coordinates');
    });
  };

  // Open add facility modal
  const handleOpenAddFacility = (latitude: number, longitude: number) => {
    setNewFacilityLat(latitude.toFixed(6));
    setNewFacilityLng(longitude.toFixed(6));
    setNewFacilityName('');
    setAddFacilityError(null);
    setShowAddFacilityModal(true);
  };

  // flyTo also animates long-distance/large-zoom jumps that setView can snap.
  // Keep the existing road-ahead offset in Drive Mode and respect reduced motion.
  const centerMapOnLocation = (latitude: number, longitude: number, zoom: number, animate = true, forceNavMode?: boolean) => {
    const map = mapRef.current;
    if (!map || isDraggingRef.current) return;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;

    let centerLatitude = latitude;
    if (forceNavMode ?? navigationMode) {
      const height = map.getContainer().offsetHeight;
      const metersPerPixel = 156543.03392 * Math.cos(latitude * Math.PI / 180) / Math.pow(2, zoom);
      const offset = height * 0.15 * metersPerPixel / 111320;
      if (Number.isFinite(offset) && Math.abs(offset) <= 0.1) {
        centerLatitude = Math.max(-90, Math.min(90, latitude + offset));
      }
    }
    const shouldAnimate = animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    // Flag our own move so the interaction listeners don't take its zoom
    // events for the user pinching. The flag clears when the map comes to rest
    // at the target, not on the first moveend: a fresh fix arriving mid-flight
    // interrupts this flight, and the interruption fires a moveend of its own.
    // Clearing on that let the next flight's zoomstart pause following.
    programmaticMoveCleanupRef.current?.();
    programmaticLocationMoveRef.current = true;
    const target: [number, number] = [centerLatitude, longitude];
    const detach = () => {
      map.off('moveend', onArrive);
      clearTimeout(backstop);
      if (programmaticMoveCleanupRef.current === detach) programmaticMoveCleanupRef.current = null;
    };
    const finish = () => {
      detach();
      programmaticLocationMoveRef.current = false;
    };
    const onArrive = () => {
      if (map.distance(map.getCenter(), target) < 10) finish();
    };
    map.stop();
    map.invalidateSize({ pan: false, animate: false });
    map.on('moveend', onArrive);
    // Backstop for a move that never reports arriving (already there, or cut short).
    const backstop = setTimeout(finish, shouldAnimate ? 1600 : 0);
    programmaticMoveCleanupRef.current = detach;
    if (shouldAnimate) {
      map.flyTo(target, zoom, { animate: true, duration: 0.8 });
    } else {
      map.setView(target, zoom, { animate: false });
    }
  };

  const clearFollowPause = () => {
    followPausedRef.current = false;
    if (followResumeTimerRef.current) clearTimeout(followResumeTimerRef.current);
    followResumeTimerRef.current = null;
    setFollowPaused(false);
  };

  /** Glide back to the user now, if following is still on. */
  const resumeFollow = () => {
    if (!locationTrackingRef.current) return;
    // A drag or pinch that outlasts the pause isn't yanked mid-gesture.
    if (userInteractingRef.current) {
      followResumeTimerRef.current = setTimeout(resumeFollow, 1000);
      return;
    }
    clearFollowPause();
    autoCenteringRef.current = true;
    setAutoCentering(true);
    const here = userLocationRef.current;
    if (here) centerMapOnLocation(here.lat, here.lng, followZoomRef.current ?? FOLLOW_START_ZOOM, true, false);
  };

  /** The user moved the map: hold off following for another FOLLOW_PAUSE_MS. */
  const pauseFollow = () => {
    if (!locationTrackingRef.current) return;
    followPausedRef.current = true;
    autoCenteringRef.current = false;
    setAutoCentering(false);
    if (followResumeTimerRef.current) clearTimeout(followResumeTimerRef.current);
    followResumeTimerRef.current = setTimeout(resumeFollow, FOLLOW_PAUSE_MS);
    setFollowPaused(true);
  };
  pauseFollowRef.current = pauseFollow;

  // Create user location icon based on navigation mode
  const createUserIcon = (isNavigationMode: boolean) => {
    if (isNavigationMode) {
      // Top-down white truck icon for Drive Mode - nose points down (will be rotated by map heading)
      const truckSvg = `
        <svg width="32" height="32" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" style="transform: rotate(180deg);">
          <!-- Shadow/depth at bottom -->
          <ellipse cx="16" cy="29" rx="7" ry="2" fill="rgba(0,0,0,0.2)"/>
          <!-- Truck body (cab and bed) - nose points up (will appear down after rotation) -->
          <rect x="10" y="4" width="12" height="24" fill="white" stroke="#333" stroke-width="1.5" rx="1"/>
          <!-- Bed divider -->
          <line x1="10" y1="19" x2="22" y2="19" stroke="#333" stroke-width="1.5"/>
          <!-- Cab (front section at top with rounded corners for front end) -->
          <rect x="11" y="4" width="10" height="12" fill="#f0f0f0" stroke="#333" stroke-width="1.5" rx="3"/>
          <!-- Windshield (black to look like truck bed from rotated view) -->
          <rect x="12" y="7" width="8" height="6" fill="#333" stroke="#333" stroke-width="1"/>
          <!-- Direction indicator (front bumper with rounded corners) - points up (will appear down after rotation) -->
          <rect x="10" y="2.5" width="12" height="1.5" fill="#333" rx="0.75"/>
        </svg>
      `;
      return L.divIcon({
        html: truckSvg,
        className: '',
        iconSize: [32, 32],
        iconAnchor: [16, 16],
      });
    } else {
      // Standard blue dot for normal mode
      return L.divIcon({
        html: '<div style="background-color: #3B82F6; width: 16px; height: 16px; border-radius: 50%; border: 3px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.3);"></div>',
        className: '',
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
    }
  };

  // Update user location marker (without re-centering map)
  const updateUserLocation = (position: GeolocationPosition) => {
    const { latitude, longitude } = position.coords;
    const latLng = L.latLng(latitude, longitude);
    userLocationRef.current = latLng;
    setUserLocation(latLng);

    const popupContent = `
      <div style="font-family: system-ui, -apple-system, sans-serif; min-width: 200px;">
        <b style="display: block; margin-bottom: 12px; font-size: 14px;">Your Location</b>
        <div style="font-size: 12px; color: #666; margin-bottom: 12px;">
          <div><strong>Lat:</strong> ${latitude.toFixed(6)}</div>
          <div><strong>Lng:</strong> ${longitude.toFixed(6)}</div>
        </div>
        <div style="display: flex; gap: 8px;">
          <button id="copy-coords-btn" style="flex: 1; padding: 6px 10px; background: #3B82F6; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500;">
            Copy Coordinates
          </button>
          <button id="add-facility-btn" style="flex: 1; padding: 6px 10px; background: #10B981; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500;">
            Add Facility
          </button>
        </div>
      </div>
    `;

    // Wire the popup's buttons. They live in the content Leaflet rebuilds on
    // every setPopupContent, so this runs on each open and after each update
    // while open (fresh buttons, never a duplicate listener). The handlers
    // read the latest fix at click time, not the one this popup was made with.
    const attachUserPopupHandlers = () => {
      const popupElement = userMarkerRef.current?.getPopup?.()?.getElement?.();
      const copyBtn = popupElement?.querySelector<HTMLButtonElement>('#copy-coords-btn')
        ?? document.getElementById('copy-coords-btn');
      const addFacilityBtn = popupElement?.querySelector<HTMLButtonElement>('#add-facility-btn')
        ?? document.getElementById('add-facility-btn');

      copyBtn?.addEventListener('click', () => {
        const here = userLocationRef.current;
        if (!here) return;
        handleCopyCoordinates(here.lat, here.lng);
      });

      addFacilityBtn?.addEventListener('click', () => {
        const here = userLocationRef.current;
        if (!here) return;
        handleOpenAddFacility(here.lat, here.lng);
        userMarkerRef.current?.closePopup();
      });
    };

    if (mapRef.current) {
      const userIcon = createUserIcon(navigationMode);

      if (userMarkerRef.current) {
        userMarkerRef.current.setLatLng(latLng);
        userMarkerRef.current.setIcon(userIcon);
        userMarkerRef.current.setPopupContent(popupContent);
        if (userMarkerRef.current.isPopupOpen?.()) attachUserPopupHandlers();
      } else {
        userMarkerRef.current = L.marker(latLng, {
          icon: userIcon,
          zIndexOffset: 100
        })
          .addTo(mapRef.current)
          .bindPopup(popupContent);

        // Add click handlers after popup opens
        userMarkerRef.current.on('popupopen', attachUserPopupHandlers);
      }
    }
  };

  // Enhanced geolocation tracking with navigation mode support
  useEffect(() => {
    if (!navigator.geolocation) return;
    if (!navigationMode && !locationTracking) return;

    // Skip initial geolocation if viewing a specific facility
    if (targetCoords) return;

    // A fullscreen follow/drive button can own the initial fresh GPS request.
    // In that case its success handler performs the first center exactly once,
    // and this polling loop begins with subsequent movement updates only.
    const skipInitialPosition = skipNextTrackingInitialPositionRef.current;
    skipNextTrackingInitialPositionRef.current = false;
    let isFirstPosition = !skipInitialPosition;
    let effectActive = true;

    const handlePosition = (position: GeolocationPosition) => {
      const previousUserLocation = userLocationRef.current;
      updateUserLocation(position);

      // Extract GPS heading and speed
      const { heading, speed } = position.coords;
      const speedMph = speed !== null && speed !== undefined
        ? speed * 2.23694
        : 0;

      // Update heading with averaging to prevent jitter
      if (heading !== null && heading !== undefined) {
        const avgHeading = getAveragedHeading(heading);
        setGpsHeading(avgHeading);
      } else if (previousPositionRef.current && navigationMode) {
        // Calculate heading from movement if device doesn't provide it
        const prev = previousPositionRef.current.coords;
        const curr = position.coords;
        const calculatedHeading = calculateHeading(
          prev.latitude,
          prev.longitude,
          curr.latitude,
          curr.longitude
        );
        const avgHeading = getAveragedHeading(calculatedHeading);
        setGpsHeading(avgHeading);
      }

      // Update speed (convert m/s to mph or kmh based on settings)
      if (speed !== null && speed !== undefined) {
        const speedUnit = settings?.speed_unit || 'mph';
        const convertedSpeed = speedUnit === 'mph' ? speed * 2.23694 : speed * 3.6;
        setGpsSpeed(convertedSpeed);
      } else {
        setGpsSpeed(null);
      }

      previousPositionRef.current = position;

      // Auto-center based on mode:
      // - Navigation mode (Drive Mode): ALWAYS center (unless dragging) - user expects continuous tracking
      // - Manual location tracking: Only center if autoCentering is true (respect user's map interaction)
      // Force the first accepted position to center in either follow mode.
      // Previously Drive Mode could keep the old viewport when a cached blue
      // dot was already within five metres of the fresh GPS reading.
      const forceCenter = isFirstPosition && (locationTracking || navigationMode);
      if (forceCenter) {
        isFirstPosition = false;
        setAutoCentering(true);
      }

      // Use ref for autoCentering so polling closures always see the latest value
      const currentAutoCentering = autoCenteringRef.current;
      const shouldAutoCenter = mapRef.current && !isDraggingRef.current
        && (navigationMode || (locationTracking && !followPausedRef.current && (currentAutoCentering || forceCenter)));

      if (!shouldAutoCenter) {
        console.log('[RouteMap] Auto-center SKIPPED:', {
          hasMapRef: !!mapRef.current,
          isDragging: isDraggingRef.current,
          navigationMode,
          locationTracking,
          autoCentering: currentAutoCentering,
          forceCenter,
          reason: !mapRef.current ? 'no map ref' :
            isDraggingRef.current ? 'user dragging' :
              !navigationMode && !locationTracking ? 'no tracking mode active' :
                !navigationMode && locationTracking && !currentAutoCentering ? 'location tracking disabled by user interaction' : 'unknown'
        });
      } else {
        console.log('[RouteMap] Auto-center ENABLED:', {
          navigationMode,
          locationTracking,
          autoCentering: currentAutoCentering,
          forceCenter
        });
      }

      if (shouldAutoCenter) {
        const map = mapRef.current;
        if (!map) return;
        const { latitude, longitude } = position.coords;

        // Validate coordinates before auto-centering
        if (typeof latitude !== 'number' || typeof longitude !== 'number' ||
          isNaN(latitude) || isNaN(longitude) ||
          latitude < -90 || latitude > 90 ||
          longitude < -180 || longitude > 180) {
          console.warn('Invalid coordinates from position update, skipping auto-center:', { latitude, longitude });
          return;
        }

        // Calculate distance from last position to avoid micro-movement glitches
        let shouldUpdate = true;
        let shouldAnimate = false;

        if (forceCenter) {
          shouldUpdate = true;
          shouldAnimate = true;
        } else if (previousUserLocation) {
          const distance = map.distance(
            [previousUserLocation.lat, previousUserLocation.lng],
            [latitude, longitude]
          );

          // Only update if moved more than 5 meters (reduces GPS jitter glitches)
          if (distance < 5) {
            shouldUpdate = false;
          }
          // Animate only for large jumps (> 50 meters) or when re-enabling after timeout
          else if (distance > 50) {
            shouldAnimate = true;
          }
          // For normal movement (5-50m), don't animate for smooth continuous tracking
          else {
            shouldAnimate = false;
          }
        }

        if (shouldUpdate) {
          if (navigationMode) {
            // Navigation mode: Use speed-based zoom for better navigation experience
            const zoom = getZoomForSpeed(speedMph);
            centerMapOnLocation(latitude, longitude, zoom, shouldAnimate);
          } else if (locationTracking) {
            // Follow moves the centre only and keeps the zoom the user settled on.
            const zoom = followZoomRef.current ?? FOLLOW_START_ZOOM;
            followZoomRef.current = zoom;
            centerMapOnLocation(latitude, longitude, zoom, shouldAnimate);
          }
        }
      }
    };

    // Share a single slot for initial/follow requests. A user-initiated locate
    // supersedes an older poll, and a watchdog releases stalled mobile requests.
    let pollingRequestInFlight = false;
    let cancelPoll: (() => void) | undefined;
    const pollLocation = (initial = false) => {
      if (locationRequestInFlightRef.current || pollingRequestInFlight) return;
      pollingRequestInFlight = true;
      const generation = locationRequestGenerationRef.current;
      cancelPoll = requestMapLocation(navigator.geolocation, position => {
        pollingRequestInFlight = false;
        if (effectActive && generation === locationRequestGenerationRef.current) {
          setLocationError(null);
          handlePosition(position);
        }
      }, message => {
        pollingRequestInFlight = false;
        if (effectActive && generation === locationRequestGenerationRef.current) {
          setGpsSpeed(null);
          setGpsHeading(null);
          setLocationError(message);
        }
      }, {
        enableHighAccuracy: initial || navigationMode,
        timeout: navigationMode ? 10000 : 12000,
        maximumAge: initial || navigationMode ? 0 : 5000,
      });
    };
    if (!skipInitialPosition) pollLocation(true);
    const locationInterval = setInterval(pollLocation, navigationMode ? 500 : 3000);
    return () => {
      effectActive = false;
      cancelPoll?.();
      clearInterval(locationInterval);
    };
  }, [navigationMode, locationTracking, targetCoords]);

  // Helper function to calculate heading from two coordinates
  const calculateHeading = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
    const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
      Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
    const heading = Math.atan2(y, x) * 180 / Math.PI;
    return (heading + 360) % 360;
  };

  // Calculate average heading from history to smooth out GPS jitter
  const getAveragedHeading = (newHeading: number): number => {
    headingHistoryRef.current.push(newHeading);

    // Keep only last 5 readings for averaging
    if (headingHistoryRef.current.length > 5) {
      headingHistoryRef.current.shift();
    }

    // Handle circular averaging (0-360 degrees)
    let sumSin = 0;
    let sumCos = 0;
    headingHistoryRef.current.forEach(h => {
      const rad = h * Math.PI / 180;
      sumSin += Math.sin(rad);
      sumCos += Math.cos(rad);
    });

    const avgRad = Math.atan2(sumSin, sumCos);
    let avgHeading = avgRad * 180 / Math.PI;
    if (avgHeading < 0) avgHeading += 360;

    return avgHeading;
  };

  // Easing function for smooth rotation
  const easeInOutCubic = (t: number): number => {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  };

  // Calculate appropriate zoom level based on speed (Google Maps style)
  const getZoomForSpeed = (speedMph: number): number => {
    if (speedMph <= 0) return 18;      // Stationary: closest zoom
    if (speedMph <= 5) return 17;       // Very slow: very close
    if (speedMph <= 10) return 17;      // Under 10 mph: very close (new threshold)
    if (speedMph <= 15) return 16;      // Slow (parking lots, residential): close
    if (speedMph <= 35) return 15;      // Moderate (city streets): medium
    if (speedMph <= 50) return 14;      // Faster (main roads): wider
    if (speedMph <= 65) return 13;      // Highway speeds: wide
    return 12;                           // Very fast: widest
  };

  // Calculate distance between two points in miles
  const calculateDistance = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
    const R = 3959; // Earth's radius in miles
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  };

  // Find the next facility in route order based on current GPS location
  const findNextFacility = (currentLat: number, currentLng: number) => {
    if (!result?.routes || !facilities.length) {
      setNextFacility(null);
      return;
    }

    // Find which facility in all routes is closest to current location
    let closestFacilityInfo: { routeIndex: number; facilityIndex: number; distance: number } | null = null;
    let closestDistance = Infinity;

    result.routes.forEach((dailyRoute, routeIdx) => {
      dailyRoute.facilities.forEach((routeFacility, facIdx) => {
        const currentFacility = findCurrentFacilityForRouteStop(routeFacility, facilitiesById, facilities);
        const currentCoords = currentFacility ? getCoords(currentFacility) : null;
        const distance = calculateDistance(
          currentLat,
          currentLng,
          currentCoords?.lat ?? routeFacility.latitude,
          currentCoords?.lng ?? routeFacility.longitude
        );

        if (distance < closestDistance) {
          closestDistance = distance;
          closestFacilityInfo = {
            routeIndex: routeIdx,
            facilityIndex: facIdx,
            distance
          };
        }
      });
    });

    // TypeScript does not track assignments performed inside forEach callbacks,
    // so take an explicit post-loop snapshot before narrowing it.
    const closest = closestFacilityInfo as {
      routeIndex: number;
      facilityIndex: number;
      distance: number;
    } | null;

    if (closest !== null) {
      const includeLdar = effectiveKind === 'ldar' || canAccessLdarMode;
      const isRouteStopCompleted = (rf: { id?: string; name: string; latitude: number; longitude: number }) => {
        const stopFacility = findCurrentFacilityForRouteStop(rf, facilitiesById, facilities);
        if (!stopFacility) return false;
        const facInspections = inspectionsByFacilityId.get(stopFacility.id) || [];
        const hasCompletedInspection = isFacilityInspectionCurrent(stopFacility, facInspections);
        const planResult = getSPCCPlanStatus(stopFacility);
        const hasValidSPCCPlan = planResult.status === 'valid' || planResult.status === 'recertified';
        const hasCurrentLdar = Boolean(includeLdar && !facilityNeedsLdarAttention(stopFacility));
        return getRouteStatusRenderModel({
          surveyTypeKind: effectiveKind,
          isCurrentRouteStop: true,
          inspectionRunInitialized: routeStatusRunInitialized?.spcc_inspection ?? false,
          planRunInitialized: routeStatusRunInitialized?.spcc_plan ?? false,
          ldarRunInitialized: includeLdar ? (routeStatusRunInitialized?.ldar ?? false) : false,
          inspectionStop: routeStatusStopsByScope?.spcc_inspection.get(stopFacility.id),
          planStop:
            routeStatusStopsByScope?.spcc_plan.get(stopFacility.id) ??
            planRouteStopsByFacilityId?.get(stopFacility.id),
          ldarStop: includeLdar ? routeStatusStopsByScope?.ldar?.get(stopFacility.id) : undefined,
          inspectionComplianceCurrent: hasCompletedInspection,
          planComplianceCurrent: hasValidSPCCPlan,
          ldarComplianceCurrent: hasCurrentLdar,
        }).showRouteCheck;
      };

      const currentDayRoute = result.routes[closest.routeIndex];
      // Pick the first uncompleted stop on the active day starting from the
      // closest stop (so starting at Home Base targets Stop 1 rather than
      // skipping to Stop 2). If all stops from closest onward are completed,
      // check earlier stops on the active day, then any uncompleted stop on
      // another day; if everything is completed and the user is parked at
      // closest (< 150 m), advance to closest + 1.
      let targetRouteIdx = closest.routeIndex;
      let targetFacIdx = -1;

      for (let i = closest.facilityIndex; i < currentDayRoute.facilities.length; i++) {
        if (!isRouteStopCompleted(currentDayRoute.facilities[i])) {
          targetFacIdx = i;
          break;
        }
      }
      if (targetFacIdx === -1) {
        for (let i = 0; i < closest.facilityIndex; i++) {
          if (!isRouteStopCompleted(currentDayRoute.facilities[i])) {
            targetFacIdx = i;
            break;
          }
        }
      }
      if (targetFacIdx === -1) {
        for (let rIdx = 0; rIdx < result.routes.length; rIdx++) {
          const r = result.routes[rIdx];
          const fIdx = r.facilities.findIndex(rf => !isRouteStopCompleted(rf));
          if (fIdx !== -1) {
            targetRouteIdx = rIdx;
            targetFacIdx = fIdx;
            break;
          }
        }
      }
      if (targetFacIdx === -1) {
        targetRouteIdx = closest.routeIndex;
        targetFacIdx = closest.distance > 150 ? closest.facilityIndex : closest.facilityIndex + 1;
      }

      const targetDayRoute = result.routes[targetRouteIdx];
      if (targetDayRoute && targetFacIdx >= 0 && targetFacIdx < targetDayRoute.facilities.length) {
        const nextRouteFacility = targetDayRoute.facilities[targetFacIdx];
        const currentNextFacility = findCurrentFacilityForRouteStop(nextRouteFacility, facilitiesById, facilities);
        const currentNextCoords = currentNextFacility ? getCoords(currentNextFacility) : null;
        const distanceToNext = calculateDistance(
          currentLat,
          currentLng,
          currentNextCoords?.lat ?? nextRouteFacility.latitude,
          currentNextCoords?.lng ?? nextRouteFacility.longitude
        );

        setNextFacility({
          facility: nextRouteFacility,
          distance: distanceToNext,
          routeIndex: targetRouteIdx,
          facilityIndex: targetFacIdx
        });
      } else {
        setNextFacility(null);
      }
    } else {
      setNextFacility(null);
    }
  };

  // Update next facility when location or completion status changes in navigation mode
  useEffect(() => {
    if (navigationMode && userLocation) {
      findNextFacility(userLocation.lat, userLocation.lng);
    } else {
      setNextFacility(null);
    }
  }, [navigationMode, userLocation, result, facilities, inspections, routeStatusStopsByScope, planRouteStopsByFacilityId, effectiveKind]);

  // Apply map rotation based on GPS heading in navigation mode with smooth easing
  useEffect(() => {
    if (!mapRef.current || !navigationMode || gpsHeading === null) return;

    const map = mapRef.current as any;
    if (!map.setBearing) return;

    // Only rotate map when moving above 3 mph to prevent jitter when stationary
    const currentSpeedMph = gpsSpeed !== null ? gpsSpeed : 0;
    if (currentSpeedMph < 3) {
      return;
    }

    // Cancel any ongoing animation
    if (rotationAnimationRef.current) {
      cancelAnimationFrame(rotationAnimationRef.current);
    }

    const currentBearing = map.getBearing?.() || 0;
    const targetBearing = -gpsHeading; // Negative for correct orientation

    // Calculate shortest rotation direction
    const diff = ((targetBearing - currentBearing + 540) % 360) - 180;

    // Don't animate if change is very small
    if (Math.abs(diff) < 1) return;

    const startBearing = currentBearing;
    const startTime = performance.now();
    const duration = 500; // 500ms smooth animation

    const animate = (currentTime: number) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const easedProgress = easeInOutCubic(progress);

      const newBearing = startBearing + (diff * easedProgress);
      map.setBearing(newBearing);

      if (progress < 1) {
        rotationAnimationRef.current = requestAnimationFrame(animate);
      } else {
        rotationAnimationRef.current = null;
      }
    };

    rotationAnimationRef.current = requestAnimationFrame(animate);

    return () => {
      if (rotationAnimationRef.current) {
        cancelAnimationFrame(rotationAnimationRef.current);
      }
    };
  }, [gpsHeading, navigationMode, gpsSpeed]);

  // Toggle navigation mode function
  const toggleNavigationMode = async () => {
    // Prevent rapid toggling
    if (isTogglingNavMode) {
      console.log('Already toggling navigation mode, ignoring request');
      return;
    }

    setIsTogglingNavMode(true);

    const newMode = !navigationMode;
    if (newMode && !navigator.geolocation) {
      setLocationError('Location is not available in this browser. Open the app in a browser with location access.');
      setIsTogglingNavMode(false);
      return;
    }

    cancelPendingLocationRequest();
    const navigationRequestGeneration = newMode
      ? locationRequestGenerationRef.current + 1
      : null;
    if (navigationRequestGeneration !== null) {
      locationRequestGenerationRef.current = navigationRequestGeneration;
      locationRequestInFlightRef.current = true;
    }

    // Clear any existing timeout
    if (navModeToggleTimeoutRef.current) {
      clearTimeout(navModeToggleTimeoutRef.current);
    }

    if (newMode) {
      // toggleNavigationMode owns the immediate GPS request below. Prevent the
      // tracking effect caused by this state change from issuing the same
      // request a second time.
      skipNextTrackingInitialPositionRef.current = true;
    }
    if (onNavigationModeChange) {
      onNavigationModeChange(newMode);
    } else {
      setInternalNavigationMode(newMode);
    }

    // When entering navigation mode, disable location tracking and reset all states
    if (newMode) {
      // Disable manual location tracking
      if (onLocationTrackingChange) {
        onLocationTrackingChange(false);
      } else {
        setInternalLocationTracking(false);
      }

      // Force auto-centering to true
      setAutoCentering(true);
      autoCenteringRef.current = true;

      // Clear facility viewing state to allow drive mode to take over
      onClearTargetCoords?.();

      // Reset all interaction flags
      justNavigatedRef.current = false;
      userInteractedWithMapRef.current = false;
      isDraggingRef.current = false;

      // Clear any existing auto-centering timeout
      if (autoCenteringTimeoutRef.current) {
        clearTimeout(autoCenteringTimeoutRef.current);
        autoCenteringTimeoutRef.current = null;
      }

      // Get current location and zoom to it immediately
      // Use increased timeout and better error handling for reliability
      setIsLocating(true);
      setLocationError(null);
      locationRequestCancelRef.current = requestMapLocation(navigator.geolocation,
        (position) => {
          if (locationRequestGenerationRef.current !== navigationRequestGeneration) return;
          setIsLocating(false);
          locationRequestInFlightRef.current = false;
          const { latitude, longitude } = position.coords;

          // Update marker with new location
          updateUserLocation(position);

          // Center map at Drive Mode zoom level (17) with offset
          // Pass true to forceNavMode since state hasn't updated yet
          centerMapOnLocation(latitude, longitude, 17, true, true);
        },
        (message) => {
          if (locationRequestGenerationRef.current !== navigationRequestGeneration) return;
          locationRequestInFlightRef.current = false;
          setIsLocating(false);
          setLocationError(message);
          if (onNavigationModeChange) {
            onNavigationModeChange(false);
          } else {
            setInternalNavigationMode(false);
          }
        },
        {
          enableHighAccuracy: true,
          timeout: 10000, // Increased from 5s to 10s for better reliability
          maximumAge: 0,
        }
      );

      // Clear heading history when starting
      headingHistoryRef.current = [];

      // Enable touch rotation
      const map = mapRef.current as any;
      if (map?.touchRotate) {
        map.touchRotate.enable();
      }
    } else {
      // Exiting navigation mode - keep auto-centering enabled for other tracking modes
      // (Don't disable it here - let user interaction control it)
    }

    // When exiting navigation mode, update the marker icon back to blue dot
    if (!newMode && userMarkerRef.current && userLocation) {
      const blueDotIcon = createUserIcon(false);
      userMarkerRef.current.setIcon(blueDotIcon);
    }

    // Reset map bearing when exiting navigation mode
    if (!newMode && mapRef.current) {
      console.log('[Drive Mode] EXITING - Starting north reset process');
      const map = mapRef.current as any;

      // Cancel any ongoing rotation animation
      if (rotationAnimationRef.current) {
        console.log('[Drive Mode] Cancelling ongoing rotation animation');
        cancelAnimationFrame(rotationAnimationRef.current);
        rotationAnimationRef.current = null;
      }

      // Check if rotation methods exist
      console.log('[Drive Mode] Checking rotation methods:', {
        hasBearing: typeof map.setBearing === 'function',
        hasGetBearing: typeof map.getBearing === 'function',
        currentBearing: typeof map.getBearing === 'function' ? map.getBearing() : 'N/A'
      });

      // Smoothly rotate back to north
      if (map.setBearing && map.getBearing) {
        const currentBearing = map.getBearing();
        console.log('[Drive Mode] Exiting - resetting bearing to north. Current bearing:', currentBearing);

        // Only animate if we're not already at north
        if (Math.abs(currentBearing) > 1) {
          const startBearing = currentBearing;
          const startTime = performance.now();
          const duration = 600; // 600ms smooth animation back to north

          const animate = (currentTime: number) => {
            const elapsed = currentTime - startTime;
            const progress = Math.min(elapsed / duration, 1);
            const easedProgress = easeInOutCubic(progress);

            // Calculate shortest angular path to 0 (north), safe for any unnormalized bearing
            const diff = ((((0 - startBearing) % 360) + 540) % 360) - 180;

            const newBearing = startBearing + (diff * easedProgress);
            map.setBearing(newBearing);

            if (progress < 1) {
              rotationAnimationRef.current = requestAnimationFrame(animate);
            } else {
              // Ensure we end exactly at 0
              map.setBearing(0);
              rotationAnimationRef.current = null;
            }
          };

          rotationAnimationRef.current = requestAnimationFrame(animate);
        } else {
          // Already at north, just ensure it's exactly 0
          console.log('[Drive Mode] Already at north, setting bearing to 0');
          map.setBearing(0);
        }
      } else {
        // Fallback: Force bearing to 0 if setBearing/getBearing don't exist
        console.warn('[Drive Mode] setBearing or getBearing not available, trying fallback');
        if (map.setBearing) {
          map.setBearing(0);
        }
      }

      // Additional safety: Force bearing to 0 after a delay if still not in navigation mode
      setTimeout(() => {
        if (mapRef.current && !navigationModeRef.current) {
          const m = mapRef.current as any;
          if (m.setBearing) {
            console.log('[Drive Mode] Safety fallback - forcing bearing to 0');
            m.setBearing(0);
          }
        }
      }, 700);

      // Disable touch rotation
      if (map.touchRotate) {
        map.touchRotate.disable();
      }
      // Clear heading history
      headingHistoryRef.current = [];
    }

    // Save preference to database
    if (accountId) {
      try {
        await supabase
          .from('user_settings')
          .update({ navigation_mode_enabled: newMode })
          .eq('account_id', accountId);
      } catch (err) {
        console.error('Error saving navigation mode preference:', err);
      }
    }

    // Re-enable toggling after a short delay to prevent rapid clicks
    navModeToggleTimeoutRef.current = setTimeout(() => {
      setIsTogglingNavMode(false);
    }, 1000); // 1 second debounce
  };

  // Update North reset control visibility and rotation based on bearing and navigation mode
  useEffect(() => {
    if (!mapRef.current) return;

    const map = mapRef.current as any;
    const northControl = map.northResetControl;

    if (!northControl) return;

    const updateControl = () => {
      const bearing = map.getBearing?.() || 0;
      const container = northControl.getContainer();
      const arrow = container?.querySelector('svg');

      if (arrow) {
        // Rotate arrow to match map bearing
        arrow.style.transform = `rotate(${bearing}deg)`;
        arrow.style.transition = 'transform 0.2s ease';
      }

      // Show button only when:
      // 1. In navigation mode
      // 2. Map is rotated (bearing != 0)
      if (navigationMode && Math.abs(bearing) > 1) {
        container.style.display = 'block';
      } else {
        container.style.display = 'none';
      }
    };

    // Update on rotate event
    map.on('rotate', updateControl);

    // Update immediately
    updateControl();

    return () => {
      map.off('rotate', updateControl);
    };
  }, [navigationMode]);

  // Detect manual map interaction in navigation mode OR location tracking to temporarily disable auto-centering
  useEffect(() => {
    if (!mapRef.current || (!navigationMode && !locationTracking)) return;

    let interactionTimer: NodeJS.Timeout | null = null;

    const handleDragStart = () => {
      isDraggingRef.current = true;
      cancelPendingLocationRequest();
      setLocationError(null);
      autoCenteringRef.current = false;
      setAutoCentering(false);
      if (!navigationMode) {
        // Looking around pauses following; it doesn't switch it off.
        userInteractingRef.current = true;
        pauseFollowRef.current();
      }
      if (interactionTimer) return;
      interactionTimer = setTimeout(() => { interactionTimer = null; }, 500);
    };

    const handleDragEnd = () => {
      isDraggingRef.current = false;

      // In navigation mode: keep tracking but pause auto-center for 5s
      if (navigationMode) {
        userInteractedWithMapRef.current = true;
        setAutoCentering(false);
        if (autoCenteringTimeoutRef.current) clearTimeout(autoCenteringTimeoutRef.current);
        autoCenteringTimeoutRef.current = setTimeout(() => {
          setAutoCentering(true);
          userInteractedWithMapRef.current = false;
        }, 5000);
      } else if (locationTracking) {
        // Count the pause from when the finger lifts.
        userInteractingRef.current = false;
        pauseFollowRef.current();
      }
    };

    const handleZoomStart = () => {
      if (programmaticLocationMoveRef.current) return;
      if (!navigationMode) {
        userInteractingRef.current = true;
        pauseFollowRef.current();
      }
      if (interactionTimer) return;
      interactionTimer = setTimeout(() => { interactionTimer = null; }, 500);

      if (navigationMode) {
        userInteractedWithMapRef.current = true;
        setAutoCentering(false);
        if (autoCenteringTimeoutRef.current) clearTimeout(autoCenteringTimeoutRef.current);
        autoCenteringTimeoutRef.current = setTimeout(() => {
          setAutoCentering(true);
          userInteractedWithMapRef.current = false;
        }, 5000);
      }
    };

    const handleZoomEnd = () => {
      if (navigationMode || programmaticLocationMoveRef.current) return;
      userInteractingRef.current = false;
      // Keep the zoom the user settled on for the rest of this follow.
      const settled = mapRef.current?.getZoom();
      if (typeof settled === 'number') followZoomRef.current = settled;
      pauseFollowRef.current();
    };

    // Listen for drag and zoom interactions
    mapRef.current.on('dragstart', handleDragStart);
    mapRef.current.on('dragend', handleDragEnd);
    mapRef.current.on('zoomstart', handleZoomStart);
    mapRef.current.on('zoomend', handleZoomEnd);

    return () => {
      if (mapRef.current) {
        mapRef.current.off('dragstart', handleDragStart);
        mapRef.current.off('dragend', handleDragEnd);
        mapRef.current.off('zoomstart', handleZoomStart);
        mapRef.current.off('zoomend', handleZoomEnd);
      }
      if (autoCenteringTimeoutRef.current) {
        clearTimeout(autoCenteringTimeoutRef.current);
      }
      if (interactionTimer) {
        clearTimeout(interactionTimer);
      }
    };
  }, [navigationMode, locationTracking, targetCoords, cancelPendingLocationRequest]);

  // Track map interactions in full-screen mode to preserve view
  useEffect(() => {
    if (!mapRef.current || !isFullScreen) return;

    const handleMapMove = () => {
      // Update saved view whenever user moves/zooms the map
      if (!initialLoadRef.current) {
        savedMapViewRef.current = {
          center: mapRef.current!.getCenter(),
          zoom: mapRef.current!.getZoom()
        };
      }
    };

    // Update saved view after any map movement
    mapRef.current.on('moveend', handleMapMove);
    mapRef.current.on('zoomend', handleMapMove);

    return () => {
      if (mapRef.current) {
        mapRef.current.off('moveend', handleMapMove);
        mapRef.current.off('zoomend', handleMapMove);
      }
    };
  }, [isFullScreen]);

  const stopLocationTracking = useCallback(() => {
    cancelPendingLocationRequest();
    setLocationError(null);
    setAutoCentering(false);
    autoCenteringRef.current = false;
    mapRef.current?.stop();
    if (onLocationTrackingChange) onLocationTrackingChange(false);
    else setInternalLocationTracking(false);
  }, [cancelPendingLocationRequest, onLocationTrackingChange]);

  const goToCurrentLocation = () => {
    if (locationRequestInFlightRef.current) return;
    if (!mapRef.current || !mapReady) {
      setLocationError('The map is still loading. Please try again in a moment.');
      return;
    }

    cancelPendingLocationRequest();
    const requestGeneration = locationRequestGenerationRef.current;
    locationRequestInFlightRef.current = true;
    setIsLocating(true);
    setLocationError(null);
    onClearTargetCoords?.();
    clearFollowPause();
    // A fresh follow lands at FOLLOW_START_ZOOM; coming back from a pause
    // keeps the zoom the user had settled on.
    if (!locationTracking) followZoomRef.current = null;
    skipNextTrackingInitialPositionRef.current = !locationTracking;
    if (onLocationTrackingChange) onLocationTrackingChange(true);
    else setInternalLocationTracking(true);
    const trackingZoom = followZoomRef.current ?? FOLLOW_START_ZOOM;
    followZoomRef.current = trackingZoom;
    setAutoCentering(true);
    autoCenteringRef.current = true;
    justNavigatedRef.current = false;
    userInteractedWithMapRef.current = false;
    isDraggingRef.current = false;
    if (autoCenteringTimeoutRef.current) clearTimeout(autoCenteringTimeoutRef.current);
    // Move at once to the last known fix so the tap visibly does something;
    // the fresh fix below corrects it a moment later.
    const lastFix = userLocationRef.current;
    if (lastFix) centerMapOnLocation(lastFix.lat, lastFix.lng, trackingZoom, true, false);

    locationRequestCancelRef.current = requestMapLocation(navigator.geolocation, position => {
      if (locationRequestGenerationRef.current !== requestGeneration) return;
      locationRequestInFlightRef.current = false;
      setIsLocating(false);
      updateUserLocation(position);
      centerMapOnLocation(position.coords.latitude, position.coords.longitude, trackingZoom, true, false);
    }, message => {
      if (locationRequestGenerationRef.current !== requestGeneration) return;
      locationRequestInFlightRef.current = false;
      setIsLocating(false);
      setLocationError(message);
      setAutoCentering(false);
      autoCenteringRef.current = false;
      if (onLocationTrackingChange) onLocationTrackingChange(false);
      else setInternalLocationTracking(false);
    });
  };

  // One button, three states:
  //   off               → turn following on and fly to you
  //   following, paused → you moved the map away; bring it straight back
  //   following         → turn following off, and it stays off
  const toggleFollow = () => {
    if (locationTracking && !followPausedRef.current) {
      stopLocationTracking();
      return;
    }
    goToCurrentLocation();
  };

  // Following switched off (button, drive mode, a facility focus, framing,
  // leaving full screen, a failed fix): drop any pending glide back.
  useEffect(() => {
    if (locationTracking && !navigationMode) return;
    userInteractingRef.current = false;
    clearFollowPause();
  }, [locationTracking, navigationMode]);

  useEffect(() => () => {
    if (followResumeTimerRef.current) clearTimeout(followResumeTimerRef.current);
    programmaticMoveCleanupRef.current?.();
  }, []);

  const followButtonLabel = isLocating
    ? 'Finding your location'
    : !locationTracking
      ? 'Find my location'
      : followPaused
        ? 'Back to my location'
        : 'Stop following my location';

  const frameMap = (mode: 'facilities' | 'overview' | 'home') => {
    const map = mapRef.current;
    if (!map) return;
    const points = frameFacilityPointsRef.current;
    const home = getFrameHomePoint();
    if (mode === 'facilities' ? points.length === 0 : !home) return;

    // An explicit framing choice takes over from GPS follow or a facility
    // destination. Late location callbacks and queued restores cannot undo it.
    stopLocationTracking();
    if (autoCenteringTimeoutRef.current) clearTimeout(autoCenteringTimeoutRef.current);
    if (navigationMode) {
      if (onNavigationModeChange) onNavigationModeChange(false);
      else setInternalNavigationMode(false);
    }
    onClearTargetCoords?.();
    initialLoadRef.current = false;
    justNavigatedRef.current = false;
    (map as L.Map & { setBearing?: (bearing: number) => void }).setBearing?.(0);
    homeOverviewRef.current = mode === 'overview' && points.length > 0;
    if (mode === 'home' || (mode === 'overview' && points.length === 0)) {
      map.setView(home!, 18, { animate: false });
    } else {
      const bounds = L.latLngBounds(points);
      if (mode === 'overview' && home) bounds.extend(home);
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16, animate: false });
    }
    savedMapViewRef.current = { center: map.getCenter(), zoom: map.getZoom() };
    syncFrameCoverage();
  };

  useEffect(() => {
    if (!locationTracking && !navigationMode) cancelPendingLocationRequest();
  }, [locationTracking, navigationMode, cancelPendingLocationRequest]);

  useEffect(() => {
    const leftFullscreen = wasFullScreenRef.current && !isFullScreen;
    wasFullScreenRef.current = isFullScreen;
    if (!leftFullscreen) return;
    stopLocationTracking();
    if (onNavigationModeChange) onNavigationModeChange(false);
    else setInternalNavigationMode(false);
  }, [isFullScreen, stopLocationTracking, onNavigationModeChange]);

  const exitFullscreenMap = () => {
    cancelPendingLocationRequest();
    mapRef.current?.stop();
    setLocationError(null);
    if (navigationMode) {
      void toggleNavigationMode();
    } else if (locationTracking) {
      stopLocationTracking();
    }
    onExitFullscreen?.();
  };

  const toggleRoadRouteVisibility = async () => {
    const nextValue = !showRoadRoutes;
    setShowRoadRoutes(nextValue);
    roadRoutesPrefRef.current.userChose = true;
    await saveRoadRoutesPreference(nextValue);
  };

  const toggleMultiSelectMode = () => {
    setSelectionMode(current => !current);
    setSelectedFacilities(new Set());
    setBulkTargetDay(null);
  };

  useEffect(() => {
    const query = window.matchMedia?.('(orientation: landscape) and (max-height: 500px)');
    if (!query) return;
    const sync = () => setIsShortLandscape(query.matches);
    sync();
    query.addEventListener?.('change', sync);
    return () => query.removeEventListener?.('change', sync);
  }, []);

  // Context menu: a tap or click anywhere outside closes it, and so does
  // Escape. Registered after it opens, so the press that opened it can't.
  // Capture phase, so Leaflet can't swallow the event first.
  const contextMenuOpen = Boolean(contextMenu);
  useEffect(() => {
    if (!contextMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) {
        setContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Stops the fullscreen Escape handler from also exiting focus/fullscreen.
      event.preventDefault();
      setContextMenu(null);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contextMenuOpen]);

  // Keep the context menu fully on screen: above the finger when it fits,
  // otherwise below it, clamped to the sides and clear of the notch.
  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPlacement(null);
      return;
    }
    const menu = contextMenuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    let safeTop = 0;
    let safeBottom = 0;
    try {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom);';
      document.body.appendChild(probe);
      const style = getComputedStyle(probe);
      safeTop = parseFloat(style.paddingTop) || 0;
      safeBottom = parseFloat(style.paddingBottom) || 0;
      probe.remove();
    } catch {
      // ignore: no safe-area support
    }
    setContextMenuPlacement(placeAnchoredPopover(
      { x: contextMenu.x, y: contextMenu.y },
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
      { top: 8 + safeTop, bottom: 8 + safeBottom, side: 8, gap: 20 },
    ));
  }, [contextMenu]);

  useEffect(() => {
    if (!isFullScreen) return;

    const handleFullscreenEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;

      if (showMenu) {
        setShowMenu(false);
        return;
      }
      if (placingPinTarget) {
        setPlacingPinTarget(null);
        return;
      }
      if (focusedGroup) {
        exitFacilityFocus();
        return;
      }
      if (isFilterPanelOpen) {
        setIsFilterPanelOpen(false);
        return;
      }
      if (searchQuery.trim()) {
        setSearchQuery('');
        setIsSearchFocused(false);
        return;
      }
      if (
        navigationTarget ||
        surveyFacility ||
        spccPlanDetailFacility ||
        ldarDetailFacility ||
        ldarSurveyFacility ||
        ldarLeakModalState ||
        inspectionFormState ||
        inspectionsListFacility ||
        showAddFacilityModal
      ) {
        return;
      }

      exitFullscreenMap();
    };

    window.addEventListener('keydown', handleFullscreenEscape);
    return () => window.removeEventListener('keydown', handleFullscreenEscape);
  }, [
    isFullScreen,
    locationTracking,
    navigationMode,
    navigationTarget,
    onExitFullscreen,
    showMenu,
    placingPinTarget,
    focusedGroup,
    exitFacilityFocus,
    isFilterPanelOpen,
    searchQuery,
    spccPlanDetailFacility,
    surveyFacility,
    ldarDetailFacility,
    ldarSurveyFacility,
    ldarLeakModalState,
    inspectionFormState,
    inspectionsListFacility,
    showAddFacilityModal,
  ]);

  // The bulk "Reassign to" target: the day the user picked if it still exists
  // (or is the new-day slot), otherwise the first day this map shows. Derived
  // at render so renumbered or team-filtered days can never send stops to a
  // day the user can't see.
  const bulkNewDayNumber = nextRouteDayNumber
    ?? Math.max(0, ...(result?.routes.map(route => route.day) ?? [])) + 1;
  const bulkValidTargetDays = new Set<number>([
    ...(result?.routes.map(route => route.day) ?? []),
    bulkNewDayNumber,
  ]);
  const effectiveBulkTargetDay: number | null =
    bulkTargetDay !== null && bulkValidTargetDays.has(bulkTargetDay)
      ? bulkTargetDay
      : visibleRoutes[0]?.day ?? result?.routes[0]?.day ?? null;

  const handleBulkReassign = async () => {
    if (
      selectedFacilities.size === 0 ||
      !onBulkReassignFacilities ||
      effectiveBulkTargetDay === null ||
      isRouteEditing ||
      isBulkApplying
    ) return;

    const count = selectedFacilities.size;
    const toDay = effectiveBulkTargetDay;
    setIsBulkApplying(true);
    let saved = false;
    try {
      saved = (await onBulkReassignFacilities(Array.from(selectedFacilities), toDay)) === true;
    } catch (err) {
      console.error('[RouteMap] Bulk reassign failed:', err);
    } finally {
      setIsBulkApplying(false);
    }
    if (saved) {
      setSelectedFacilities(new Set());
      setSelectionMode(false);
      setBulkTargetDay(null);
      setAssignSuccessMsg(`Moved ${count} facilit${count === 1 ? 'y' : 'ies'} to Day ${toDay}`);
    } else {
      setAssignSuccessMsg('Failed to move the selected facilities');
    }
    setTimeout(() => setAssignSuccessMsg(null), 3000);
  };

  const handleClearSelection = () => {
    setSelectedFacilities(new Set());
  };

  // Handle adding facility from current location
  const handleAddFacility = async () => {
    if (!accountId) {
      setAddFacilityError('No account ID available');
      return;
    }

    const lat = parseFloat(newFacilityLat);
    const lng = parseFloat(newFacilityLng);

    if (!newFacilityName.trim()) {
      setAddFacilityError('Please enter a facility name');
      return;
    }

    if (isNaN(lat) || isNaN(lng)) {
      setAddFacilityError('Invalid coordinates');
      return;
    }

    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      setAddFacilityError('Latitude must be between -90 and 90, longitude between -180 and 180');
      return;
    }

    const insertPayload = {
      name: newFacilityName.trim(),
      latitude: lat,
      longitude: lng,
      visit_duration_minutes: 30,
      account_id: accountId,
    };

    const queueFacilityOffline = async () => {
      const localId = generateOfflineUuid();
      const nowIso = new Date().toISOString();
      const localFacility: Facility = {
        id: localId,
        user_id: userId || '',
        account_id: accountId,
        name: insertPayload.name,
        latitude: lat,
        longitude: lng,
        visit_duration_minutes: 30,
        upload_batch_id: '',
        day_assignment: null,
        created_at: nowIso,
      };
      await enqueueFacilityCreate({
        accountId: accountId || '',
        userId,
        facility: localFacility,
        insertPayload,
      });
      setShowAddFacilityModal(false);
      setNewFacilityName('');
      setNewFacilityLat('');
      setNewFacilityLng('');
      setAddFacilityError(null);
      setSurveyFacility(localFacility);
      alert('Facility saved offline and queued for sync!');
    };

    try {
      if (isOfflineNow()) {
        await queueFacilityOffline();
        return;
      }

      const { data, error } = await supabase
        .from('facilities')
        .insert(insertPayload)
        .select()
        .single();

      if (error) throw error;

      setShowAddFacilityModal(false);
      setNewFacilityName('');
      setNewFacilityLat('');
      setNewFacilityLng('');
      setAddFacilityError(null);

      if (onFacilitiesChange) {
        onFacilitiesChange();
      }

      if (data) {
        setSurveyFacility(data as Facility);
      }

      alert('Facility added successfully!');
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await queueFacilityOffline();
        return;
      }
      console.error('Error adding facility:', err);
      setAddFacilityError('Failed to add facility');
    }
  };

  const handleRemoveFacility = async (facility: Facility) => {
    if (isRouteEditing || contextMenuBusy) return;
    setContextMenuBusy(true);
    try {
      // A routed stop is removed by the parent's atomic route+assignment save.
      // Never prewrite -2: an OSRM/RPC failure must leave the prior route and
      // facility assignment together.
      if (onRemoveFacilityFromRoute && result) {
        // Find the facility's index and day in the result
        let facilityIndex: number | null = null;
        let facilityDay: number | null = null;

        for (const route of result.routes) {
          const facilityInRoute = route.facilities.find(routeFacility =>
            routeFacility.id
              ? routeFacility.id === facility.id
              : routeFacility.name === facility.name,
          );
          if (facilityInRoute) {
            facilityIndex = facilityInRoute.index;
            facilityDay = route.day;
            break;
          }
        }

        if (facilityIndex !== null && facilityDay !== null) {
          const removed = await onRemoveFacilityFromRoute(facilityIndex, facilityDay, facility.id);
          if (removed !== true) throw new Error('The route could not be updated.');
          setContextMenu(null);
          return;
        }
      }

      // Non-route facility fallback: there is no saved route membership to
      // rebuild, so a scoped assignment update is sufficient.
      const { error: dbError } = await supabase
        .from('facilities')
        .update({ day_assignment: -2 })
        .eq('id', facility.id);
      if (dbError) throw dbError;
      setContextMenu(null);
      if (onFacilitiesChange) {
        onFacilitiesChange();
      }
    } catch (err) {
      console.error('Error removing facility from route:', err);
      alert('Failed to remove facility from route');
    } finally {
      setContextMenuBusy(false);
    }
  };

  const handleRestoreFacility = async (facility: Facility) => {
    if (isRouteEditing || contextMenuBusy) return;
    setContextMenuBusy(true);
    try {
      if (onAddFacilityToRoute) {
        const restored = await onAddFacilityToRoute(facility.id);
        if (!restored) throw new Error('The route could not be updated.');
        setContextMenu(null);
        return;
      }

      const { error } = await supabase
        .from('facilities')
        .update({ day_assignment: null })
        .eq('id', facility.id);

      if (error) throw error;

      setContextMenu(null);
      if (onFacilitiesChange) {
        onFacilitiesChange();
      }
    } catch (err) {
      console.error('Error restoring facility to route:', err);
      alert('Failed to restore facility to route');
    } finally {
      setContextMenuBusy(false);
    }
  };

  const exitFullscreenButton = (
    <button
      type="button"
      onClick={exitFullscreenMap}
      aria-label="Exit fullscreen map"
      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 shadow-md transition-colors hover:border-blue-500 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-white"
      title="Exit fullscreen map"
    >
      <Minimize2 className="h-5 w-5" aria-hidden="true" />
    </button>
  );

  return (
    <div className={isFullScreen ? "h-full flex flex-col relative" : "bg-white dark:bg-gray-800 rounded-lg shadow-md overflow-hidden transition-colors duration-200"}>
      <div className={isFullScreen ? "relative z-40 shrink-0 border-b border-gray-200 bg-gray-50 px-3 pb-3 pt-[calc(0.75rem+env(safe-area-inset-top))] transition-colors duration-200 dark:border-gray-700 dark:bg-gray-800 sm:px-5 sm:py-3" : "relative z-40 border-b border-gray-200 bg-gray-50 px-3 py-2.5 transition-colors duration-200 dark:border-gray-600 dark:bg-gray-700 sm:px-5 sm:py-3"}>
        <div className="flex items-center justify-between">
          <div className="hidden shrink-0 sm:block">
            <h2 className="text-lg font-semibold text-gray-800 dark:text-white dark:text-white">Route Map</h2>
            {selectionMode && (
              <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                {selectedFacilities.size} facilit{selectedFacilities.size === 1 ? 'y' : 'ies'} selected
              </p>
            )}
          </div>
          <div className={`flex min-w-0 items-center scrollbar-hide ${isFullScreen
            ? 'w-full justify-between gap-2 overflow-visible sm:w-auto sm:justify-start sm:overflow-x-auto'
            : 'gap-1 overflow-x-auto sm:gap-2'
            }`}>
            {isFullScreen && onNavigateToView && (
              <div className="relative">
                <button
                  ref={fullscreenMenuButtonRef}
                  type="button"
                  onClick={() => setShowMenu(!showMenu)}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-700 transition-colors hover:bg-gray-50 touch-manipulation dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600"
                  title="Navigation menu"
                  aria-label="Navigation menu"
                  aria-expanded={showMenu}
                  aria-controls="fullscreen-navigation-panel"
                >
                  <Menu className="w-4 h-4" />
                  <span className="hidden sm:inline">Menu</span>
                </button>
                {showMenu && createPortal(
                  <div className="fixed inset-0 z-[2147483000]" role="presentation">
                    <button
                      type="button"
                      className="absolute inset-0 h-full w-full cursor-default bg-black/10"
                      aria-label="Close navigation menu"
                      onClick={() => setShowMenu(false)}
                    />
                    <div
                      ref={fullscreenMenuRef}
                      id="fullscreen-navigation-panel"
                      className="absolute left-3 top-[calc(72px+env(safe-area-inset-top))] z-10 max-h-[calc(100dvh-84px-env(safe-area-inset-top))] min-w-[220px] overflow-y-auto rounded-lg border border-gray-200 bg-white py-2 shadow-xl transition-colors duration-200 dark:border-gray-700 dark:bg-gray-800 sm:left-6 sm:top-[80px] sm:max-h-[calc(100dvh-92px)] sm:min-w-[200px]"
                    >
                    <button
                      onClick={() => {
                        exitFullscreenMap();
                        onNavigateToView('facilities');
                        setShowMenu(false);
                      }}
                      className="min-h-11 w-full flex items-center gap-3 px-4 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors text-left"
                    >
                      <Building2 className="w-4 h-4 text-gray-600" />
                      <span className="text-gray-900 dark:text-white">Facilities</span>
                    </button>
                    <button
                      onClick={() => {
                        exitFullscreenMap();
                        onNavigateToView('route-planning');
                        setShowMenu(false);
                      }}
                      className="min-h-11 w-full flex items-center gap-3 px-4 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors text-left"
                    >
                      <MapPin className="w-4 h-4 text-gray-600" />
                      <span className="text-gray-900 dark:text-white">Route Planning</span>
                    </button>
                    <button
                      onClick={() => {
                        exitFullscreenMap();
                        onNavigateToView('survey');
                        setShowMenu(false);
                      }}
                      className="min-h-11 w-full flex items-center gap-3 px-4 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors text-left"
                    >
                      <Navigation2 className="w-4 h-4 text-gray-600" />
                      <span className="text-gray-900 dark:text-white">Survey Mode</span>
                    </button>
                    <button
                      onClick={() => {
                        exitFullscreenMap();
                        onNavigateToView('settings');
                        setShowMenu(false);
                      }}
                      className="min-h-11 w-full flex items-center gap-3 px-4 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors text-left"
                    >
                      <UserCog className="w-4 h-4 text-gray-600" />
                      <span className="text-gray-900 dark:text-white">Settings</span>
                    </button>

                    <div className="mt-2 border-t border-gray-200 pt-2 dark:border-gray-700 sm:hidden">
                      <p className="px-4 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        Map tools
                      </p>
                      {onToggleMarkerScope && (
                        <button
                          type="button"
                          onClick={() => {
                            onToggleMarkerScope();
                            setShowMenu(false);
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                          aria-pressed={showOnlyRouteFacilities}
                        >
                          <Layers className={`h-4 w-4 ${showOnlyRouteFacilities ? 'text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-300'}`} />
                          <span className="text-gray-900 dark:text-white">Marker Scope</span>
                          <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                            {showOnlyRouteFacilities ? 'Route only' : 'All'}
                          </span>
                        </button>
                      )}
                      {onToggleHideCompleted && (
                        <button
                          type="button"
                          onClick={() => {
                            onToggleHideCompleted();
                            setShowMenu(false);
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                        >
                          <ListFilter className="h-4 w-4 text-gray-600 dark:text-gray-300" />
                          <span className="text-gray-900 dark:text-white">Visibility</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          void toggleRoadRouteVisibility();
                          setShowMenu(false);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                        aria-pressed={showRoadRoutes}
                      >
                        <Route className={`h-4 w-4 ${showRoadRoutes ? 'text-green-600 dark:text-green-400' : 'text-gray-600 dark:text-gray-300'}`} />
                        <span className="text-gray-900 dark:text-white">Road Routes</span>
                        <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                          {isLoadingRoutes ? 'Loading…' : showRoadRoutes ? 'On' : 'Off'}
                        </span>
                      </button>
                      {onBulkReassignFacilities && (
                        <button
                          type="button"
                          onClick={() => {
                            toggleMultiSelectMode();
                            setShowMenu(false);
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                          aria-pressed={selectionMode}
                        >
                          {selectionMode
                            ? <CheckSquare className="h-4 w-4 text-green-600 dark:text-green-400" />
                            : <Square className="h-4 w-4 text-gray-600 dark:text-gray-300" />}
                          <span className="text-gray-900 dark:text-white">Multi-Select</span>
                        </button>
                      )}
                    </div>
                    </div>
                  </div>,
                  document.body,
                )}
              </div>
            )}
            {onUpdateRoute && isFullScreen && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    exitFullscreenMap();
                    onUpdateRoute();
                  }}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 px-3 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors touch-manipulation"
                  title="Update route settings"
                  aria-label="Update route settings"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span className="whitespace-nowrap text-sm font-medium">Update route</span>
                </button>
              </div>
            )}
            {onToggleMarkerScope && (
              <div className={isFullScreen ? 'relative hidden sm:block' : 'relative'}>
                <button
                  type="button"
                  onClick={onToggleMarkerScope}
                  className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border px-3 py-2 transition-colors touch-manipulation ${showOnlyRouteFacilities
                    ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600'
                    }`}
                  title={showOnlyRouteFacilities
                    ? 'Showing route markers only. Show all facility markers.'
                    : 'Showing all facility markers. Show route markers only.'}
                  aria-label="Route-only marker view"
                  aria-pressed={showOnlyRouteFacilities}
                >
                  <Layers className="h-4 w-4" />
                  <span className="hidden sm:inline">{showOnlyRouteFacilities ? 'Route Only' : 'All Markers'}</span>
                </button>
              </div>
            )}
            {onToggleHideCompleted && (
              <div className="relative hidden sm:block">
                <button
                  type="button"
                  onClick={onToggleHideCompleted}
                  className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border px-3 py-2 transition-colors touch-manipulation ${hideCompletedFacilities
                    ? 'border-transparent bg-gray-600 text-white hover:bg-gray-700 dark:bg-gray-700 dark:hover:bg-gray-600'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600'
                    }`}
                  title="Adjust completed facilities visibility"
                  aria-label="Adjust completed facilities visibility"
                  aria-pressed={hideCompletedFacilities}
                >
                  <ListFilter className="w-4 h-4" />
                  <span className="hidden sm:inline">Visibility</span>
                </button>
              </div>
            )}
            <div className="relative hidden sm:block">
              <button
                type="button"
                onClick={() => void toggleRoadRouteVisibility()}
                className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border px-3 py-2 transition-colors touch-manipulation ${showRoadRoutes
                  ? 'border-transparent bg-green-600 text-white hover:bg-green-700'
                  : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600'
                  }`}
                title="Toggle actual road routes"
                aria-label="Show road routes"
                aria-pressed={showRoadRoutes}
              >
                <Route className="w-4 h-4" />
                <span className="hidden sm:inline">{isLoadingRoutes ? 'Loading...' : 'Road Routes'}</span>
              </button>
            </div>
            {onBulkReassignFacilities && (
              <div className="relative hidden sm:block">
                <button
                  type="button"
                  onClick={toggleMultiSelectMode}
                  className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border px-3 py-2 transition-colors touch-manipulation ${selectionMode
                    ? 'border-transparent bg-green-600 text-white hover:bg-green-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600'
                    }`}
                  title="Toggle multi-select mode"
                  aria-label="Select multiple facilities"
                  aria-pressed={selectionMode}
                >
                  {selectionMode ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
                  <span className="hidden sm:inline">Multi-Select</span>
                </button>
              </div>
            )}
            {/* The "N selected" readout lives in the desktop-only title block,
                so multi-select gave a phone no sign it was on until something
                was actually selected. */}
            {selectionMode && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-green-100 px-2 py-1 text-[11px] font-semibold text-green-800 dark:bg-green-900/50 dark:text-green-200 sm:hidden">
                {selectedFacilities.size} selected
              </span>
            )}
            {!isFullScreen && (
              <div ref={mapToolsMenuRef} className="relative sm:hidden">
                <button
                  ref={mapToolsButtonRef}
                  type="button"
                  onClick={() => setShowMapToolsMenu(current => !current)}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-700 transition-colors hover:bg-gray-50 touch-manipulation dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600"
                  title="Map tools"
                  aria-label="Map tools"
                  aria-expanded={showMapToolsMenu}
                  aria-controls="map-tools-panel"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </button>
                {showMapToolsMenu && (
                  <ModalPortal>
                  <div
                    ref={mapToolsPanelRef}
                    id="map-tools-panel"
                    role="menu"
                    aria-label="Map tools"
                    className="fixed inset-x-3 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-[1300] overflow-hidden rounded-xl border border-gray-200 bg-white py-1 shadow-2xl dark:border-gray-700 dark:bg-gray-800 sm:hidden"
                  >
                    <p className="px-4 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      Map tools
                    </p>
                    {onToggleHideCompleted && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleHideCompleted();
                          setShowMapToolsMenu(false);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                      >
                        <ListFilter className="h-4 w-4 text-gray-600 dark:text-gray-300" />
                        <span className="text-gray-900 dark:text-white">Visibility</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        void toggleRoadRouteVisibility();
                        setShowMapToolsMenu(false);
                      }}
                      className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                      aria-pressed={showRoadRoutes}
                    >
                      <Route className={`h-4 w-4 ${showRoadRoutes ? 'text-green-600 dark:text-green-400' : 'text-gray-600 dark:text-gray-300'}`} />
                      <span className="text-gray-900 dark:text-white">Road Routes</span>
                      <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                        {isLoadingRoutes ? 'Loading…' : showRoadRoutes ? 'On' : 'Off'}
                      </span>
                    </button>
                    {onBulkReassignFacilities && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          toggleMultiSelectMode();
                          setShowMapToolsMenu(false);
                        }}
                        className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 dark:hover:bg-gray-700"
                        aria-pressed={selectionMode}
                      >
                        {selectionMode
                          ? <CheckSquare className="h-4 w-4 text-green-600 dark:text-green-400" />
                          : <Square className="h-4 w-4 text-gray-600 dark:text-gray-300" />}
                        <span className="text-gray-900 dark:text-white">Multi-Select</span>
                        <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                          {selectionMode ? 'On' : 'Off'}
                        </span>
                      </button>
                    )}
                  </div>
                  </ModalPortal>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Universal "Search All Facilities..." Bar with Instant Jump Dropdown (Embedded + Fullscreen) */}
        <div ref={searchContainerRef} className="relative mt-2.5">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 dark:text-gray-500"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onFocus={() => setIsSearchFocused(true)}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setIsSearchFocused(true);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  setIsSearchFocused(false);
                } else if (e.key === 'Enter' && universalSearchResults.length > 0) {
                  e.preventDefault();
                  handleSelectUniversalSearchHit(universalSearchResults[0]);
                }
              }}
              placeholder="Search all facilities, sub-facilities, leaks, API #..."
              aria-label="Search all facilities, sub-facilities, leaks, or API numbers"
              className="w-full min-h-10 max-sm:min-h-11 rounded-lg border border-gray-300 bg-white pl-9 pr-9 py-1.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-500"
            />
            {searchQuery && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setSearchQuery('');
                  setIsSearchFocused(false);
                }}
                aria-label="Clear search"
                className="absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-gray-400 hover:bg-red-50 hover:text-red-500 dark:text-gray-500 dark:hover:bg-red-900/30 dark:hover:text-red-400"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          {isSearchFocused && searchQuery.trim().length > 0 && (
            <div
              role="listbox"
              aria-label="Matching facilities"
              className="absolute left-0 right-0 top-full z-[650] mt-1 max-h-72 overflow-y-auto rounded-xl border border-gray-200 bg-white shadow-2xl divide-y divide-gray-100 dark:border-gray-700 dark:bg-gray-900 dark:divide-gray-800"
            >
              {universalSearchResults.length === 0 ? (
                <div className="px-4 py-3 text-xs text-gray-500 dark:text-gray-400">
                  No facilities, sub-facilities, or leaks match &ldquo;{searchQuery.trim()}&rdquo;.
                </div>
              ) : (
                universalSearchResults.map(hit => (
                  <button
                    key={hit.key}
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => handleSelectUniversalSearchHit(hit)}
                    className="flex w-full min-h-11 items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors hover:bg-blue-50/70 dark:hover:bg-gray-800"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white dark:ring-gray-900"
                          style={{ backgroundColor: MAP_BUCKET_META[hit.bucket].fillColor }}
                          aria-hidden="true"
                        />
                        <span className="truncate text-xs font-semibold text-gray-900 dark:text-white">
                          {hit.title}
                        </span>
                        {hit.badge && (
                          <span className="shrink-0 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 dark:bg-blue-900/50 dark:text-blue-300">
                            {hit.badge}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                        {hit.subtitle}
                      </div>
                    </div>
                    {!hit.hasCoordinates && (
                      <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">
                        Missing coords
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      {/* In-map success / error toast for quick-add actions */}
      {assignSuccessMsg && (
        <div
          className="fixed bottom-28 left-1/2 -translate-x-1/2 z-[10000] px-4 py-2 rounded-lg shadow-lg text-sm font-semibold text-white pointer-events-none"
          style={{
            backgroundColor: assignSuccessMsg.startsWith('Failed') ? '#DC2626' : '#059669',
            whiteSpace: 'nowrap',
          }}
        >
          {assignSuccessMsg.startsWith('Failed') ? '⚠️' : '✅'} {assignSuccessMsg}
        </div>
      )}

      {selectionMode && selectedFacilities.size > 0 && result && (
        <div className={isFullScreen
          ? "shrink-0 max-h-[40dvh] overflow-y-auto px-4 sm:px-6 py-3 bg-blue-50 border-b border-blue-200 dark:bg-blue-900/30 dark:border-blue-800 relative z-30"
          : "px-4 sm:px-6 py-3 bg-blue-50 border-b border-blue-200 dark:bg-blue-900/30 dark:border-blue-800 relative z-10"}>
          <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
            <label className="text-sm font-semibold text-gray-700 dark:text-gray-100">
              Reassign {selectedFacilities.size} to:
            </label>
            <div className="flex gap-2 flex-wrap">
              {result.routes.map(r => {
                const color = getRouteDayColor(r.day);
                const isSelected = effectiveBulkTargetDay === r.day;
                return (
                  <button
                    key={r.day}
                    type="button"
                    onClick={() => setBulkTargetDay(r.day)}
                    className={`px-3 py-2 rounded-md text-sm font-semibold transition-all ${isSelected ? 'ring-2 ring-offset-2 ring-gray-800 scale-105' : 'hover:scale-105'
                      }`}
                    style={{
                      backgroundColor: color,
                      color: 'white',
                      textShadow: '0 1px 2px rgba(0,0,0,0.5)'
                    }}
                    title={`${r.facilities.length} stops`}
                  >
                    Day {r.day}
                  </button>
                );
              })}
              {(() => {
                const newDayNumber = bulkNewDayNumber;
                const color = getRouteDayColor(newDayNumber);
                const isSelected = effectiveBulkTargetDay === newDayNumber;
                return (
                  <button
                    type="button"
                    onClick={() => setBulkTargetDay(newDayNumber)}
                    className={`px-3 py-2 rounded-md text-sm font-semibold transition-all border-2 border-dashed ${isSelected ? 'ring-2 ring-offset-2 ring-gray-800 scale-105 border-gray-800' : 'hover:scale-105 border-gray-400'
                      }`}
                    style={{
                      backgroundColor: isSelected ? color : 'white',
                      color: isSelected ? 'white' : color,
                      textShadow: isSelected ? '0 1px 2px rgba(0,0,0,0.5)' : 'none'
                    }}
                    title="Create new day"
                  >
                    + Day {newDayNumber}
                  </button>
                );
              })()}
            </div>
            <button
              type="button"
              onClick={() => void handleBulkReassign()}
              disabled={effectiveBulkTargetDay === null || isRouteEditing || isBulkApplying}
              title={isRouteEditing ? 'Your last route change is still saving' : effectiveBulkTargetDay === null ? 'Pick a day' : undefined}
              className="ml-4 min-h-11 px-4 py-1.5 bg-gray-500 text-white rounded-md hover:bg-gray-600 transition-colors text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-gray-500"
            >
              {isBulkApplying ? 'Applying…' : 'Apply'}
            </button>
            <button
              onClick={handleClearSelection}
              className="min-h-11 px-4 py-1.5 bg-gray-300 text-gray-700 rounded-md hover:bg-gray-400 transition-colors text-sm dark:bg-gray-600 dark:text-gray-100 dark:hover:bg-gray-500"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      <div
        ref={mapWrapperRef}
        className={isFullScreen ? "w-full flex-1 relative min-h-0" : `relative h-96 w-full rounded-b-lg transition-shadow duration-300 xl:h-[28rem] ${isMapActive ? 'ring-2 ring-blue-400/60 dark:ring-blue-500/50 animate-[map-pulse_2s_ease-in-out_infinite]' : ''}`}
        style={{
          position: 'relative',
          zIndex: 0,
          paddingTop: '0'
        }}
      >
        {/* IMPORTANT: Keep className on mapContainerRef 100% static so React never
            overwrites the imperative `.leaflet-container` classes Leaflet adds on mount. */}
        <div
          ref={mapContainerRef}
          className="w-full h-full"
          style={{ position: 'relative', zIndex: 0 }}
        />

        {/* Floating Base Layer Switcher Pill */}
        <div
          role="group"
          aria-label="Base map layer"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          className={`${
            isFullScreen
              // Phones: sit above the bottom button row (exit, drive mode,
              // Find me), which otherwise covers Street/Topo at 320-390px.
              ? 'absolute bottom-24 left-16 z-[515] max-sm:bottom-[calc(9rem+env(safe-area-inset-bottom))] max-sm:left-[calc(1rem+env(safe-area-inset-left))]'
              : 'absolute bottom-3 left-2.5 z-[515]'
          } inline-flex items-center rounded-lg border border-gray-300/90 bg-white/95 p-0.5 shadow-lg backdrop-blur-md dark:border-gray-600 dark:bg-gray-900/95`}
        >
          {(
            [
              { id: 'satellite', label: 'Satellite' },
              { id: 'street', label: 'Street' },
              { id: 'topo', label: 'Topo' },
            ] as const
          ).map(layer => {
            const active = baseMapLayer === layer.id;
            return (
              <button
                key={layer.id}
                type="button"
                aria-pressed={active}
                onClick={() => handleBaseMapLayerChange(layer.id)}
                className={`min-h-8 max-sm:min-h-10 rounded-md px-2.5 text-[11px] font-semibold transition-colors ${
                  active
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-800'
                }`}
              >
                {layer.label}
              </button>
            );
          })}
        </div>

        {/* Exit Facility-Focused Mode Button */}
        {focusedGroup && focusedUnitId !== null && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              exitFacilityFocus();
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            className={`absolute ${
              isFilterPanelOpen ? 'left-16 sm:left-[352px]' : 'left-16'
            } top-3 z-[526] rounded-lg border border-gray-300 bg-white/95 px-3 py-1.5 text-xs font-bold text-gray-900 shadow-lg hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-900/95 dark:text-white dark:hover:bg-gray-800 transition-all`}
          >
            Exit Facility-Focused Mode
          </button>
        )}

        {/* Sub-facility pad pin placement banner */}
        {placingPinTarget && (
          <div
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            className="absolute left-1/2 top-3 z-[528] flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-xl border border-amber-300 bg-amber-50/95 px-3 py-2 text-xs font-semibold text-amber-950 shadow-lg backdrop-blur-md dark:border-amber-700 dark:bg-amber-950/95 dark:text-amber-100"
          >
            <span className="truncate">
              Click on the pad to place pin
            </span>
            <button
              type="button"
              onClick={() => setPlacingPinTarget(null)}
              className="shrink-0 rounded-md bg-amber-200/80 px-2 py-0.5 text-[11px] font-bold text-amber-950 hover:bg-amber-300 dark:bg-amber-800 dark:text-amber-100"
            >
              Cancel
            </button>
          </div>
        )}

        {/* Map Compliance Filter Panel */}
        <MapFilterPanel
          isOpen={isFilterPanelOpen}
          onToggleOpen={() => setIsFilterPanelOpen(prev => !prev)}
          filter={mapFilter}
          onChange={handleMapFilterChange}
          effectiveKind={effectiveKind}
          canAccessLdar={canAccessLdarMode}
          hasActiveRoute={hasActiveRoute}
          focusedLabel={focusedGroup ? focusedGroup.primaryFacility.name : null}
          bucketCounts={bucketCounts}
          regionOptions={regionOptions}
          filteredFacilitiesCount={visibleMappedFacilities.length}
          totalMappedFacilitiesCount={mappedEligibleFacilities.length}
          isFullScreen={isFullScreen}
          toggleContainer={filterControlContainer}
          routeableFilteredCount={routeableFilteredIds.length}
          routeActionsDisabled={isRouteEditing || isAddingFiltered}
          onRouteFilteredFacilities={
            onAddFacilitiesToRoute || onAddFacilityToRoute
              ? async () => {
                  if (isRouteEditing || isAddingFiltered) return;
                  // Only facilities not already on the plan: re-sending routed
                  // stops would rebuild the route for nothing.
                  const ids = routeableFilteredIds;
                  if (ids.length === 0) {
                    setAssignSuccessMsg('Filtered facilities are already on this route');
                    setTimeout(() => setAssignSuccessMsg(null), 3000);
                    return;
                  }
                  setIsAddingFiltered(true);
                  try {
                    if (onAddFacilitiesToRoute) {
                      let saved = false;
                      try {
                        saved = (await onAddFacilitiesToRoute(ids)) === true;
                      } catch (err) {
                        console.error('[RouteMap] Failed to add filtered facilities:', err);
                      }
                      if (saved) {
                        setRecentlyAssignedIds(prev => {
                          const next = new Set(prev);
                          ids.forEach(id => next.add(id));
                          return next;
                        });
                        setAssignSuccessMsg(
                          `Added ${ids.length} filtered facilit${ids.length === 1 ? 'y' : 'ies'} to route`,
                        );
                      } else {
                        setAssignSuccessMsg('Failed to add facilities to route');
                      }
                      setTimeout(() => setAssignSuccessMsg(null), 3000);
                    } else if (onAddFacilityToRoute) {
                      const addedIds: string[] = [];
                      for (const id of ids) {
                        const ok = await onAddFacilityToRoute(id);
                        if (ok) addedIds.push(id);
                      }
                      setRecentlyAssignedIds(prev => {
                        const next = new Set(prev);
                        addedIds.forEach(id => next.add(id));
                        return next;
                      });
                      setAssignSuccessMsg(
                        addedIds.length > 0
                          ? `Added ${addedIds.length} filtered facilit${addedIds.length === 1 ? 'y' : 'ies'} to route`
                          : 'Failed to add facilities to route',
                      );
                      setTimeout(() => setAssignSuccessMsg(null), 3000);
                    }
                  } finally {
                    setIsAddingFiltered(false);
                  }
                }
              : undefined
          }
        />

        {/* Invalid / Missing / Swapped Coordinates Banner */}
        {!focusedGroup && (
          <MapInvalidCoordsBanner
            items={invalidCoordItems}
            onSaveCoordinates={handleSaveFacilityCoordinates}
            onOpenFacility={openFacilityModal}
          />
        )}

        {/* Facility & Sub-Facility Location Drawer */}
        <MapLocationDrawer
          group={focusedGroup}
          selectedUnitId={focusedUnitId}
          onSelectUnit={(unitId) => {
            if (!focusedGroup) return;
            if (unitId === null) {
              setFocusedUnitId(null);
              setPlacingPinTarget(null);
            } else {
              focusLocationGroup(focusedGroup, unitId, true);
            }
          }}
          onClose={exitFacilityFocus}
          effectiveKind={effectiveKind}
          canAccessLdar={canAccessLdarMode}
          filter={mapFilter}
          leaksByFacilityId={leaksByFacilityId}
          routeDayByFacilityId={routeDayByFacilityId}
          availableRouteDays={availableRouteDays}
          nextRouteDayNumber={nextRouteDayNumber}
          isRouteEditing={isRouteEditing}
          onReassignToDay={
            onReassignFacility
              ? async (facId, fromDay, routeFacIdx, toDay) => {
                  if (isRouteEditingRef.current) return false;
                  let saved = false;
                  try {
                    saved = (await onReassignFacility(routeFacIdx, fromDay, toDay, facId)) === true;
                  } catch (err) {
                    console.error('[RouteMap] Failed to move stop:', err);
                  }
                  setAssignSuccessMsg(saved ? `Moved to Day ${toDay}` : 'Failed to move stop to another day');
                  setTimeout(() => setAssignSuccessMsg(null), 3000);
                  return saved;
                }
              : undefined
          }
          placingPinForSubFacilityId={placingPinTarget?.subFacilityId ?? null}
          onStartPlaceSubFacilityPin={(parentFacility, subFacilityId) => {
            setPlacingPinTarget({ parentFacility, subFacilityId });
          }}
          onCancelPlaceSubFacilityPin={() => setPlacingPinTarget(null)}
          onOpenFullDetails={(fac, tab) => {
            if (effectiveKind === 'ldar' && canAccessLdarMode) {
              const validTab: LdarDetailTab | undefined =
                tab === 'schedule' ||
                tab === 'surveys' ||
                tab === 'leaks' ||
                tab === 'site_plan' ||
                tab === 'inventory'
                  ? tab
                  : undefined;
              setLdarDetailInitialTab(validTab);
              setLdarDetailFacility(fac);
            } else if (effectiveKind === 'spcc_plan') {
              setSpccPlanDetailFacility(fac);
            } else {
              const validFacTab =
                tab === 'general' ||
                tab === 'inspections' ||
                tab === 'documents' ||
                tab === 'spcc' ||
                tab === 'ldar'
                  ? tab
                  : null;
              setForcedTab(validFacTab);
              setSurveyFacility(fac);
            }
          }}
          inspectionSummaryFor={(facilityId) => {
            const facInspections = inspectionsByFacilityId.get(facilityId) || [];
            return {
              hasDraft: facInspections.some(i => i.status === 'draft'),
              count: facInspections.length,
            };
          }}
          onViewInspectionHistory={(fac) => setInspectionsListFacility(fac)}
          onLogSurveyOrInspect={(fac, subName) => {
            if (effectiveKind === 'ldar' && canAccessLdarMode) {
              setLdarSurveySubFacilityName(subName ?? null);
              setLdarSurveyFacility(fac);
            } else if (effectiveKind === 'spcc_plan') {
              setSpccPlanDetailFacility(fac);
            } else if (effectiveKind === 'spcc_inspection') {
              const facInspections = inspectionsByFacilityId.get(fac.id) || [];
              const draft = facInspections.find(i => i.status === 'draft') || null;
              openInspectionForm(fac, { initialDraft: draft });
            } else {
              const facInspections = inspectionsByFacilityId.get(fac.id) || [];
              if (facInspections.length > 0) {
                setInspectionsListFacility(fac);
              } else {
                setSurveyFacility(fac);
              }
            }
          }}
          onLogNewLeak={(fac, subName) => {
            setLdarLeakModalState({
              facility: fac,
              existingLeak: null,
              initialSubFacilityName: subName ?? null,
              initialSection: 'details',
            });
          }}
          onOpenLeakItem={(fac, leakId) => {
            const facLeaks = leaksByFacilityId.get(fac.id) || [];
            const leak = facLeaks.find(l => l.id === leakId);
            if (leak) {
              setLdarLeakModalState({
                facility: fac,
                existingLeak: leak,
                initialSection: leak.status === 'pending_confirmation' ? 'confirm' : 'repair',
              });
            }
          }}
          onNavigate={(lat, lng, name) => {
            setNavigationTarget({ latitude: lat, longitude: lng, name });
          }}
          onAddToRoute={
            onAddFacilityToRoute
              ? async (facId) => {
                  if (isRouteEditingRef.current) return;
                  const ok = await onAddFacilityToRoute(facId);
                  if (ok) {
                    setRecentlyAssignedIds(prev => new Set(prev).add(facId));
                    setAssignSuccessMsg('Added facility to the route');
                    setTimeout(() => setAssignSuccessMsg(null), 3000);
                  } else {
                    setAssignSuccessMsg('Failed to add facility to route');
                    setTimeout(() => setAssignSuccessMsg(null), 3000);
                  }
                }
              : undefined
          }
        />

        {mapNotice && (
          <div
            role="status"
            className="absolute left-1/2 top-3 z-[500] flex w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-lg bg-gray-900/90 px-3 py-2 text-xs font-medium text-white shadow-lg"
          >
            <span>{mapNotice.text}</span>
            {mapNotice.showVisibilityLink && onToggleHideCompleted && (
              <button
                type="button"
                onClick={() => {
                  setMapNotice(null);
                  onToggleHideCompleted();
                }}
                className="min-h-8 shrink-0 rounded-md bg-white/15 px-2 font-semibold hover:bg-white/25"
              >
                Visibility
              </button>
            )}
          </div>
        )}
        {!isFullScreen && onEnterFullscreen && (
          <button
            type="button"
            onClick={onEnterFullscreen}
            className="absolute bottom-8 right-3 z-[500] flex h-11 w-11 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 shadow-md transition-colors hover:border-blue-500 hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:text-white"
            title="Open full screen map"
            aria-label="Open full screen map"
          >
            <Maximize2 className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
      </div>

      {frameControlContainer && createPortal(
        <div className="flex flex-col overflow-hidden rounded-lg border border-gray-300 bg-white shadow-md dark:border-gray-600 dark:bg-gray-800">
          <button
            type="button"
            onClick={() => frameMap('facilities')}
            disabled={!frameCoverage.hasFacilities}
            aria-label="Show facilities"
            aria-pressed={frameCoverage.facilities}
            title="Center and fit the facilities shown on this map"
            className={`flex h-11 w-11 items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:opacity-40 ${frameCoverage.facilities ? 'bg-blue-600 text-white hover:bg-blue-700' : 'text-gray-700 hover:text-blue-600 dark:text-white'}`}
          >
            <Building2 className="h-5 w-5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => frameMap(frameCoverage.homeOverview ? 'home' : 'overview')}
            disabled={!frameCoverage.hasHome}
            aria-label="Show home base"
            aria-pressed={frameCoverage.home}
            title={frameCoverage.homeOverview ? 'Zoom in to home base' : 'Show home base and facilities. Click again to zoom in to home base.'}
            className={`flex h-11 w-11 items-center justify-center border-t border-gray-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:opacity-40 dark:border-gray-600 ${frameCoverage.home ? 'bg-blue-600 text-white hover:bg-blue-700' : 'text-gray-700 hover:text-blue-600 dark:text-white'}`}
          >
            <Home className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>, frameControlContainer,
      )}

      {navigationTarget && settings && (
        <NavigationPopup
          latitude={navigationTarget.latitude}
          longitude={navigationTarget.longitude}
          facilityName={navigationTarget.name}
          mapPreference={settings.map_preference}
          includeGoogleEarth={settings.include_google_earth}
          onClose={() => setNavigationTarget(null)}
          onShowOnMap={onShowOnMap ? () => {
            onShowOnMap(navigationTarget.latitude, navigationTarget.longitude);
          } : undefined}
        />
      )}

      {surveyFacility && userId && (
        <FacilityDetailModal
          key={`facility-modal-${surveyFacility.id}`}
          facility={surveyFacility}
          userId={userId}
          teamNumber={teamNumber}
          accountId={accountId}
          initialTab={forcedTab || (effectiveKind === 'spcc_inspection' ? 'inspections' : effectiveKind === 'spcc_plan' ? 'spcc' : 'general')}
          onClose={() => {
            setSurveyFacility(null);
            setForcedTab(null);
          }}
          onInspectionCompleted={() => {
            // Reload facilities and inspection data to update markers
            if (onFacilitiesChange) {
              onFacilitiesChange();
            }
          }}
          onInspectionRouteStopCompleted={onInspectionRouteStopCompleted}
          onLdarRouteStopCompleted={onLdarRouteStopCompleted}
          onManualInspectionCompletion={onManualInspectionCompletion}
          onShowOnMap={onShowOnMap ? (latitude, longitude) => {
            setSurveyFacility(null);
            setForcedTab(null);
            onShowOnMap(latitude, longitude);
          } : undefined}
          onInspectionFormActiveChange={onInspectionFormActiveChange}
          onEdit={onEditFacility ? () => onEditFacility(surveyFacility) : undefined}
          facilities={facilities}
          allInspections={inspections}
          onViewNearbyFacility={(facility) => {
            setSurveyFacility(facility);
          }}
        />
      )}

      {inspectionFormState && userId && (
        <ModalPortal>
          <InspectionForm
            facility={inspectionFormState.facility}
            userId={userId}
            teamNumber={teamNumber}
            accountId={accountId}
            initialDraft={inspectionFormState.initialDraft || null}
            clonedResponses={inspectionFormState.clonedResponses}
            completedAt={newestCompletedAt(inspections || [], inspectionFormState.facility.id)}
            onClose={() => setInspectionFormState(null)}
            onSaved={() => {
              setInspectionFormState(null);
              onFacilitiesChange?.();
            }}
            onInspectionCompletedWithFacility={async (facility, inspectionId) => {
              await onInspectionRouteStopCompleted?.(facility.id, 'inspection', inspectionId);
            }}
          />
        </ModalPortal>
      )}

      {spccPlanDetailFacility && (
        <SPCCPlanDetailModal
          facility={spccPlanDetailFacility}
          onClose={() => setSpccPlanDetailFacility(null)}
          onFacilitiesChange={() => {
            if (onFacilitiesChange) onFacilitiesChange();
          }}
          onViewInspectionDetails={() => {
            setForcedTab('inspections');
            setSurveyFacility(spccPlanDetailFacility);
          }}
          onViewFacilityDetails={() => {
            setForcedTab('general');
            setSurveyFacility(spccPlanDetailFacility);
          }}
        />
      )}

      {canAccessLdarMode && ldarDetailFacility && accountId && userId && (
        <LDARFacilityDetailModal
          facility={facilitiesById.get(ldarDetailFacility.id) || ldarDetailFacility}
          accountId={accountId}
          userId={userId}
          initialTab={ldarDetailInitialTab}
          onClose={() => {
            setLdarDetailFacility(null);
            setLdarDetailInitialTab(undefined);
          }}
          onFacilityUpdated={(patch) => {
            if (patch) onFacilityPatch?.(ldarDetailFacility.id, patch);
            setLocalLdarRefreshSeq(seq => seq + 1);
            onFacilitiesChange?.();
          }}
          onLdarSurveyCompleted={(facId, survId) => {
            void onLdarRouteStopCompleted?.(facId, survId);
          }}
          onOpenGeneralFacilityModal={(fac) => {
            setForcedTab('general');
            setSurveyFacility(fac);
          }}
        />
      )}

      {canAccessLdarMode && ldarSurveyFacility && accountId && userId && (
        <LDARSurveyModal
          isOpen={true}
          onClose={() => {
            setLdarSurveyFacility(null);
            setLdarSurveySubFacilityName(null);
          }}
          accountId={accountId}
          userId={userId}
          facility={facilitiesById.get(ldarSurveyFacility.id) || ldarSurveyFacility}
          initialSubFacilityName={ldarSurveySubFacilityName}
          onSaved={async (savedSurvey, patch) => {
            if (patch) onFacilityPatch?.(ldarSurveyFacility.id, patch);
            if (savedSurvey.status === 'completed') {
              await onLdarRouteStopCompleted?.(ldarSurveyFacility.id, savedSurvey.id);
            }
            setLocalLdarRefreshSeq(seq => seq + 1);
            onFacilitiesChange?.();
          }}
        />
      )}

      {canAccessLdarMode && ldarLeakModalState && accountId && userId && (
        <LDARLeakModal
          isOpen={true}
          onClose={() => setLdarLeakModalState(null)}
          accountId={accountId}
          userId={userId}
          facility={facilitiesById.get(ldarLeakModalState.facility.id) || ldarLeakModalState.facility}
          facilities={facilities}
          existingLeak={ldarLeakModalState.existingLeak || null}
          initialSubFacilityName={ldarLeakModalState.initialSubFacilityName || null}
          initialSection={ldarLeakModalState.initialSection || 'details'}
          onSaved={(savedLeak) => {
            setAccountLeaks(prev => {
              const idx = prev.findIndex(l => l.id === savedLeak.id);
              const next =
                idx >= 0
                  ? prev.map(l => (l.id === savedLeak.id ? savedLeak : l))
                  : [savedLeak, ...prev];
              void cacheAccountLdarLeaks(accountId, next);
              return next;
            });
            setLdarLeakModalState(null);
            onFacilitiesChange?.();
          }}
          onDeleted={(leakId) => {
            setAccountLeaks(prev => {
              const next = prev.filter(l => l.id !== leakId);
              void cacheAccountLdarLeaks(accountId, next);
              return next;
            });
            setLdarLeakModalState(null);
            onFacilitiesChange?.();
          }}
        />
      )}

      {/* Inspection History List Modal */}
      {inspectionsListFacility && userId && (
        <FacilityInspectionsManager
          facility={inspectionsListFacility}
          userId={userId}
          userRole="user"
          onClose={() => setInspectionsListFacility(null)}
          onInspectionUpdated={() => {
            if (onFacilitiesChange) {
              onFacilitiesChange();
            }
          }}
          onCloneInspection={(inspection) => {
            openInspectionForm(inspectionsListFacility, {
              clonedResponses: inspection.responses,
            });
          }}
          onEditDraft={(inspection) => {
            openInspectionForm(inspectionsListFacility, { initialDraft: inspection });
          }}
          onAddNewInspection={() => {
            openInspectionForm(inspectionsListFacility);
          }}
        />
      )}

      {showAddFacilityModal && (
        <ModalPortal>
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[10000] p-4">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-md w-full p-6 border border-gray-200 dark:border-gray-700">
            <h3 className="text-lg font-semibold text-gray-800 dark:text-white mb-4">Add Facility at Current Location</h3>

            {addFacilityError && (
              <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md text-red-700 dark:text-red-300 text-sm">
                {addFacilityError}
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
                  Facility Name *
                </label>
                <input
                  type="text"
                  value={newFacilityName}
                  onChange={(e) => setNewFacilityName(e.target.value)}
                  placeholder="Enter facility name"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
                  Latitude *
                </label>
                <input
                  type="text"
                  value={newFacilityLat}
                  onChange={(e) => setNewFacilityLat(e.target.value)}
                  placeholder="Enter latitude"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
                  Longitude *
                </label>
                <input
                  type="text"
                  value={newFacilityLng}
                  onChange={(e) => setNewFacilityLng(e.target.value)}
                  placeholder="Enter longitude"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>

              <div className="text-sm text-gray-500 dark:text-gray-400">
                Default visit duration: 30 minutes
              </div>
            </div>

            <div className="flex gap-3 mt-6">
              <button
                onClick={() => {
                  setShowAddFacilityModal(false);
                  setAddFacilityError(null);
                }}
                className="flex-1 px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-md hover:bg-gray-300 dark:hover:bg-gray-600 transition-colors font-medium"
              >
                Cancel
              </button>
              <button
                onClick={handleAddFacility}
                className="flex-1 px-4 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 transition-colors font-medium"
              >
                Add Facility
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {contextMenu && (
        <>
          <ModalPortal>
          <div
            ref={contextMenuRef}
            className="fixed bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-300 dark:border-gray-600 z-[1300]"
            style={{
              // Measured, then placed on screen (see placeAnchoredPopover);
              // hidden for the one frame before that.
              left: `${contextMenuPlacement?.left ?? 0}px`,
              top: `${contextMenuPlacement?.top ?? 0}px`,
              visibility: contextMenuPlacement ? 'visible' : 'hidden',
              minWidth: '240px',
              maxWidth: 'min(280px, calc(100vw - 16px))',
              pointerEvents: 'auto'
            }}
          >
            {/* Arrow pointing at the marker: below the menu, or above it when flipped */}
            <div
              className={`absolute w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent ${contextMenuPlacement?.below
                ? 'border-b-[10px] border-b-gray-50 dark:border-b-gray-800'
                : 'border-t-[10px] border-t-white dark:border-t-gray-800'}`}
              style={{
                left: `calc(50% + ${contextMenuPlacement?.arrowOffset ?? 0}px)`,
                transform: 'translateX(-50%)',
                ...(contextMenuPlacement?.below ? { top: '-10px' } : { bottom: '-10px' }),
                filter: 'drop-shadow(0 2px 1px rgba(0,0,0,0.1))'
              }}
            />

            {/* Header */}
            <div className="rounded-t-xl px-4 py-3 bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-800 dark:to-gray-900 border-b border-gray-200 dark:border-gray-700">
              <p className="font-semibold text-gray-900 dark:text-white text-base leading-tight">{contextMenu.facility.name}</p>
              <p className="text-xs text-gray-600 dark:text-gray-400 mt-1.5 font-mono">
                {(() => {
                  const c = getCoords(contextMenu.facility);
                  return c ? `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}` : 'No Coordinates';
                })()}
              </p>
              {contextMenu.facility.has_gate_lock && (
                <div className="mt-1.5">
                  <GateCodeBadge
                    hasGateLock={contextMenu.facility.has_gate_lock}
                    gateCode={contextMenu.facility.gate_code}
                  />
                </div>
              )}
            </div>

            {/* Actions */}
            <div className="py-1">
              {contextMenu.facility.day_assignment === -2 ? (
                <button
                  type="button"
                  onClick={() => void handleRestoreFacility(contextMenu.facility)}
                  disabled={isRouteEditing || contextMenuBusy}
                  title={isRouteEditing ? 'Your last route change is still saving' : undefined}
                  className="w-full flex items-center gap-3 px-4 py-3 hover:bg-blue-50 dark:hover:bg-blue-900/30 active:bg-blue-100 transition-colors text-left touch-manipulation disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900/50">
                    <CheckCircle className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  </div>
                  <span className="text-gray-900 dark:text-white font-medium">Restore to Route</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleRemoveFacility(contextMenu.facility)}
                  disabled={isRouteEditing || contextMenuBusy}
                  title={isRouteEditing ? 'Your last route change is still saving' : undefined}
                  className="w-full flex items-center gap-3 px-4 py-3 hover:bg-red-50 dark:hover:bg-red-900/30 active:bg-red-100 transition-colors text-left touch-manipulation disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded-full bg-red-100 dark:bg-red-900/50">
                    <X className="w-5 h-5 text-red-600 dark:text-red-400" />
                  </div>
                  <span className="text-gray-900 dark:text-white font-medium">Remove from Route</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setContextMenu(null)}
                className="w-full flex items-center gap-3 rounded-b-xl px-4 py-3 hover:bg-gray-100 dark:hover:bg-gray-700 active:bg-gray-200 transition-colors text-left border-t border-gray-200 dark:border-gray-700 touch-manipulation"
              >
                <div className="w-8 h-8 flex items-center justify-center">
                  <X className="w-4 h-4 text-gray-500 dark:text-gray-400" />
                </div>
                <span className="text-gray-700 dark:text-gray-200 font-medium">Cancel</span>
              </button>
            </div>
          </div>
          </ModalPortal>
        </>
      )}

      {isFullScreen && (
        <>
          {/* One exit button only: bottom-left normally; in the bottom-right
              row on short landscape phones, where the top-left control stack
              reaches down to the bottom-left corner. */}
          {!isShortLandscape && (
            <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] left-[calc(1rem+env(safe-area-inset-left))] z-[1000]">
              {exitFullscreenButton}
            </div>
          )}

          {(isLocating || locationTracking || locationError) && (
            <div className="fixed bottom-[calc(9rem+env(safe-area-inset-bottom))] max-sm:bottom-[calc(12rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-[1000] max-w-[calc(100vw-2rem)] rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 shadow-lg dark:border-gray-600 dark:bg-gray-800 dark:text-white sm:max-w-sm">
              {locationError ? (
                <>
                  <p role="alert">{locationError}</p>
                  <button type="button" onClick={() => navigationMode ? void toggleNavigationMode() : goToCurrentLocation()} className="mt-1 min-h-11 rounded px-2 font-semibold text-blue-700 dark:text-blue-300">{navigationMode ? 'Stop drive mode' : 'Retry location'}</button>
                </>
              ) : (
                <div className="flex flex-wrap items-center gap-x-3">
                  <span role="status">{isLocating ? 'Finding your location…' : followPaused ? 'Paused while you move the map' : 'Following your location'}</span>
                  {!navigationMode && <button type="button" onClick={stopLocationTracking} className="min-h-11 rounded px-2 font-semibold text-blue-700 dark:text-blue-300">{isLocating ? 'Cancel locating' : 'Stop following'}</button>}
                </div>
              )}
            </div>
          )}

          <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-[1000] flex items-center gap-2">
            {isShortLandscape && exitFullscreenButton}
            <button
              type="button"
              onClick={() => void toggleNavigationMode()}
              disabled={isTogglingNavMode || !mapReady}
              aria-label={navigationMode ? 'Turn off drive mode' : 'Turn on drive mode'}
              aria-pressed={navigationMode}
              className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border p-2 shadow-lg transition-colors disabled:cursor-wait disabled:opacity-70 ${navigationMode
                ? 'border-green-600 bg-green-600 text-white hover:bg-green-700'
                : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:hover:bg-gray-700'
                }`}
              title={navigationMode ? 'Turn off drive mode' : 'Turn on drive mode'}
            >
              <Car className="h-5 w-5" />
            </button>

            {!navigationMode && (
              <button
                type="button"
                onClick={toggleFollow}
                disabled={isLocating || !mapReady}
                aria-label={followButtonLabel}
                aria-busy={isLocating}
                aria-pressed={locationTracking}
                className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border-2 px-3 py-2 shadow-lg transition-colors disabled:cursor-wait disabled:opacity-70 ${!locationTracking
                  ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700'
                  : followPaused
                    // Following, but you've moved the map: outlined = "tap to come back".
                    ? 'border-green-600 bg-white text-green-700 hover:bg-green-50 dark:bg-gray-800 dark:text-green-400 dark:hover:bg-gray-700'
                    : 'border-green-600 bg-green-600 text-white hover:bg-green-700'
                  }`}
                title={followButtonLabel}
              >
                <Crosshair aria-hidden="true" className={`h-5 w-5 ${isLocating ? 'motion-safe:animate-pulse' : ''}`} />
                <span className="text-sm font-medium">{isLocating ? 'Finding you…' : !locationTracking ? 'Find me' : followPaused ? 'Back to me' : 'Following'}</span>
              </button>
            )}
          </div>
        </>
      )}

      {navigationMode && nextFacility && (
        <div className="fixed left-[calc(1rem+env(safe-area-inset-left))] right-[calc(1rem+env(safe-area-inset-right))] top-[calc(8.25rem+env(safe-area-inset-top))] z-[1000] overflow-hidden rounded-lg border-2 border-blue-500 bg-white shadow-xl dark:bg-gray-800 sm:left-auto sm:w-80 sm:max-w-xs">
          <button
            onClick={() => {
              // Pan map to next facility
              if (mapRef.current) {
                const fullFacility = findCurrentFacilityForRouteStop(
                  nextFacility.facility,
                  facilitiesById,
                  facilities,
                );
                const currentCoords = fullFacility ? getCoords(fullFacility) : null;
                mapRef.current.setView(
                  [
                    currentCoords?.lat ?? nextFacility.facility.latitude,
                    currentCoords?.lng ?? nextFacility.facility.longitude,
                  ],
                  16,
                  { animate: true, duration: 1 }
                );

                if (fullFacility) {
                  // Open facility detail modal after a short delay
                  setTimeout(() => {
                    openFacilityModal(fullFacility);
                  }, 800);
                }
              }
            }}
            className="w-full p-3 text-left hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
          >
            <div className="flex items-center gap-2 mb-1">
              <Navigation className="w-5 h-5 text-blue-600 dark:text-blue-400 flex-shrink-0" />
              <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wide">Next Stop</span>
            </div>
            <div className="font-semibold text-gray-900 dark:text-white text-sm mb-1 line-clamp-2">
              {nextFacility.facility.name}
            </div>
            <div className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
              <MapPin className="w-3 h-3" />
              <span>{nextFacility.distance.toFixed(1)} mi away</span>
            </div>
          </button>
        </div>
      )}

      <SpeedDisplay
        speed={gpsSpeed}
        speedUnit={settings?.speed_unit || 'mph'}
        estimatedSpeedLimit={estimatedSpeedLimit}
        isNavigationMode={navigationMode}
      />
    </div>
  );
}
