import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import ModalPortal from './ModalPortal';
import { createPortal } from 'react-dom';
import L from 'leaflet';
import 'leaflet-rotate';
import { Square, Route, RefreshCw, Navigation, MapPin, Search, X, Menu, Building2, Navigation2, UserCog, CheckCircle, CheckSquare, Maximize2, Car, Crosshair, Home, SlidersHorizontal, Layers, ListFilter } from 'lucide-react';
import { OptimizationResult } from '../services/routeOptimizer';
import { HomeBase, supabase, UserSettings, Inspection, Facility, PlanRouteRunStop, RouteStatusScope } from '../lib/supabase';
import { getRouteGeometry } from '../services/osrm';
import { formatTimeTo12Hour } from '../utils/timeFormat';
import { getSunTimes, minutesTo12Hour } from '../utils/sunset';
import { getNewestCompletedInspection, isFacilityInspectionCurrent, isInspectionValid } from '../utils/inspectionUtils';
import { getRouteStatusRenderModel } from '../utils/routeStatus';
import { getSPCCPlanStatus, isRecertificationActive } from '../utils/spccStatus';
import { formatDate, nowInAccountTimeZone } from '../utils/dateUtils';
import NavigationPopup from './NavigationPopup';
import SearchInput from './SearchInput';
import FacilityDetailModal from './FacilityDetailModal';
import SPCCPlanDetailModal from './SPCCPlanDetailModal';
import LDARFacilityDetailModal from './LDARFacilityDetailModal';
import LDARSurveyModal from './LDARSurveyModal';
import FacilityInspectionsManager from './FacilityInspectionsManager';
import InspectionForm from './InspectionForm';
import SpeedDisplay from './SpeedDisplay';
import { getCoords } from '../utils/coordinates';
import { canUserAccessLdarMode, facilityNeedsLdarAttention, getFacilityLdarCompliance, LDAR_FREQUENCY_LABELS } from '../utils/ldar';
import { useAuth } from '../contexts/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { requestMapLocation } from '../utils/mapLocation';
import {
  enqueueFacilityCreate,
  enqueueFacilityPatch,
  generateOfflineUuid,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';

interface RouteMapProps {
  result: OptimizationResult | null;
  homeBase: HomeBase | null;
  nextRouteDayNumber?: number;
  selectedDay?: number | null;
  onReassignFacility?: (facilityIndex: number, fromDay: number, toDay: number) => void;
  onBulkReassignFacilities?: (facilityKeys: string[], toDay: number) => void;
  onRemoveFacilityFromRoute?: (facilityIndex: number, fromDay: number) => boolean | Promise<boolean>;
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

const COLORS = [
  '#3B82F6', // Blue
  '#EF4444', // Red
  '#10B981', // Green
  '#F59E0B', // Amber
  '#EC4899', // Pink
  '#14B8A6', // Teal
  '#F97316', // Orange
  '#06B6D4', // Cyan
  '#84CC16', // Lime
  '#F43F5E', // Rose
  '#0EA5E9', // Sky Blue
  '#22C55E', // Bright Green
  '#EAB308', // Yellow
  '#D946EF', // Fuchsia (light purple acceptable)
  '#FB923C', // Light Orange
  '#2DD4BF', // Bright Teal
  '#4ADE80', // Light Green
  '#FBBF24', // Light Yellow
  '#F472B6', // Light Pink
  '#38BDF8', // Light Sky Blue
  '#A3E635', // Bright Lime
  '#DC2626', // Dark Red
  '#059669', // Dark Green
  '#EA580C', // Dark Orange
];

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

export default function RouteMap({ result, homeBase, nextRouteDayNumber, selectedDay = null, onReassignFacility, onBulkReassignFacilities, onRemoveFacilityFromRoute, isFullScreen = false, onUpdateRoute, accountId, settings, inspections = [], completedVisibility = { hideAllCompleted: false, hideInternallyCompleted: false, hideValidPlans: false, hideExpiringPlans: false, hideExternallyCompleted: false, hideCurrentLdar: false }, facilities = [], userId, teamNumber = 1, onFacilitiesChange, onFacilityPatch, onAddFacilityToRoute, onShowOnMap, targetCoords, onNavigateToView, onToggleHideCompleted, onToggleMarkerScope, onEnterFullscreen, onExitFullscreen, onClearTargetCoords, navigationMode: externalNavigationMode, onNavigationModeChange, onInspectionFormActiveChange, onInspectionRouteStopCompleted, onLdarRouteStopCompleted, onManualInspectionCompletion, triggerFitBounds, onEditFacility, locationTracking: externalLocationTracking, onLocationTrackingChange, surveyType = 'all', surveyTypeKind, showOnlyRouteFacilities = false, planRouteStopsByFacilityId, routeStatusStopsByScope, routeStatusRunInitialized, onPlanRouteStopChange, planRouteSavingFacilityId }: RouteMapProps) {
  const { user } = useAuth();
  const canAccessLdarMode = canUserAccessLdarMode(user?.email);
  const { isOnline } = useOnlineStatus();
  const rawEffectiveKind: 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom' =
    surveyTypeKind ??
    (surveyType === 'spcc_plan'
      ? 'spcc_plan'
      : surveyType === 'spcc_inspection'
        ? 'spcc_inspection'
        : surveyType === 'ldar'
          ? 'ldar'
          : 'all');
  const effectiveKind: 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom' =
    rawEffectiveKind === 'ldar' && !canAccessLdarMode ? 'all' : rawEffectiveKind;
  const mapRef = useRef<L.Map | null>(null);
  const homeBaseRef = useRef(homeBase);
  homeBaseRef.current = homeBase;
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapWrapperRef = useRef<HTMLDivElement>(null);
  const [isMapActive, setIsMapActive] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [userLocation, setUserLocation] = useState<L.LatLng | null>(null);
  const userLocationRef = useRef<L.LatLng | null>(null);
  const userMarkerRef = useRef<L.Marker | null>(null);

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
          const facilityInspections = inspections.filter(i => i.facility_id === f.id);
          return f.spcc_completion_type !== 'external' && isFacilityInspectionCurrent(f, facilityInspections);
        })
        .forEach(f => completed.add(f.id));
    }
    if (hideAllCompleted || hideExternallyCompleted) {
      facilities
        .filter(f => f.spcc_completion_type === 'external' && isFacilityInspectionCurrent(
          f, inspections.filter(i => i.facility_id === f.id),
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
  }, [facilities, inspections, completedVisibility, canAccessLdarMode]);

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
  const polylinesRef = useRef<Map<number, L.Polyline>>(new Map());
  const frameFacilityPointsRef = useRef<L.LatLng[]>([]);
  const homeOverviewRef = useRef(false);
  const [frameControlContainer, setFrameControlContainer] = useState<HTMLElement | null>(null);
  const [frameCoverage, setFrameCoverage] = useState({ facilities: false, home: false, hasFacilities: false, hasHome: false, homeOverview: false });
  const homeMarkerRef = useRef<L.Marker | null>(null);
  const initialLoadRef = useRef(true);
  const lastFitBoundsTriggerRef = useRef(triggerFitBounds);
  const savedMapViewRef = useRef<{ center: L.LatLng; zoom: number } | null>(null);
  const mapViewRestoreTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasFullScreenRef = useRef(isFullScreen);
  const justNavigatedRef = useRef(false);
  const [selectionMode, setSelectionMode] = useState(false);
  // Use stable facility identity for multi-select. Route indexes are local to
  // each rebuilt day and can repeat across days, which previously caused one
  // selected marker to move a different stop carrying the same index.
  const [selectedFacilities, setSelectedFacilities] = useState<Set<string>>(new Set());
  const [bulkTargetDay, setBulkTargetDay] = useState<number>(1);
  const [showRoadRoutes, setShowRoadRoutes] = useState(false);
  const [isLoadingRoutes, setIsLoadingRoutes] = useState(false);
  const [navigationTarget, setNavigationTarget] = useState<{ latitude: number; longitude: number; name: string } | null>(null);
  const [surveyFacility, setSurveyFacility] = useState<Facility | null>(null);
  const [spccPlanDetailFacility, setSpccPlanDetailFacility] = useState<Facility | null>(null);
  const [ldarDetailFacility, setLdarDetailFacility] = useState<Facility | null>(null);
  const [ldarSurveyFacility, setLdarSurveyFacility] = useState<Facility | null>(null);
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
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const surveyTypeKindRef = useRef(effectiveKind);
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [recentlyAssignedIds, setRecentlyAssignedIds] = useState<Set<string>>(new Set());
  const [assignSuccessMsg, setAssignSuccessMsg] = useState<string | null>(null);
  const [spiderfiedMarkers, setSpiderfiedMarkers] = useState<Map<string, L.Marker>>(new Map());
  const spiderfyLinesRef = useRef<L.Polyline[]>([]);
  const spiderfyBackdropRef = useRef<L.Layer | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const fullscreenMenuRef = useRef<HTMLDivElement>(null);
  const fullscreenMenuButtonRef = useRef<HTMLButtonElement>(null);

  const [internalNavigationMode, setInternalNavigationMode] = useState(false);
  const navigationMode = externalNavigationMode !== undefined ? externalNavigationMode : internalNavigationMode;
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

  // Auto-focus search input when opened
  useEffect(() => {
    if (showSearch && searchInputRef.current) {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 100);
    }
  }, [showSearch]);

  // Load road routes preference from user settings
  useEffect(() => {
    const loadRoadRoutesPreference = async () => {
      if (!accountId || !isOnline) return;

      try {
        const { data, error } = await supabase
          .from('user_settings')
          .select('show_road_routes')
          .eq('account_id', accountId)
          .maybeSingle();

        if (error) throw error;

        if (data && data.show_road_routes !== undefined) {
          setShowRoadRoutes(data.show_road_routes);
        }
      } catch (err) {
        console.error('Error loading road routes preference:', err);
      }
    };

    loadRoadRoutesPreference();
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

    if (!mapRef.current) {
      mapRef.current = L.map(mapContainerRef.current, {
        rotate: true,
        bearing: 0,
        touchRotate: false, // Disable by default, enable in navigation mode
        rotateControl: false, // Disable default rotate control
        scrollWheelZoom: false // Disabled by default; managed by activation logic
      } as any).setView([39.8283, -98.5795], 4);

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 19,
      }).addTo(mapRef.current);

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

      // Add zoom event handler to force polyline updates during zoom
      // This fixes the issue where routes don't scale properly during zoom animations
      mapRef.current.on('zoomanim zoomend', () => {
        // Force all polylines to redraw by toggling their style
        polylinesRef.current.forEach((polyline) => {
          polyline.redraw();
        });
      });

      // Add double-tap-hold-drag zoom for mobile
      let lastTapTime = 0;
      let isDraggingZoom = false;
      let dragStartY = 0;
      let dragStartZoom = 0;

      const mapElement = mapRef.current.getContainer();

      mapElement.addEventListener('touchstart', (e: TouchEvent) => {
        const now = Date.now();
        const timeSinceLastTap = now - lastTapTime;

        if (timeSinceLastTap < 300 && timeSinceLastTap > 0) {
          // Double tap detected
          e.preventDefault();
          isDraggingZoom = true;
          dragStartY = e.touches[0].clientY;
          dragStartZoom = mapRef.current!.getZoom();

          // Disable map dragging temporarily
          mapRef.current!.dragging.disable();
        }

        lastTapTime = now;
      });

      mapElement.addEventListener('touchmove', (e: TouchEvent) => {
        if (isDraggingZoom) {
          e.preventDefault();
          const currentY = e.touches[0].clientY;
          const deltaY = dragStartY - currentY;

          // Calculate zoom change: drag up (positive deltaY) = zoom out, drag down (negative deltaY) = zoom in
          const zoomChange = -deltaY / 100; // Sensitivity factor
          const newZoom = Math.max(1, Math.min(19, dragStartZoom + zoomChange));

          mapRef.current!.setZoom(newZoom, { animate: false });
        }
      });

      mapElement.addEventListener('touchend', () => {
        if (isDraggingZoom) {
          isDraggingZoom = false;
          // Re-enable map dragging
          mapRef.current!.dragging.enable();
        }
        // Fix for map disappearing after touch: force map to recalculate size
        setTimeout(() => {
          if (mapRef.current) {
            mapRef.current.invalidateSize({ animate: false });
          }
        }, 50);
      });

      mapElement.addEventListener('touchcancel', () => {
        if (isDraggingZoom) {
          isDraggingZoom = false;
          mapRef.current!.dragging.enable();
        }
        // Fix for map disappearing after touch: force map to recalculate size
        setTimeout(() => {
          if (mapRef.current) {
            mapRef.current.invalidateSize({ animate: false });
          }
        }, 50);
      });
    }

    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        userMarkerRef.current = null;
      }
    };
  }, []);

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

  useEffect(() => {
    if (!mapRef.current || !homeBase) return;

    // Save current map view before updating markers (skip on initial load)
    // Save in both full-screen and embedded modes so the user's view is preserved
    // through facility visibility toggles, silent patches, etc.
    // SKIP saving if targetCoords is set (we're navigating to a specific location).
    if (!initialLoadRef.current && !targetCoords) {
      savedMapViewRef.current = {
        center: mapRef.current.getCenter(),
        zoom: mapRef.current.getZoom()
      };
      console.log('[RouteMap] Saved map view:', savedMapViewRef.current);
    }

    // Update or create home marker
    if (!homeMarkerRef.current) {
      const homeIcon = L.divIcon({
        html: '<div style="background-color: #DC2626; width: 24px; height: 24px; border-radius: 50%; border: 3px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.3);"></div>',
        className: '',
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });

      homeMarkerRef.current = L.marker([Number(homeBase.latitude), Number(homeBase.longitude)], {
        icon: homeIcon,
      })
        .addTo(mapRef.current)
        .bindPopup('<b>Home Base</b><br>' + homeBase.address);
    } else {
      homeMarkerRef.current.setLatLng([Number(homeBase.latitude), Number(homeBase.longitude)]);
    }

    if (result) {
      // Unspiderfy any spiderfied markers before recreating
      unspiderfyMarkers();

      // Use memoized facility name to ID map (calculated outside useEffect for performance)
      console.log('[RouteMap] Rendering with:', {
        inspectionsCount: inspections.length,
        hideCompletedFacilities,
        facilitiesWithIds: facilitiesById.size,
        facilitiesPassedIn: facilities.length,
        sampleFacilities: facilities.slice(0, 3).map(f => ({
          id: f.id,
          name: f.name,
          lat: f.latitude,
          lng: f.longitude
        })),
        sampleInspections: inspections.slice(0, 3).map(i => ({
          facility_id: i.facility_id,
          status: i.status,
          conducted_at: i.conducted_at,
          isValid: isInspectionValid(i)
        }))
      });

      // Use memoized completed facilities calculation (calculated outside useEffect for performance)
      console.log('[RouteMap] Visibility settings:', completedVisibility);
      console.log('[RouteMap] Hidden facility ids:', Array.from(completedFacilityIds));

      // Filter routes by selected day
      let routesToShow =
        selectedDay !== null
          ? result.routes.filter((r) => r.day === selectedDay)
          : result.routes;

      // Route membership follows stable ids for modern routes. Names are kept
      // only for saved legacy stops that predate route facility ids.
      const routeFacilityIds = new Set<string>();
      const legacyRouteFacilityNames = new Set<string>();
      routesToShow.forEach(route => {
        route.facilities.forEach(routeFacility => {
          if (routeFacility.id) routeFacilityIds.add(routeFacility.id);
          else legacyRouteFacilityNames.add(routeFacility.name);
        });
      });
      const isFacilityInVisibleRoutes = (facility: Facility): boolean =>
        routeFacilityIds.has(facility.id) || legacyRouteFacilityNames.has(facility.name);

      const currentFacilityIndexes = new Set<string>();
      const facilityPoints: L.LatLng[] = [];

      // Update or create facility markers
      routesToShow.forEach((route) => {
        const color = COLORS[(route.day - 1) % COLORS.length];

        route.facilities.forEach((facility, index) => {
          const markerKey = `route:${route.day}:${facility.index}`;
          currentFacilityIndexes.add(markerKey);

          // Look up the latest coordinates from the facilities prop
          // This ensures map markers update when lat-long is edited in Facilities tab
          const latestFacilityData = findCurrentFacilityForRouteStop(facility, facilitiesById, facilities);
          const currentLat = latestFacilityData?.latitude ?? facility.latitude;
          const currentLng = latestFacilityData?.longitude ?? facility.longitude;

          // Check if facility should be hidden based on name or removal status
          // This is VIEW-ONLY logic - does not affect route assignments or data
          const isCompleted = latestFacilityData ? completedFacilityIds.has(latestFacilityData.id) : false;
          const isManuallyRemoved = latestFacilityData?.day_assignment === -2;
          const isExcluded = latestFacilityData?.day_assignment === -1;
          const isSold = latestFacilityData?.status === 'sold';

          // When SPCC Plans filter is active, bypass normal hide logic
          // Show facilities that need plan attention regardless of inspection status
          let shouldBeHidden: boolean;
          if (isExcluded || isSold) {
            // Excluded (day_assignment=-1) or sold facilities are always hidden
            shouldBeHidden = true;
          } else if (effectiveKind === 'spcc_plan') {
            // In SPCC plan mode, respect the Plan Visibility filter.
            if (hideCompletedFacilities && isCompleted) {
              shouldBeHidden = true;
            } else {
              shouldBeHidden = isManuallyRemoved;
            }
          } else {
            shouldBeHidden = (hideCompletedFacilities && (isCompleted || isManuallyRemoved));
          }

          if (!shouldBeHidden) {
            facilityPoints.push(L.latLng(Number(currentLat), Number(currentLng)));
          }

          const existingMarkerData = markersRef.current.get(markerKey);
          const selectionKey = facility.id ? `id:${facility.id}` : `name:${facility.name}`;
          const isSelected = selectedFacilities.has(selectionKey);

          // Check if facility has a valid completed inspection (within last year)
          // using the stable route id (or the resolved legacy-name row).
          const facilityDatabaseId = latestFacilityData?.id;
          const facilityInspections = facilityDatabaseId ? inspections.filter(i => i.facility_id === facilityDatabaseId) : [];
          const latestInspection = getNewestCompletedInspection(facilityInspections);
          const hasCompletedInspection = latestFacilityData
            ? isFacilityInspectionCurrent(latestFacilityData, facilityInspections)
            : isInspectionValid(latestInspection);

          // Check completion type from facility data
          const completionType = latestFacilityData?.spcc_completion_type ?? null;

          // Determine if valid completion exists (inspection or completion type)
          const isExternalCompletion = completionType === 'external' && hasCompletedInspection;
          const hasAnyValidInspectionCompletion = hasCompletedInspection;

          // SPCC Plan status calculation using shared utility
          let hasValidSPCCPlan = false;
          let spccPlanStatus: 'missing' | 'overdue' | 'warning' | 'expiring' | 'expired' | 'valid' | 'recertified' | 'pending' | 'awaiting_pe_stamp' = 'missing';
          let spccPlanStatusColor = '#EF4444'; // Default red for problems

          if (latestFacilityData) {
            const planResult = getSPCCPlanStatus(latestFacilityData);
            switch (planResult.status) {
              case 'valid':
                spccPlanStatus = 'valid';
                spccPlanStatusColor = '#22C55E';
                hasValidSPCCPlan = true;
                break;
              case 'recertified':
                spccPlanStatus = 'recertified';
                spccPlanStatusColor = '#22C55E';
                hasValidSPCCPlan = true;
                break;
              case 'expiring':
              case 'renewal_due':
                spccPlanStatus = 'expiring';
                spccPlanStatusColor = '#F97316';
                break;
              case 'expired':
                spccPlanStatus = 'expired';
                spccPlanStatusColor = '#EF4444';
                break;
              case 'initial_due':
                spccPlanStatus = 'warning';
                spccPlanStatusColor = '#F97316';
                break;
              case 'initial_overdue':
                spccPlanStatus = 'overdue';
                spccPlanStatusColor = '#EF4444';
                break;
              case 'awaiting_pe_stamp':
                // Same blue as the workflow chip — "in progress, waiting on PE".
                spccPlanStatus = 'awaiting_pe_stamp';
                spccPlanStatusColor = '#3B82F6';
                break;
              case 'no_plan':
                spccPlanStatus = 'pending';
                spccPlanStatusColor = '#6B7280';
                break;
              case 'no_ip_date':
                spccPlanStatus = 'missing';
                spccPlanStatusColor = '#EF4444';
                break;
            }
          }

          const includeLdarInRouteStatus = effectiveKind === 'ldar' || canAccessLdarMode;
          const hasCurrentLdarCompliance = Boolean(
            includeLdarInRouteStatus &&
            latestFacilityData &&
            !facilityNeedsLdarAttention(latestFacilityData),
          );

          // Use appropriate completion status based on surveyType
          const routeStatusModel = getRouteStatusRenderModel({
            surveyTypeKind: effectiveKind,
            isCurrentRouteStop: true,
            inspectionRunInitialized: routeStatusRunInitialized?.spcc_inspection ?? false,
            planRunInitialized: routeStatusRunInitialized?.spcc_plan ?? Boolean(planRouteStopsByFacilityId),
            ldarRunInitialized: includeLdarInRouteStatus ? (routeStatusRunInitialized?.ldar ?? false) : false,
            inspectionStop: facilityDatabaseId ? routeStatusStopsByScope?.spcc_inspection.get(facilityDatabaseId) : undefined,
            planStop: facilityDatabaseId
              ? routeStatusStopsByScope?.spcc_plan.get(facilityDatabaseId) ?? planRouteStopsByFacilityId?.get(facilityDatabaseId)
              : undefined,
            ldarStop: includeLdarInRouteStatus && facilityDatabaseId ? routeStatusStopsByScope?.ldar?.get(facilityDatabaseId) : undefined,
            inspectionComplianceCurrent: hasAnyValidInspectionCompletion,
            planComplianceCurrent: hasValidSPCCPlan,
            ldarComplianceCurrent: hasCurrentLdarCompliance,
          });
          const hasAnyValidCompletion = routeStatusModel.showRouteCheck;

          // Debug logging for specific facilities the user mentioned
          if (facility.name.includes('11-2') || facility.name.includes('11-21')) {
            console.log('[RouteMap] DEBUG - Facility with 11-2/11-21 in name:', {
              facilityName: facility.name,
              facilityDatabaseId,
              facilityInRoute: {
                lat: facility.latitude,
                lng: facility.longitude
              },
              latestFacilityData: latestFacilityData ? {
                id: latestFacilityData.id,
                name: latestFacilityData.name,
                lat: latestFacilityData.latitude,
                lng: latestFacilityData.longitude,
                spcc_completion_type: latestFacilityData.spcc_completion_type
              } : 'NOT FOUND IN FACILITIES PROP',
              inspectionsCount: facilityInspections.length,
              latestInspection: latestInspection ? {
                id: latestInspection.id,
                status: latestInspection.status,
                conducted_at: latestInspection.conducted_at,
                isValid: isInspectionValid(latestInspection),
                facility_id: latestInspection.facility_id
              } : null,
              hasCompletedInspection,
              completionType,
              hasAnyValidCompletion
            });
          }

          // Debug logging for facilities with inspections but not showing as completed
          if (facilityInspections.length > 0 && !hasAnyValidCompletion) {
            const inspectionDate = latestInspection ? new Date(latestInspection.conducted_at) : null;
            const oneYearAgo = new Date();
            oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
            const daysSinceInspection = inspectionDate
              ? Math.floor((Date.now() - inspectionDate.getTime()) / (1000 * 60 * 60 * 24))
              : null;

            console.log('[RouteMap] ⚠️ Facility has inspection but NOT showing as completed:', {
              facilityName: facility.name,
              facilityDatabaseId,
              latestFacilityData: latestFacilityData ? {
                id: latestFacilityData.id,
                name: latestFacilityData.name,
                spcc_completion_type: latestFacilityData.spcc_completion_type
              } : 'NOT FOUND',
              inspectionsForFacility: facilityInspections.length,
              allInspections: facilityInspections.map(i => ({
                id: i.id.substring(0, 8),
                status: i.status,
                conducted_at: i.conducted_at,
                daysSince: Math.floor((Date.now() - new Date(i.conducted_at).getTime()) / (1000 * 60 * 60 * 24))
              })),
              latestInspection: latestInspection ? {
                id: latestInspection.id.substring(0, 8),
                status: latestInspection.status,
                conducted_at: latestInspection.conducted_at,
                daysSinceInspection,
                isOlderThanOneYear: inspectionDate ? inspectionDate < oneYearAgo : null,
                isValid: isInspectionValid(latestInspection),
                validationFailureReason: !latestInspection ? 'No inspection' :
                  latestInspection.status !== 'completed' ? `Status is '${latestInspection.status}' (needs 'completed')` :
                    inspectionDate && inspectionDate < oneYearAgo ? `Inspection is ${daysSinceInspection} days old (>365 days)` :
                      'Unknown reason'
              } : null,
              hasCompletedInspection,
              completionType,
              hasAnyValidCompletion,
              isCompleted
            });
          }

          // Always recreate markers to ensure inspection status is up to date
          // Skip only if nothing has changed at all

          // Remove old marker if it exists
          if (existingMarkerData) {
            mapRef.current?.removeLayer(existingMarkerData.marker);
          }

          // For manually removed facilities, show red X
          // For completed facilities, show checkmark instead of day/position text
          // Checkmark stays white, circle background uses day color
          const markerContent = isManuallyRemoved
            ? `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#DC2626" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`
            : hasAnyValidCompletion
              ? `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
              : `D${route.day}-${index + 1}`;

          // Determine border colors based on completion type
          // Blue border for internal completion, yellow border for external completion
          let completionBorderColor = '#3B82F6'; // Blue for internal/regular inspections
          if (isExternalCompletion) {
            completionBorderColor = '#EAB308'; // Yellow for external
          }

          const borderColor = isSelected
            ? '#000000'
            : hasAnyValidCompletion
              ? completionBorderColor
              : 'white';
          const borderWidth = isSelected ? '4px' : hasAnyValidCompletion ? '5px' : '3px';
          const boxShadow = hasAnyValidCompletion && !isSelected
            ? `0 0 0 3px white, 0 0 0 6px ${completionBorderColor}, 0 4px 6px rgba(0,0,0,0.3)`
            : isSelected
              ? '0 0 0 3px white, 0 0 0 6px #000000, 0 4px 6px rgba(0,0,0,0.4)'
              : '0 2px 4px rgba(0,0,0,0.3)';
          const markerOpacity = shouldBeHidden ? '0.2' : '1';

          // Completed plans are slightly smaller than non-completed plans
          const markerSize = hasAnyValidCompletion ? 30 : 36;
          const markerAnchor = hasAnyValidCompletion ? 15 : 18;

          // Use gray background for manually removed facilities; otherwise
          // ALWAYS use the per-day route color so days are visually
          // distinguishable on the map (day 1 blue, day 2 red, day 3 green,
          // etc., per the COLORS array). Previously when surveyType was
          // 'spcc_plan' we overrode the background with the SPCC status
          // color, which collapsed all days into the same red/orange — the
          // user's "every day looks the same color" report. Plan urgency is
          // surfaced via the small status pip at bottom-right (added below)
          // so the information isn't lost.
          const markerBgColor = isManuallyRemoved ? '#9CA3AF' : color;
          const markerFinalOpacity = isManuallyRemoved ? '0.6' : markerOpacity;

          // The route marker badge is outing-specific. The facility snapshot
          // remains available in the popup, but historical photos must not make
          // a fresh route look completed before the crew visits it this time.
          const showPhotoBadge =
            effectiveKind === 'spcc_plan' &&
            latestFacilityData?.id &&
            planRouteStopsByFacilityId?.get(latestFacilityData.id)?.status === 'completed';
          const photoBadgeHtml = showPhotoBadge
            ? `<div style="position: absolute; top: -4px; right: -4px; width: 16px; height: 16px; border-radius: 50%; background: #059669; border: 2px solid white; display: flex; align-items: center; justify-content: center; box-shadow: 0 1px 3px rgba(0,0,0,0.3);">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="white" stroke="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
              </div>`
            : '';

          // Small SPCC status pip at bottom-right — preserves the urgency
          // signal that used to come from the marker background (now the
          // day color). Only shown in spcc_plan mode and only for statuses
          // that actually need attention (skip valid/recertified — the
          // checkmark variant of the marker already covers those).
          const showStatusPip =
            effectiveKind === 'spcc_plan' &&
            !hasAnyValidCompletion &&
            !isManuallyRemoved &&
            spccPlanStatus !== 'missing'; // missing = no IP date; not actionable here
          const statusPipHtml = showStatusPip
            ? `<div style="position: absolute; bottom: -3px; right: -3px; width: 12px; height: 12px; border-radius: 50%; background: ${spccPlanStatusColor}; border: 2px solid white; box-shadow: 0 1px 2px rgba(0,0,0,0.3);" title="SPCC: ${spccPlanStatus}"></div>`
            : '';

          const markerIcon = L.divIcon({
            html: `<div style="position: relative; background-color: ${markerBgColor}; color: white; width: ${markerSize}px; height: ${markerSize}px; border-radius: 50%; border: ${borderWidth} solid ${borderColor}; box-shadow: ${boxShadow}; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 10px; opacity: ${markerFinalOpacity}; transition: opacity 0.3s ease;">${markerContent}${photoBadgeHtml}${statusPipHtml}</div>`,
            className: '',
            iconSize: [markerSize, markerSize],
            iconAnchor: [markerAnchor, markerAnchor],
          });

          const marker = L.marker([currentLat, currentLng], {
            icon: markerIcon,
            opacity: shouldBeHidden ? 0.3 : 1,
          }).addTo(mapRef.current!);

          // In selection mode, clicking toggles selection
          if (selectionMode) {
            marker.on('click', () => {
              setSelectedFacilities(prev => {
                const newSet = new Set(prev);
                if (newSet.has(selectionKey)) {
                  newSet.delete(selectionKey);
                } else {
                  newSet.add(selectionKey);
                }
                return newSet;
              });
            });
          } else {
            // Only show popup in non-selection mode
            const popupContent = document.createElement('div');
            const currentColor = COLORS[(route.day - 1) % COLORS.length];
            const dayStartTime = route.startTime || '8:00 AM';

            // Get departure time from last facility
            const lastDepartureTime = route.lastFacilityDepartureTime || route.endTime || 'N/A';

            // Get full facility data including SPCC completion status. This is
            // the same stable-id resolution used for marker coordinates.
            const fullFacility = latestFacilityData;

            // Build survey-type-aware badge
            let statusBadgeHtml = '';
            let surveyBtnLabel = facilityInspections.length > 0 ? `Surveys (${facilityInspections.length})` : 'Survey';
            let surveyBtnTitle = facilityInspections.length > 0 ? 'View surveys' : 'Fill Survey';
            let inspectionHistoryButtonHtml = '';

            if (effectiveKind === 'spcc_plan') {
              // SPCC Plans mode - show plan status badge
              const planStatus = fullFacility ? getSPCCPlanStatus(fullFacility) : null;
              if (planStatus) {
                const statusColors: Record<string, { bg: string; text: string }> = {
                  valid: { bg: '#D1FAE5', text: '#065F46' },
                  recertified: { bg: '#D1FAE5', text: '#065F46' },
                  expiring: { bg: '#FEF3C7', text: '#92400E' },
                  renewal_due: { bg: '#FEF3C7', text: '#92400E' },
                  expired: { bg: '#FEE2E2', text: '#991B1B' },
                  initial_due: { bg: '#FEF3C7', text: '#92400E' },
                  initial_overdue: { bg: '#FEE2E2', text: '#991B1B' },
                  no_plan: { bg: '#DBEAFE', text: '#1E40AF' },
                  no_ip_date: { bg: '#F3F4F6', text: '#6B7280' },
                };
                const statusIcons: Record<string, string> = {
                  valid: '<polyline points="20 6 9 17 4 12"></polyline>',
                  recertified: '<polyline points="20 6 9 17 4 12"></polyline>',
                  expiring: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
                  renewal_due: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
                  expired: '<circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line>',
                  initial_due: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
                  initial_overdue: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>',
                  no_plan: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
                  no_ip_date: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline>',
                };
                const statusLabels: Record<string, string> = {
                  valid: 'Plan Valid',
                  recertified: 'Recertified',
                  expiring: 'Expiring',
                  renewal_due: 'Recertification Due',
                  expired: 'Expired',
                  initial_due: 'Due Soon',
                  initial_overdue: 'Overdue',
                  no_plan: 'Pending',
                  no_ip_date: 'No IP Date',
                };
                const colors = statusColors[planStatus.status] || statusColors.no_plan;
                const icon = statusIcons[planStatus.status] || statusIcons.no_plan;
                const label = statusLabels[planStatus.status] || planStatus.status;

                statusBadgeHtml = `<span style="display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; background-color: ${colors.bg}; color: ${colors.text}; border-radius: 9999px; font-size: 10px; font-weight: 600; margin-left: 6px;">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>
                  ${label}
                </span>`;
              }
              surveyBtnLabel = 'Plan Details';
              surveyBtnTitle = 'View SPCC plan details';
            } else if (effectiveKind === 'spcc_inspection') {
              const currentDraft = facilityInspections.find(inspection => inspection.status === 'draft');
              surveyBtnLabel = currentDraft ? 'Continue Inspection' : 'Add Inspection';
              surveyBtnTitle = currentDraft ? 'Continue the saved inspection draft' : 'Start a new SPCC inspection';
              if (facilityInspections.length > 0) {
                inspectionHistoryButtonHtml = `
                  <button
                    id="inspection-history-btn-${facility.index}"
                    style="width: 100%; margin-top: 6px; padding: 7px 8px; background-color: #F3F4F6; color: #1F2937; border: 1px solid #D1D5DB; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 600;"
                  >
                    View Inspection History (${facilityInspections.length})
                  </button>
                `;
              }
              // SPCC Inspections mode - show inspection completion badge
              const spccCompletedDate = fullFacility?.spcc_inspection_date;
              if (spccCompletedDate) {
                statusBadgeHtml = `<span style="display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; background-color: #D1FAE5; color: #065F46; border-radius: 9999px; font-size: 10px; font-weight: 600; margin-left: 6px;">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                    <polyline points="22 4 12 14.01 9 11.01"></polyline>
                  </svg>
                  SPCC Complete
                </span>`;
              }
            } else if (effectiveKind === 'ldar' && fullFacility) {
              const ldarInfo = getFacilityLdarCompliance(fullFacility);
              const badgeBg = ldarInfo.status === 'overdue' ? '#FEE2E2' : ldarInfo.isUrgent ? '#FEF3C7' : '#CCFBF1';
              const badgeFg = ldarInfo.status === 'overdue' ? '#991B1B' : ldarInfo.isUrgent ? '#92400E' : '#115E59';
              statusBadgeHtml = `<span style="display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; background-color: ${badgeBg}; color: ${badgeFg}; border-radius: 9999px; font-size: 10px; font-weight: 600; margin-left: 6px;">
                ${ldarInfo.label}
              </span>`;
              surveyBtnLabel = 'Log LDAR Survey';
              surveyBtnTitle = 'Start OGI / AVO LDAR survey';
            }
            // All mode: no status badge shown

            // Build SPCC plan details section for Plans mode
            let planInfoHtml = '';
            if (effectiveKind === 'spcc_plan' && fullFacility) {
              const planStatus = getSPCCPlanStatus(fullFacility);
              const peDate = planStatus.peStampDate
                ? planStatus.peStampDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                : null;
              const recertificationDate = planStatus.recertificationDate
                ? planStatus.recertificationDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
                : null;
              const msgColor = planStatus.isUrgent ? (planStatus.isCompliant ? '#92400E' : '#991B1B') : '#065F46';

              planInfoHtml = `
                <div style="font-size: 11px; margin-top: 4px; padding: 6px; background: #F9FAFB; border-radius: 6px; border: 1px solid #E5E7EB;">
                  <div style="font-weight: 600; margin-bottom: 4px; color: #374151;">SPCC Plan</div>
                  <div style="display: flex; flex-direction: column; gap: 2px;">
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">Status:</span>
                      <span style="font-weight: 600; color: ${msgColor};">${planStatus.message}</span>
                    </div>
                    ${peDate ? `
                      <div style="display: flex; justify-content: space-between;">
                        <span style="color: #6B7280;">PE Stamp:</span>
                        <span style="font-weight: 500;">${peDate}</span>
                      </div>
                    ` : ''}
                    ${recertificationDate ? `
                      <div style="display: flex; justify-content: space-between;">
                        <span style="color: #6B7280;">Recertification:</span>
                        <span style="font-weight: 500;">${recertificationDate}</span>
                      </div>
                    ` : ''}
                    ${!planStatus.hasPlan && fullFacility.first_prod_date ? `
                      <div style="display: flex; justify-content: space-between;">
                        <span style="color: #6B7280;">IP Date:</span>
                        <span style="font-weight: 500;">${formatDate(fullFacility.first_prod_date)}</span>
                      </div>
                    ` : ''}
                    ${fullFacility.spcc_plan_url ? `
                      <div style="margin-top: 2px;">
                        <a href="${fullFacility.spcc_plan_url}" target="_blank" rel="noopener noreferrer" style="color: #2563EB; text-decoration: underline; font-size: 10px;">View Plan Document</a>
                      </div>
                    ` : ''}
                  </div>
                </div>
              `;
            } else if (effectiveKind === 'ldar' && fullFacility) {
              const ldarInfo = getFacilityLdarCompliance(fullFacility);
              const pathUrl = fullFacility.ldar_observation_path_data?.annotated_pdf_url || fullFacility.ldar_site_plan_url;
              planInfoHtml = `
                <div style="font-size: 11px; margin-top: 4px; padding: 6px; background: #F0FDFA; border-radius: 6px; border: 1px solid #99F6E4;">
                  <div style="font-weight: 600; margin-bottom: 4px; color: #115E59;">LDAR Monitoring (${LDAR_FREQUENCY_LABELS[ldarInfo.frequency]})</div>
                  <div style="display: flex; flex-direction: column; gap: 2px;">
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">Method:</span>
                      <span style="font-weight: 600; color: #1F2937;">${ldarInfo.method}</span>
                    </div>
                    ${ldarInfo.nextDueDate ? `
                      <div style="display: flex; justify-content: space-between;">
                        <span style="color: #6B7280;">Next Due:</span>
                        <span style="font-weight: 600;">${formatDate(ldarInfo.nextDueDate)}</span>
                      </div>
                    ` : ''}
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">Open Leaks:</span>
                      <span style="font-weight: 700; color: ${ldarInfo.openLeaksCount > 0 ? '#DC2626' : '#059669'};">${ldarInfo.openLeaksCount}</span>
                    </div>
                    ${pathUrl ? `
                      <div style="margin-top: 2px;">
                        <a href="${pathUrl}" target="_blank" rel="noopener noreferrer" style="color: #7C3AED; text-decoration: underline; font-size: 10px; font-weight: 600;">Open Site Walking Path PDF</a>
                      </div>
                    ` : ''}
                  </div>
                </div>
              `;
            }

            // Recertification self-cert pill — visible whenever the plan is in
            // (or past) the 5-year recert window, regardless of survey-type
            // mode. Read-only display + a button that opens the detail modal
            // (matches the existing "click facility name → openFacilityModal"
            // pattern; full edit UI lives there to avoid React-in-Leaflet HTML
            // duplication).
            let recertificationHtml = '';
            if (fullFacility && isRecertificationActive(fullFacility)) {
              const decision = fullFacility.recertification_decision;
              const decidedAt = fullFacility.recertification_decision_at;
              const decisionMeta =
                decision === 'no_changes'
                  ? { label: 'No Significant Changes', bg: '#D1FAE5', text: '#065F46' }
                  : decision === 'changes_found'
                    ? { label: 'Changes Found', bg: '#FEF3C7', text: '#92400E' }
                    : { label: 'Pending Decision', bg: '#DBEAFE', text: '#1E40AF' };
              // Audit-friendly site-visit sentence (only when a decision is set)
              let confirmationLineHtml = '';
              if (decision && decidedAt) {
                const sentence =
                  decision === 'no_changes'
                    ? `Site visited, confirmed no changes on ${formatDate(decidedAt)}`
                    : `Site visited, confirmed changes and new photos taken on ${formatDate(decidedAt)}`;
                confirmationLineHtml = `
                  <div style="margin-top: 6px; font-size: 11px; color: #1F2937; font-weight: 500;">
                    ${sentence}
                  </div>
                `;
              }
              recertificationHtml = `
                <div style="font-size: 11px; margin-top: 4px; padding: 6px; background: #FFFBEB; border-radius: 6px; border: 1px solid #FDE68A;">
                  <div style="font-weight: 600; margin-bottom: 4px; color: #92400E;">Recertification Status</div>
                  <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px;">
                    <span style="display: inline-flex; align-items: center; padding: 2px 6px; background-color: ${decisionMeta.bg}; color: ${decisionMeta.text}; border-radius: 9999px; font-size: 10px; font-weight: 600;">
                      ${decisionMeta.label}
                    </span>
                    <button
                      id="recert-btn-${facility.index}"
                      style="padding: 4px 8px; background-color: #FFFFFF; color: #92400E; border: 1px solid #F59E0B; border-radius: 4px; cursor: pointer; font-size: 10px; font-weight: 600;"
                      title="Set Recertification Status"
                    >
                      ${decision ? 'Edit' : 'Set'}
                    </button>
                  </div>
                  ${confirmationLineHtml}
                </div>
              `;
            }

            // Build field visit quick-actions for Plans mode
            let fieldVisitHtml = '';
            if (effectiveKind === 'spcc_plan' && fullFacility) {
              const routeStop = planRouteStopsByFacilityId?.get(fullFacility.id);
              const photosTaken = routeStop?.status === 'completed';
              const visitDate = fullFacility.field_visit_date || '';
              const hasFacilityPhotos = fullFacility.photos_taken || false;
              const historyLine = hasFacilityPhotos
                ? `Facility record: photos on file${visitDate ? ` since ${new Date(visitDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}`
                : 'Facility record: no photos on file yet';

              fieldVisitHtml = `
                <div style="margin-top: 4px;">
                  <button
                    id="toggle-photos-btn-${facility.index}"
                    data-facility-id="${fullFacility.id}"
                    data-current="${photosTaken}"
                    style="
                      display: flex; align-items: center; gap: 6px; width: 100%;
                      padding: 8px 10px; border-radius: 6px; border: 1px solid ${photosTaken ? '#059669' : '#D1D5DB'};
                      background: ${photosTaken ? '#ECFDF5' : '#F9FAFB'}; cursor: pointer;
                      font-size: 12px; text-align: left;
                      opacity: ${planRouteSavingFacilityId === fullFacility.id ? '0.6' : '1'};
                    "
                    ${planRouteSavingFacilityId === fullFacility.id ? 'disabled' : ''}
                  >
                    <span style="font-size: 16px;">${photosTaken ? '✅' : '📷'}</span>
                    <div>
                      <div style="color: ${photosTaken ? '#059669' : '#6B7280'}; font-weight: 600;">
                        ${photosTaken ? 'Done on This Outing' : 'Complete This Route Stop'}
                      </div>
                      <div style="font-size: 10px; color: #6B7280; margin-top: 1px;">${historyLine}</div>
                    </div>
                  </button>
                </div>
              `;
            }

            // Real solar sunset for this facility on today's date — see
            // utils/sunset.ts. The old inline month-bucket approximation
            // (winter 5 PM / summer 8 PM / else 6 PM) was off by up to ~90
            // minutes inside a single bucket.
            const { sunsetMinutes } = getSunTimes(Number(currentLat), Number(currentLng));

            // Apply sunset offset from settings
            const sunsetOffsetMinutes = settings?.sunset_offset_minutes ?? 0;
            const adjustedSunsetInMinutes = sunsetMinutes + sunsetOffsetMinutes;
            const sunsetTime = minutesTo12Hour(adjustedSunsetInMinutes);

            // Compare end time to sunset
            const endHour = lastDepartureTime.includes('PM')
              ? parseInt(lastDepartureTime) + (lastDepartureTime.includes('12:') ? 0 : 12)
              : parseInt(lastDepartureTime);
            const endMinutes = parseInt(lastDepartureTime.split(':')[1] || '0');
            const endTimeInMinutes = endHour * 60 + endMinutes;
            const minutesUntilSunset = adjustedSunsetInMinutes - endTimeInMinutes;

            let sunsetIndicator = '';
            let sunsetColor = '#059669'; // green
            if (minutesUntilSunset < 0) {
              sunsetIndicator = '🌙 After sunset';
              sunsetColor = '#DC2626'; // red
            } else if (minutesUntilSunset < 60) {
              sunsetIndicator = '🌅 Near sunset';
              sunsetColor = '#F59E0B'; // orange
            } else {
              sunsetIndicator = '☀️ Before sunset';
              sunsetColor = '#059669'; // green
            }

            popupContent.innerHTML = `
              <div style="min-width: 180px; max-width: 280px;">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
                  <div style="font-weight: 600; font-size: 13px;">Day ${route.day} - Stop ${index + 1}</div>
                </div>
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 2px;">
                  <div style="font-size: 12px; flex: 1; display: flex; align-items: center; flex-wrap: wrap;">
                    <span
                      id="facility-name-${facility.index}"
                      style="cursor: pointer; color: #2563EB; text-decoration: underline; font-weight: 600;"
                      title="Click to view/edit facility details"
                    >${facility.name}</span>
                    ${statusBadgeHtml}
                  </div>
                  <div style="display: flex; gap: 4px;">
                    <button
                      id="survey-btn-${facility.index}"
                      style="
                        padding: 6px 8px;
                        background-color: #059669;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 12px;
                        flex-shrink: 0;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        gap: 4px;
                      "
                      title="${surveyBtnTitle}"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M9 11l3 3L22 4"></path>
                        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
                      </svg>
                      ${surveyBtnLabel}
                    </button>
                    <button
                      id="navigate-btn-${facility.index}"
                      style="
                        padding: 6px 8px;
                        background-color: #2563EB;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 14px;
                        flex-shrink: 0;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                      "
                      title="Navigate"
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="3 11 22 2 13 21 11 13 3 11"></polygon>
                      </svg>
                    </button>
                  </div>
                </div>
                ${inspectionHistoryButtonHtml}
                <div style="font-size: 11px; color: #6b7280;">Visit: ${facility.visitDuration} mins</div>
                ${planInfoHtml}
                ${recertificationHtml}
                ${fieldVisitHtml}
                <div style="font-size: 11px; margin-top: 4px; padding-top: 4px; border-top: 1px solid #e5e7eb;">
                  <div style="font-weight: 600; margin-bottom: 2px;">Day ${route.day} Schedule:</div>
                  <div>Start: ${dayStartTime}</div>
                  <div>Leave Last Facility: ${formatTimeTo12Hour(lastDepartureTime)}</div>
                  <div style="margin-top: 4px; padding: 4px; background: ${sunsetColor}22; border-radius: 4px; color: ${sunsetColor}; font-weight: 600;">
                    ${sunsetIndicator} (${sunsetTime})
                  </div>
                </div>
                ${onReassignFacility && result ? `
                  <div style="margin-top: 8px; padding-top: 6px; border-top: 1px solid #e5e7eb;">
                    <button
                      id="change-day-btn-${facility.index}"
                      style="
                        width: 100%;
                        padding: 4px 8px;
                        background-color: ${currentColor};
                        color: white;
                        border: none;
                        border-radius: 3px;
                        cursor: pointer;
                        font-size: 11px;
                        font-weight: 600;
                        text-shadow: 0 1px 2px rgba(0,0,0,0.5);
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                      "
                    >
                      <span>Day ${route.day} (${route.facilities.length})</span>
                      <span style="font-size: 9px;">▼</span>
                    </button>
                    <div id="day-options-${facility.index}" style="display: none; margin-top: 4px; grid-template-columns: 1fr 1fr 1fr; gap: 3px; max-height: 120px; overflow-y: auto;">
                      ${result.routes.map(r => {
              const color = COLORS[(r.day - 1) % COLORS.length];
              const isCurrentDay = r.day === route.day;
              return `
                          <button
                            class="day-option-btn"
                            data-day="${r.day}"
                            style="
                              padding: 4px 6px;
                              background-color: ${color};
                              color: white;
                              border: ${isCurrentDay ? '2px solid #1F2937' : 'none'};
                              border-radius: 3px;
                              cursor: pointer;
                              font-size: 10px;
                              font-weight: 600;
                              text-align: center;
                              text-shadow: 0 1px 2px rgba(0,0,0,0.5);
                              transition: transform 0.1s, box-shadow 0.1s;
                              white-space: nowrap;
                            "
                            onmouseover="this.style.transform='scale(1.05)'; this.style.boxShadow='0 2px 4px rgba(0,0,0,0.2)'"
                            onmouseout="this.style.transform='scale(1)'; this.style.boxShadow='none'"
                          >
                            D${r.day} (${r.facilities.length})
                          </button>
                        `;
            }).join('')}
                      ${(() => {
              // "+ Day N+1" tile: lets the user spin up a brand-new day
              // and reassign this facility to it in one click. Mirrors
              // the bulk-reassign panel pattern so users see the same
              // affordance everywhere day reassignment exists.
              const newDayNumber = nextRouteDayNumber
                ?? Math.max(0, ...result.routes.map(candidateRoute => candidateRoute.day)) + 1;
              const newDayColor = COLORS[(newDayNumber - 1) % COLORS.length];
              return `
                        <button
                          class="day-option-btn"
                          data-day="${newDayNumber}"
                          style="
                            padding: 4px 6px;
                            background-color: white;
                            color: ${newDayColor};
                            border: 2px dashed ${newDayColor};
                            border-radius: 3px;
                            cursor: pointer;
                            font-size: 10px;
                            font-weight: 600;
                            text-align: center;
                            transition: transform 0.1s, box-shadow 0.1s;
                            white-space: nowrap;
                          "
                          title="Create a new day for this facility"
                          onmouseover="this.style.transform='scale(1.05)'; this.style.boxShadow='0 2px 4px rgba(0,0,0,0.2)'"
                          onmouseout="this.style.transform='scale(1)'; this.style.boxShadow='none'"
                        >
                          + D${newDayNumber}
                        </button>
                      `;
            })()}
                    </div>
                  </div>
                ` : ''}
              </div>
            `;

            // Capture the already-resolved current row for every popup action.
            // Modern route stops never fall through to a same-name facility.
            const facilityForThisMarker = latestFacilityData;

            marker.on('popupopen', () => {
              const currentFacilityName = facility.name;
              // Use the updated coordinates
              const currentFacilityLat = currentLat;
              const currentFacilityLng = currentLng;

              console.log('[RouteMap] Popup opened for:', currentFacilityName, 'Matched facility:', facilityForThisMarker?.name);

              // Add click handler for facility name
              const facilityNameEl = document.getElementById(`facility-name-${facility.index}`);
              if (facilityNameEl) {
                facilityNameEl.addEventListener('click', () => {
                  console.log('[RouteMap] Facility name clicked!');
                  console.log('[RouteMap] - Popup facility name:', currentFacilityName);
                  console.log('[RouteMap] - Matched facility:', facilityForThisMarker?.name, facilityForThisMarker?.id);

                  if (facilityForThisMarker) {
                    openFacilityModal(facilityForThisMarker);
                  } else {
                    alert('Could not find facility data. Please refresh the page.');
                  }
                  marker.closePopup();
                });
              }

              const navigateBtn = document.getElementById(`navigate-btn-${facility.index}`);
              if (navigateBtn) {
                navigateBtn.addEventListener('click', () => {
                  setNavigationTarget({
                    latitude: Number(currentFacilityLat),
                    longitude: Number(currentFacilityLng),
                    name: currentFacilityName
                  });
                  marker.closePopup();
                });
              }

              const surveyBtn = document.getElementById(`survey-btn-${facility.index}`);
              if (surveyBtn) {
                surveyBtn.addEventListener('click', () => {
                  console.log('[RouteMap] Survey button clicked!');
                  console.log('[RouteMap] - Popup facility name:', currentFacilityName);
                  console.log('[RouteMap] - Matched facility:', facilityForThisMarker?.name, facilityForThisMarker?.id);
                  console.log('[RouteMap] - Facility inspections count:', facilityInspections.length);

                  if (facilityForThisMarker) {
                    // In SPCC plan mode, always open the plan modal
                    if (surveyTypeKindRef.current === 'spcc_plan') {
                      openFacilityModal(facilityForThisMarker);
                    } else if (surveyTypeKindRef.current === 'ldar' && canAccessLdarMode) {
                      setLdarSurveyFacility(facilityForThisMarker);
                    } else if (surveyTypeKindRef.current === 'spcc_inspection') {
                      const currentDraft = facilityInspections.find(inspection => inspection.status === 'draft');
                      openInspectionForm(facilityForThisMarker, { initialDraft: currentDraft || null });
                    } else if (facilityInspections.length > 0) {
                      // If facility has existing inspections, show the inspections list modal
                      setInspectionsListFacility(facilityForThisMarker);
                    } else {
                      // No existing inspections, open the survey form directly
                      setSurveyFacility(facilityForThisMarker);
                    }
                  } else {
                    alert('Could not find facility data. Please refresh the page.');
                  }
                  marker.closePopup();
                });
              }

              const inspectionHistoryBtn = document.getElementById(`inspection-history-btn-${facility.index}`);
              if (inspectionHistoryBtn) {
                inspectionHistoryBtn.addEventListener('click', () => {
                  if (facilityForThisMarker) setInspectionsListFacility(facilityForThisMarker);
                  marker.closePopup();
                });
              }

              // Day-reassign UI: handlers attach directly to elements
              // within popupContent (not via document.getElementById).
              // The prior approach raced popup-open vs. DOM insertion on
              // first open, which is why the first click sometimes did
              // nothing — getElementById returned null, no listener was
              // attached, and the user had to close + reopen to get a
              // working dropdown. querySelector on the popupContent
              // root sidesteps that entirely because the element is
              // already in the popupContent tree we own.
              if (onReassignFacility && result) {
                const changeDayBtn = popupContent.querySelector<HTMLButtonElement>(`#change-day-btn-${facility.index}`);
                const dayOptions = popupContent.querySelector<HTMLDivElement>(`#day-options-${facility.index}`);
                const dayButtons = popupContent.querySelectorAll<HTMLButtonElement>(`#day-options-${facility.index} .day-option-btn`);

                if (changeDayBtn && dayOptions && !changeDayBtn.dataset.wired) {
                  changeDayBtn.dataset.wired = '1';
                  changeDayBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isVisible = dayOptions.style.display !== 'none';
                    dayOptions.style.display = isVisible ? 'none' : 'grid';
                  });
                }

                dayButtons.forEach(btn => {
                  if (btn.dataset.wired) return;
                  btn.dataset.wired = '1';
                  btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const target = e.currentTarget as HTMLElement;
                    const newDay = parseInt(target.getAttribute('data-day') || '0');
                    if (newDay && newDay !== route.day) {
                      console.log(`Reassigning facility ${facility.index} from day ${route.day} to day ${newDay}`);
                      onReassignFacility(facility.index, route.day, newDay);
                      marker.closePopup();
                    }
                  });
                });
              }

              // Recertification "Set"/"Edit" button → opens the SPCC Plan
              // modal directly so the user lands on the per-berm cards
              // (where editing actually lives now). Two-click by design —
              // safer than building React state inside Leaflet HTML.
              const recertBtn = document.getElementById(`recert-btn-${facility.index}`);
              if (recertBtn) {
                recertBtn.addEventListener('click', (e) => {
                  e.stopPropagation();
                  if (facilityForThisMarker) {
                    setSpccPlanDetailFacility(facilityForThisMarker);
                  } else {
                    alert('Could not find facility data. Please refresh the page.');
                  }
                  marker.closePopup();
                });
              }

              // Field visit quick-action handler (Plans mode)
              const togglePhotosBtn = document.getElementById(`toggle-photos-btn-${facility.index}`);
              if (togglePhotosBtn) {
                togglePhotosBtn.addEventListener('click', async () => {
                  const facId = togglePhotosBtn.dataset.facilityId;
                  const current = togglePhotosBtn.dataset.current === 'true';
                  const newVal = !current;
                  const today = nowInAccountTimeZone().date;
                  try {
                    if (effectiveKind === 'spcc_plan' && onPlanRouteStopChange && facId) {
                      togglePhotosBtn.setAttribute('disabled', 'true');
                      togglePhotosBtn.style.opacity = '0.6';
                      const saved = await onPlanRouteStopChange(facId, newVal);
                      if (!saved) return;
                      togglePhotosBtn.dataset.current = String(newVal);
                      togglePhotosBtn.style.border = `1px solid ${newVal ? '#059669' : '#D1D5DB'}`;
                      togglePhotosBtn.style.background = newVal ? '#ECFDF5' : '#F9FAFB';
                      const latestFacility = facilities.find(candidate => candidate.id === facId);
                      const facilityHistoryLine = latestFacility?.photos_taken
                        ? `Facility record: photos on file${latestFacility.field_visit_date ? ` since ${new Date(latestFacility.field_visit_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}`
                        : newVal
                          ? 'Facility record: photos on file'
                          : 'Facility record: no photos on file yet';
                      togglePhotosBtn.innerHTML = `
                        <span style="font-size: 16px;">${newVal ? '✅' : '📷'}</span>
                        <div>
                          <div style="color: ${newVal ? '#059669' : '#6B7280'}; font-weight: 600;">
                            ${newVal ? 'Done on This Outing' : 'Complete This Route Stop'}
                          </div>
                          <div style="font-size: 10px; color: #6B7280; margin-top: 1px;">${facilityHistoryLine}</div>
                        </div>
                      `;
                      return;
                    }

                    // When marking photos taken, also set visit date to today
                    const updateData: any = { photos_taken: newVal };
                    if (newVal) {
                      updateData.field_visit_date = today;
                    }
                    const applyPhotoToggleUI = () => {
                      togglePhotosBtn.dataset.current = String(newVal);
                      togglePhotosBtn.style.border = `1px solid ${newVal ? '#059669' : '#D1D5DB'}`;
                      togglePhotosBtn.style.background = newVal ? '#ECFDF5' : '#F9FAFB';
                      const visitLabel = newVal ? `<div style="font-size: 10px; color: #6B7280; margin-top: 1px;">Visited: ${new Date(today + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</div>` : '';
                      togglePhotosBtn.innerHTML = `
                        <span style="font-size: 16px;">${newVal ? '✅' : '📷'}</span>
                        <div>
                          <div style="color: ${newVal ? '#059669' : '#6B7280'}; font-weight: 600;">
                            ${newVal ? 'Photos Taken' : 'Mark Photos Taken'}
                          </div>
                          ${visitLabel}
                        </div>
                      `;
                      if (onFacilityPatch && facId) {
                        onFacilityPatch(facId, updateData);
                      } else if (onFacilitiesChange) {
                        onFacilitiesChange();
                      }
                    };

                    if (isOfflineNow() && facId) {
                      await enqueueFacilityPatch({
                        accountId: accountId || '',
                        facilityId: facId,
                        facilityName: facility.name,
                        patch: updateData,
                        label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
                      });
                      applyPhotoToggleUI();
                      return;
                    }

                    try {
                      const { error } = await supabase
                        .from('facilities')
                        .update(updateData)
                        .eq('id', facId);
                      if (error) throw error;
                      applyPhotoToggleUI();
                    } catch (err) {
                      if (facId && isOfflineOrNetworkError(err)) {
                        await enqueueFacilityPatch({
                          accountId: accountId || '',
                          facilityId: facId,
                          facilityName: facility.name,
                          patch: updateData,
                          label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
                        });
                        applyPhotoToggleUI();
                        return;
                      }
                      throw err;
                    }
                  } catch (err) {
                    console.error('Error toggling photos_taken:', err);
                  } finally {
                    togglePhotosBtn.removeAttribute('disabled');
                    togglePhotosBtn.style.opacity = '1';
                  }
                });
              }
            });

            // Bind popup first
            marker.bindPopup(popupContent);

            // Add click handler to check for overlapping markers
            marker.on('click', (e) => {
              const overlappingIndexes = findOverlappingMarkers(markerKey);
              if (overlappingIndexes.length > 1) {
                // Multiple markers at this location - spiderfy them
                L.DomEvent.stopPropagation(e as any);
                L.DomEvent.preventDefault(e as any);
                spiderfyMarkers(overlappingIndexes, marker.getLatLng());
              }
              // For single marker, let default Leaflet behavior handle the popup
            });

            // Add context menu support (right-click on desktop)
            marker.on('contextmenu', (e) => {
              L.DomEvent.stopPropagation(e as any);
              L.DomEvent.preventDefault(e as any);
              const fullFacility = latestFacilityData;
              if (fullFacility) {
                setContextMenu({
                  x: (e.originalEvent as MouseEvent).clientX,
                  y: (e.originalEvent as MouseEvent).clientY,
                  facility: fullFacility
                });
              }
            });

            // Add long-press support (mobile)
            const markerElement = marker.getElement();
            if (markerElement) {
              markerElement.addEventListener('touchstart', (e) => {
                longPressTimerRef.current = setTimeout(() => {
                  const touch = (e as TouchEvent).touches[0];
                  const fullFacility = latestFacilityData;
                  if (fullFacility) {
                    setContextMenu({
                      x: touch.clientX,
                      y: touch.clientY,
                      facility: fullFacility
                    });
                  }
                }, 600);
              });

              markerElement.addEventListener('touchmove', () => {
                if (longPressTimerRef.current) {
                  clearTimeout(longPressTimerRef.current);
                  longPressTimerRef.current = null;
                }
              });

              markerElement.addEventListener('touchend', () => {
                if (longPressTimerRef.current) {
                  clearTimeout(longPressTimerRef.current);
                  longPressTimerRef.current = null;
                }
              });
            }
          }
          markersRef.current.set(markerKey, { marker, day: route.day, wasSelectionMode: selectionMode, wasSelected: isSelected });
        });
      });

      // Add markers for ALL facilities (not just those in routes) when NOT hiding completed
      // This allows users to see all facilities while driving, even if they're not in the current route
      // When hideCompletedFacilities is TRUE, this block doesn't execute, so unassigned facilities are hidden
      // In SPCC plan mode, always show this section since externally completed facilities
      // (an inspection concept) are skipped from the external section and need plan-aware rendering
      // Override: when fullscreen search is active OR there are recently-assigned
      // facilities, we ALWAYS render the non-route loop so users can find/add
      // facilities that aren't in the current optimized route. Without this,
      // showOnlyRouteFacilities=true (the default after generating a route) would
      // skip this entire block and the search would have nothing to filter.
      const fullscreenSearchActive = isFullScreen && (searchQuery.trim().length > 0 || recentlyAssignedIds.size > 0);
      if ((!hideCompletedFacilities || effectiveKind === 'spcc_plan' || fullscreenSearchActive) && (!showOnlyRouteFacilities || fullscreenSearchActive)) {
        // Show all other facilities from facilities tab
        facilities.forEach((facility, idx) => {
          // Skip if already shown in route
          if (isFacilityInVisibleRoutes(facility)) return;

          // No coordinates on file — there's nowhere to put the marker, and
          // falling back to 0,0 would drop a pin in the Gulf of Guinea.
          const facilityCoords = getCoords(facility);
          if (!facilityCoords) return;

          // Skip if facility should be hidden by Plan Visibility filter
          // Exception: keep recently-assigned facilities visible.
          if (hideCompletedFacilities && completedFacilityIds.has(facility.id) && !recentlyAssignedIds.has(facility.id)) return;

          // In fullscreen mode with an active search query, only show facilities
          // that match the search string (partial, case-insensitive).
          // Exception: facilities the user just assigned are always kept visible.
          const searchActive = isFullScreen && searchQuery.trim().length > 0;

          // When fullscreenSearchActive but no actual search query (only recently
          // assigned), only show the recently-assigned ones — don't flood the map.
          if (fullscreenSearchActive && !searchActive && !recentlyAssignedIds.has(facility.id)) return;
          const matchesSearch = facility.name.toLowerCase().includes(searchQuery.trim().toLowerCase());
          if (searchActive && !matchesSearch && !recentlyAssignedIds.has(facility.id)) return;

          // Use a unique negative index for non-route facilities to avoid conflicts
          const facilityIndex = -(idx + 1);
          const markerKey = `unassigned:${facility.id}`;
          currentFacilityIndexes.add(markerKey);

          // Check if facility is completed
          const facilityInspections = inspections.filter(i => i.facility_id === facility.id);
          const hasCompletedInspection = isFacilityInspectionCurrent(facility, facilityInspections);
          const isExternalCompletion = facility.spcc_completion_type === 'external' && hasCompletedInspection;

          // In SPCC plan mode, completion is based on plan status, not inspection status
          let hasValidSPCCPlanForNonRoute = false;
          if (effectiveKind === 'spcc_plan') {
            const planResult = getSPCCPlanStatus(facility);
            hasValidSPCCPlanForNonRoute = planResult.status === 'valid' || planResult.status === 'recertified';
          }

          // Off-route markers retain compliance color/status, but never use a
          // check glyph that can be mistaken for current-route completion.
          const hasAnyValidCompletion = false;
          const isManuallyRemoved = facility.day_assignment === -2;

          // Determine marker appearance.
          // Non-route facilities that aren't manually removed or already
          // completed get a well/droplet icon — the old "D2" / "?" badges
          // were confusing because the facility is not actually in the
          // current optimized route. The droplet reads as "well" and is
          // the standard oil-and-gas industry symbol.
          const hasPositiveDayAssignment = facility.day_assignment !== null && facility.day_assignment > 0;
          const wellIconSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="white" stroke="none"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`;
          const markerContent = isManuallyRemoved
            ? `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#DC2626" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`
            : hasAnyValidCompletion
              ? `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
              : hasPositiveDayAssignment
                ? wellIconSvg
                : wellIconSvg;

          // Determine border colors
          let completionBorderColor = '#3B82F6';
          if (effectiveKind === 'spcc_plan') {
            // In plan mode, border color reflects plan status
            completionBorderColor = hasValidSPCCPlanForNonRoute ? '#22C55E' : '#3B82F6';
          } else if (isExternalCompletion) {
            completionBorderColor = '#EAB308';
          }

          const borderColor = hasAnyValidCompletion ? completionBorderColor : 'white';
          const borderWidth = hasAnyValidCompletion ? '5px' : '3px';
          const boxShadow = hasAnyValidCompletion
            ? `0 0 0 3px white, 0 0 0 6px ${completionBorderColor}, 0 4px 6px rgba(0,0,0,0.3)`
            : '0 2px 4px rgba(0,0,0,0.3)';

          const markerSize = hasAnyValidCompletion ? 30 : 36;
          const markerAnchor = hasAnyValidCompletion ? 15 : 18;

          // Background color: use day color for assigned facilities, plan status color in SPCC plan mode, gray otherwise
          let markerBgColor = isManuallyRemoved ? '#9CA3AF' : hasPositiveDayAssignment ? COLORS[(facility.day_assignment! - 1) % COLORS.length] : '#6B7280';
          if (effectiveKind === 'spcc_plan' && !isManuallyRemoved) {
            const planResult = getSPCCPlanStatus(facility);
            if (hasValidSPCCPlanForNonRoute) {
              markerBgColor = '#22C55E'; // Green for valid plans
            } else if (planResult.isUrgent && !planResult.isCompliant) {
              markerBgColor = '#EF4444'; // Red for expired/overdue
            } else if (planResult.isUrgent) {
              markerBgColor = '#F97316'; // Orange for expiring/due soon
            } else {
              markerBgColor = '#6B7280'; // Gray for no plan/no IP date
            }
          }
          const markerOpacity = isManuallyRemoved ? '0.6' : '0.8';

          const markerIcon = L.divIcon({
            html: `<div style="position: relative; background-color: ${markerBgColor}; color: white; width: ${markerSize}px; height: ${markerSize}px; border-radius: 50%; border: ${borderWidth} solid ${borderColor}; box-shadow: ${boxShadow}; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 18px; opacity: ${markerOpacity}; transition: opacity 0.3s ease;">${markerContent}</div>`,
            className: '',
            iconSize: [markerSize, markerSize],
            iconAnchor: [markerAnchor, markerAnchor],
          });

          const marker = L.marker([facilityCoords.lat, facilityCoords.lng], {
            icon: markerIcon,
            opacity: 1,
          }).addTo(mapRef.current!);

          // Show "Add to Route" for unassigned facilities OR any non-route facility
          // when found via search (so the user can add it even if it has a day_assignment
          // that isn't reflected in the current optimized route).
          const isUnassigned = !isManuallyRemoved && !hasAnyValidCompletion;
          const showAddToRoute = (isUnassigned || (isFullScreen && searchQuery.trim().length > 0 && !isFacilityInVisibleRoutes(facility)));

          // Build survey-type-aware status and buttons for non-route popup
          let nonRouteStatusHtml = '';
          let nonRouteBtnLabel = facilityInspections.length > 0 ? `Surveys (${facilityInspections.length})` : 'Survey';
          let nonRouteBtnTitle = facilityInspections.length > 0 ? 'View surveys' : 'Fill Survey';
          let nonRouteInspectionHistoryButtonHtml = '';
          let nonRoutePlanInfoHtml = '';

          if (effectiveKind === 'spcc_plan') {
            const planStatus = getSPCCPlanStatus(facility);
            const statusColors: Record<string, { bg: string; text: string }> = {
              valid: { bg: '#D1FAE5', text: '#065F46' },
              recertified: { bg: '#D1FAE5', text: '#065F46' },
              expiring: { bg: '#FEF3C7', text: '#92400E' },
              renewal_due: { bg: '#FEF3C7', text: '#92400E' },
              expired: { bg: '#FEE2E2', text: '#991B1B' },
              initial_due: { bg: '#FEF3C7', text: '#92400E' },
              initial_overdue: { bg: '#FEE2E2', text: '#991B1B' },
              no_plan: { bg: '#DBEAFE', text: '#1E40AF' },
              no_ip_date: { bg: '#F3F4F6', text: '#6B7280' },
            };
            const statusLabels: Record<string, string> = {
              valid: 'Plan Valid',
              recertified: 'Recertified',
              expiring: 'Expiring',
              renewal_due: 'Recertification Due',
              expired: 'Expired',
              initial_due: 'Due Soon',
              initial_overdue: 'Overdue',
              no_plan: 'Pending',
              no_ip_date: 'No IP Date',
            };
            const colors = statusColors[planStatus.status] || statusColors.no_plan;
            const label = statusLabels[planStatus.status] || planStatus.status;
            nonRouteStatusHtml = `<span style="display: inline-block; padding: 2px 8px; background-color: ${colors.bg}; color: ${colors.text}; border-radius: 9999px; font-size: 11px; font-weight: 600;">${label}</span>`;
            nonRouteBtnLabel = 'Plan Details';
            nonRouteBtnTitle = 'View SPCC plan details';

            // Plan info section
            const peDate = planStatus.peStampDate
              ? planStatus.peStampDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
              : null;
            const recertificationDate = planStatus.recertificationDate
              ? planStatus.recertificationDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
              : null;
            const msgColor = planStatus.isUrgent ? (planStatus.isCompliant ? '#92400E' : '#991B1B') : '#065F46';

            nonRoutePlanInfoHtml = `
              <div style="font-size: 11px; margin-top: 6px; padding: 6px; background: #F9FAFB; border-radius: 6px; border: 1px solid #E5E7EB;">
                <div style="font-weight: 600; margin-bottom: 4px; color: #374151;">SPCC Plan</div>
                <div style="display: flex; flex-direction: column; gap: 2px;">
                  <div style="display: flex; justify-content: space-between;">
                    <span style="color: #6B7280;">Status:</span>
                    <span style="font-weight: 600; color: ${msgColor};">${planStatus.message}</span>
                  </div>
                  ${peDate ? `
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">PE Stamp:</span>
                      <span style="font-weight: 500;">${peDate}</span>
                    </div>
                  ` : ''}
                  ${recertificationDate ? `
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">Recertification:</span>
                      <span style="font-weight: 500;">${recertificationDate}</span>
                    </div>
                  ` : ''}
                  ${!planStatus.hasPlan && facility.first_prod_date ? `
                    <div style="display: flex; justify-content: space-between;">
                      <span style="color: #6B7280;">IP Date:</span>
                      <span style="font-weight: 500;">${formatDate(facility.first_prod_date)}</span>
                    </div>
                  ` : ''}
                  ${facility.spcc_plan_url ? `
                    <div style="margin-top: 2px;">
                      <a href="${facility.spcc_plan_url}" target="_blank" rel="noopener noreferrer" style="color: #2563EB; text-decoration: underline; font-size: 10px;">View Plan Document</a>
                    </div>
                  ` : ''}
                </div>
              </div>
            `;
          } else if (effectiveKind === 'spcc_inspection') {
            const currentDraft = facilityInspections.find(inspection => inspection.status === 'draft');
            nonRouteBtnLabel = currentDraft ? 'Continue Inspection' : 'Add Inspection';
            nonRouteBtnTitle = currentDraft ? 'Continue the saved inspection draft' : 'Start a new SPCC inspection';
            if (facilityInspections.length > 0) {
              nonRouteInspectionHistoryButtonHtml = `
                <button
                  id="inspection-history-btn-${facilityIndex}"
                  style="width: 100%; margin-top: 6px; padding: 7px 8px; background-color: #F3F4F6; color: #1F2937; border: 1px solid #D1D5DB; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 600;"
                >
                  View Inspection History (${facilityInspections.length})
                </button>
              `;
            }
            if (hasAnyValidCompletion) {
              nonRouteStatusHtml = `<span style="display: inline-block; padding: 2px 8px; background-color: #D1FAE5; color: #065F46; border-radius: 9999px; font-size: 11px; font-weight: 600;">Completed</span>`;
            } else {
              nonRouteStatusHtml = `<span style="font-size: 12px; color: #6b7280;">${isManuallyRemoved ? 'Manually Removed' : 'Not in Current Route'}</span>`;
            }
          } else if (effectiveKind === 'ldar' && canAccessLdarMode) {
            const ldarInfo = getFacilityLdarCompliance(facility);
            const badgeBg = ldarInfo.status === 'overdue' || ldarInfo.openLeaksCount > 0 ? '#FEE2E2' : ldarInfo.isUrgent ? '#FEF3C7' : '#CCFBF1';
            const badgeFg = ldarInfo.status === 'overdue' || ldarInfo.openLeaksCount > 0 ? '#991B1B' : ldarInfo.isUrgent ? '#92400E' : '#115E59';
            nonRouteStatusHtml = `<span style="display: inline-block; padding: 2px 8px; background-color: ${badgeBg}; color: ${badgeFg}; border-radius: 9999px; font-size: 11px; font-weight: 600;">${ldarInfo.label}${ldarInfo.openLeaksCount > 0 ? ` (${ldarInfo.openLeaksCount} leak${ldarInfo.openLeaksCount === 1 ? '' : 's'})` : ''}</span>`;
            nonRouteBtnLabel = 'Log LDAR Survey';
            nonRouteBtnTitle = 'Start OGI / AVO LDAR survey';
          } else {
            // All mode
            nonRouteStatusHtml = `<span style="font-size: 12px; color: #6b7280;">${isManuallyRemoved ? 'Manually Removed' : hasAnyValidCompletion ? 'Completed' : 'Not in Current Route'}</span>`;
          }

          // Build field visit quick-actions for non-route facilities in Plans mode
          let nonRouteFieldVisitHtml = '';
          if (effectiveKind === 'spcc_plan' && !isManuallyRemoved) {
            const photosTaken = facility.photos_taken || false;
            const visitDate = facility.field_visit_date || '';

            nonRouteFieldVisitHtml = `
              <div style="margin-top: 4px;">
                <button
                  id="toggle-photos-btn-nr-${idx}"
                  data-facility-id="${facility.id}"
                  data-current="${photosTaken}"
                  style="
                    display: flex; align-items: center; gap: 6px; width: 100%;
                    padding: 8px 10px; border-radius: 6px; border: 1px solid ${photosTaken ? '#059669' : '#D1D5DB'};
                    background: ${photosTaken ? '#ECFDF5' : '#F9FAFB'}; cursor: pointer;
                    font-size: 12px; text-align: left;
                  "
                >
                  <span style="font-size: 16px;">${photosTaken ? '✅' : '📷'}</span>
                  <div>
                    <div style="color: ${photosTaken ? '#059669' : '#6B7280'}; font-weight: 600;">
                      ${photosTaken ? 'Photos Taken' : 'Mark Photos Taken'}
                    </div>
                    ${visitDate ? `<div style="font-size: 10px; color: #6B7280; margin-top: 1px;">Visited: ${new Date(visitDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</div>` : ''}
                  </div>
                </button>
              </div>
            `;
          }

          // Simple popup for non-route facilities
          const popupContent = `
            <div style="min-width: 180px; max-width: 280px;">
              <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px;">${facility.name}</div>
              <div style="margin-bottom: 8px;">
                ${nonRouteStatusHtml}
              </div>
              ${nonRoutePlanInfoHtml}
              ${nonRouteFieldVisitHtml}
              ${showAddToRoute && (result?.routes.length || 0) > 0 ? `
                <div style="margin-bottom: 8px;">
                  <div style="font-size: 11px; color: #6b7280; margin-bottom: 4px;">The route will be re-optimized after adding this stop.</div>
                  <button
                    data-facility-id="${facility.id}"
                    data-facility-name="${facility.name.replace(/"/g, '&quot;')}"
                    data-facility-index="${facilityIndex}"
                    class="assign-day-btn"
                    style="width: 100%; min-height: 44px; padding: 8px 12px; background-color: #2563EB; color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 600; touch-action: manipulation; -webkit-tap-highlight-color: transparent;"
                  >
                    Add to route
                  </button>
                </div>
              ` : ''}
              ${!isManuallyRemoved ? `
                <div style="display: flex; gap: 4px; margin-top: 8px;">
                  <button
                    id="survey-btn-${facilityIndex}"
                    style="flex: 1; padding: 6px 8px; background-color: #059669; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; display: flex; align-items: center; justify-content: center; gap: 4px;"
                    title="${nonRouteBtnTitle}"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M9 11l3 3L22 4"></path>
                      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
                    </svg>
                    ${nonRouteBtnLabel}
                  </button>
                  <button
                    id="navigate-btn-${facilityIndex}"
                    style="flex: 1; padding: 6px 8px; background-color: #2563EB; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500;"
                  >
                    Navigate
                  </button>
                </div>
                ${nonRouteInspectionHistoryButtonHtml}
              ` : ''}
              ${isManuallyRemoved ? `
                <button
                  id="restore-btn-${facilityIndex}"
                  style="width: 100%; padding: 6px 8px; background-color: #10B981; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500; margin-top: 8px;"
                >
                  Restore to Route
                </button>
              ` : ''}
            </div>
          `;

          marker.bindPopup(popupContent);

          // Add event listeners after popup opens
          marker.on('popupopen', () => {
            const surveyBtn = document.getElementById(`survey-btn-${facilityIndex}`);
            const inspectionHistoryBtn = document.getElementById(`inspection-history-btn-${facilityIndex}`);
            const navigateBtn = document.getElementById(`navigate-btn-${facilityIndex}`);
            const restoreBtn = document.getElementById(`restore-btn-${facilityIndex}`);
            // Day-assignment buttons are handled by a global delegated
            // click listener attached once to the map container (see useEffect
            // below). This survives popup recreation and works reliably on
            // mobile where per-popup listeners can be lost during re-renders.

            if (surveyBtn) {
              surveyBtn.addEventListener('click', () => {
                console.log('[RouteMap] Non-route survey button clicked!');
                console.log('[RouteMap] - Facility inspections count:', facilityInspections.length);

                if (surveyTypeKindRef.current === 'spcc_plan') {
                  openFacilityModal(facility);
                } else if (surveyTypeKindRef.current === 'ldar' && canAccessLdarMode) {
                  setLdarSurveyFacility(facility);
                } else if (surveyTypeKindRef.current === 'spcc_inspection') {
                  const currentDraft = facilityInspections.find(inspection => inspection.status === 'draft');
                  openInspectionForm(facility, { initialDraft: currentDraft || null });
                } else if (facilityInspections.length > 0) {
                  // If facility has existing inspections, show the inspections list modal
                  setInspectionsListFacility(facility);
                } else {
                  // No existing inspections, open the survey form directly
                  setSurveyFacility(facility);
                }
                marker.closePopup();
              });
            }

            if (inspectionHistoryBtn) {
              inspectionHistoryBtn.addEventListener('click', () => {
                setInspectionsListFacility(facility);
                marker.closePopup();
              });
            }

            if (navigateBtn) {
              navigateBtn.addEventListener('click', () => {
                setNavigationTarget({
                  latitude: Number(facility.latitude),
                  longitude: Number(facility.longitude),
                  name: facility.name
                });
                marker.closePopup();
              });
            }

            if (restoreBtn) {
              restoreBtn.addEventListener('click', () => {
                handleRestoreFacility(facility);
                marker.closePopup();
              });
            }

            // Field visit quick-action handler for non-route facilities (Plans mode)
            const togglePhotosNR = document.getElementById(`toggle-photos-btn-nr-${idx}`);
            if (togglePhotosNR) {
              togglePhotosNR.addEventListener('click', async () => {
                const facId = togglePhotosNR.dataset.facilityId;
                const current = togglePhotosNR.dataset.current === 'true';
                const newVal = !current;
                const today = nowInAccountTimeZone().date;
                try {
                  const updateData: any = { photos_taken: newVal };
                  if (newVal) {
                    updateData.field_visit_date = today;
                  }
                  const applyNonRoutePhotoToggleUI = () => {
                    togglePhotosNR.dataset.current = String(newVal);
                    togglePhotosNR.style.border = `1px solid ${newVal ? '#059669' : '#D1D5DB'}`;
                    togglePhotosNR.style.background = newVal ? '#ECFDF5' : '#F9FAFB';
                    const visitLabel = newVal ? `<div style="font-size: 10px; color: #6B7280; margin-top: 1px;">Visited: ${new Date(today + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</div>` : '';
                    togglePhotosNR.innerHTML = `
                      <span style="font-size: 16px;">${newVal ? '✅' : '📷'}</span>
                      <div>
                        <div style="color: ${newVal ? '#059669' : '#6B7280'}; font-weight: 600;">
                          ${newVal ? 'Photos Taken' : 'Mark Photos Taken'}
                        </div>
                        ${visitLabel}
                      </div>
                    `;
                    // Silent state patch — keeps user's map view and open popup intact.
                    if (onFacilityPatch && facId) {
                      onFacilityPatch(facId, updateData);
                    } else if (onFacilitiesChange) {
                      onFacilitiesChange();
                    }
                  };

                  if (isOfflineNow() && facId) {
                    await enqueueFacilityPatch({
                      accountId: accountId || '',
                      facilityId: facId,
                      facilityName: facility.name,
                      patch: updateData,
                      label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
                    });
                    applyNonRoutePhotoToggleUI();
                    return;
                  }

                  const { error } = await supabase
                    .from('facilities')
                    .update(updateData)
                    .eq('id', facId);
                  if (error) throw error;
                  applyNonRoutePhotoToggleUI();
                } catch (err) {
                  if (facId && isOfflineOrNetworkError(err)) {
                    const updateData: any = { photos_taken: newVal };
                    if (newVal) {
                      updateData.field_visit_date = today;
                    }
                    await enqueueFacilityPatch({
                      accountId: accountId || '',
                      facilityId: facId,
                      facilityName: facility.name,
                      patch: updateData,
                      label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
                    });
                    togglePhotosNR.dataset.current = String(newVal);
                    togglePhotosNR.style.border = `1px solid ${newVal ? '#059669' : '#D1D5DB'}`;
                    togglePhotosNR.style.background = newVal ? '#ECFDF5' : '#F9FAFB';
                    const visitLabel = newVal ? `<div style="font-size: 10px; color: #6B7280; margin-top: 1px;">Visited: ${new Date(today + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</div>` : '';
                    togglePhotosNR.innerHTML = `
                      <span style="font-size: 16px;">${newVal ? '✅' : '📷'}</span>
                      <div>
                        <div style="color: ${newVal ? '#059669' : '#6B7280'}; font-weight: 600;">
                          ${newVal ? 'Photos Taken' : 'Mark Photos Taken'}
                        </div>
                        ${visitLabel}
                      </div>
                    `;
                    if (onFacilityPatch) {
                      onFacilityPatch(facId, updateData);
                    } else if (onFacilitiesChange) {
                      onFacilitiesChange();
                    }
                    return;
                  }
                  console.error('Error toggling photos_taken:', err);
                }
              });
            }
          });

          facilityPoints.push(L.latLng(Number(facility.latitude), Number(facility.longitude)));
          markersRef.current.set(markerKey, { marker, day: 0, wasSelectionMode: false, wasSelected: false });
        });
      }

      // Add markers for externally completed facilities (not assigned to routes but should be visible)
      // Skip in SPCC plan mode - external completion is an inspection concept, not plan-related
      // These facilities will be handled by the normal non-route section with plan-aware logic
      if (effectiveKind !== 'spcc_plan' && !showOnlyRouteFacilities && facilities && facilities.length > 0) {
        facilities.forEach((facility) => {
          // Only render if:
          // 1. It's externally completed
          // 2. It's not already in a route
          // 3. It's not manually excluded (day_assignment !== -1 or -2)
          const isExternallyCompleted = facility.spcc_completion_type === 'external';
          const isNotInRoute = !isFacilityInVisibleRoutes(facility);
          const isNotExcluded = facility.day_assignment !== -1 && facility.day_assignment !== -2;

          if (isExternallyCompleted && isNotInRoute && isNotExcluded) {
            const markerKey = `external:${facility.id}`;
            currentFacilityIndexes.add(markerKey);

            const currentLat = Number(facility.latitude);
            const currentLng = Number(facility.longitude);

            // Check if should be hidden based on visibility settings
            const shouldBeHidden = hideCompletedFacilities && completedVisibility.hideExternallyCompleted;

            if (!shouldBeHidden) {
              facilityPoints.push(L.latLng(Number(currentLat), Number(currentLng)));
            }

            // Style as externally completed (gray marker with external badge)
            const markerSize = 30;
            const markerAnchor = 15;
            const markerOpacity = shouldBeHidden ? '0.3' : '1';
            const borderColor = '#8B5CF6'; // Purple for external completion
            const markerBgColor = '#9CA3AF'; // Gray background

            const markerIcon = L.divIcon({
              html: `<div style="position: relative; background-color: ${markerBgColor}; color: white; width: ${markerSize}px; height: ${markerSize}px; border-radius: 50%; border: 4px solid ${borderColor}; box-shadow: 0 0 0 3px white, 0 0 0 7px ${borderColor}, 0 4px 6px rgba(0,0,0,0.3); display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 10px; opacity: ${markerOpacity}; transition: opacity 0.3s ease;">
                <span style="font-size: 16px;">✓</span>
              </div>`,
              className: '',
              iconSize: [markerSize, markerSize],
              iconAnchor: [markerAnchor, markerAnchor],
            });

            const marker = L.marker([currentLat, currentLng], {
              icon: markerIcon,
              opacity: shouldBeHidden ? 0.3 : 1,
            }).addTo(mapRef.current!);

            // Add popup
            const popupContent = `
              <div style="min-width: 200px;">
                <div style="font-weight: bold; font-size: 14px; margin-bottom: 8px; color: #111827;">
                  ${facility.name}
                  <span style="display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; background-color: #DDD6FE; color: #5B21B6; border-radius: 9999px; font-size: 10px; font-weight: 600; margin-left: 6px;">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                      <circle cx="12" cy="12" r="10"></circle>
                      <path d="M12 6v6l4 2"></path>
                    </svg>
                    External
                  </span>
                </div>
                <div style="font-size: 12px; color: #6B7280; margin-bottom: 4px;">
                  <strong>Status:</strong> Externally Completed
                </div>
                ${facility.spcc_inspection_date ? `
                  <div style="font-size: 12px; color: #6B7280; margin-bottom: 4px;">
                    <strong>Completed:</strong> ${formatDate(facility.spcc_inspection_date)}
                  </div>
                ` : ''}
                <div style="font-size: 11px; color: #9CA3AF; margin-top: 8px; padding-top: 8px; border-top: 1px solid #E5E7EB;">
                  Not assigned to route
                </div>
              </div>
            `;

            marker.bindPopup(popupContent);
            markersRef.current.set(markerKey, { marker, day: 0, wasSelectionMode: false, wasSelected: false });
          }
        });
      }

      // Remove markers that no longer exist in the result
      markersRef.current.forEach((markerData, facilityIndex) => {
        if (!currentFacilityIndexes.has(facilityIndex)) {
          mapRef.current?.removeLayer(markerData.marker);
          markersRef.current.delete(facilityIndex);
        }
      });

      frameFacilityPointsRef.current = facilityPoints;
      syncFrameCoverage();

      // Redraw polylines (these need to be redrawn as routes change)
      polylinesRef.current.forEach(polyline => {
        mapRef.current?.removeLayer(polyline);
      });
      polylinesRef.current.clear();

      const drawRoutes = async () => {
        for (const route of routesToShow) {
          const color = COLORS[(route.day - 1) % COLORS.length];

          let routeCoords: L.LatLngExpression[];

          // Get current coordinates for active facilities in route (exclude removed/sold and hidden completed)
          const activeFacilities = route.facilities.filter(f => {
            const latestData = findCurrentFacilityForRouteStop(f, facilitiesById, facilities);
            if (latestData && completedFacilityIds.has(latestData.id)) return false;
            if (!latestData) return true;
            return latestData.day_assignment !== -1 && latestData.day_assignment !== -2 && latestData.status !== 'sold';
          });
          // Skip drawing route if all facilities are hidden
          if (activeFacilities.length === 0) continue;

          const facilitiesWithCurrentCoords = activeFacilities.map(f => {
            const latestData = findCurrentFacilityForRouteStop(f, facilitiesById, facilities);
            return {
              latitude: latestData?.latitude ?? f.latitude,
              longitude: latestData?.longitude ?? f.longitude
            };
          });

          if (showRoadRoutes) {
            const locations = [
              { latitude: Number(homeBase.latitude), longitude: Number(homeBase.longitude) },
              ...facilitiesWithCurrentCoords,
              { latitude: Number(homeBase.latitude), longitude: Number(homeBase.longitude) },
            ];

            const geometry = await getRouteGeometry(locations);

            if (geometry && geometry.coordinates.length > 0) {
              routeCoords = geometry.coordinates as L.LatLngExpression[];
            } else {
              routeCoords = [
                [Number(homeBase.latitude), Number(homeBase.longitude)],
                ...facilitiesWithCurrentCoords.map((f) => [f.latitude, f.longitude] as L.LatLngExpression),
                [Number(homeBase.latitude), Number(homeBase.longitude)],
              ];
            }
          } else {
            routeCoords = [
              [Number(homeBase.latitude), Number(homeBase.longitude)],
              ...facilitiesWithCurrentCoords.map((f) => [f.latitude, f.longitude] as L.LatLngExpression),
              [Number(homeBase.latitude), Number(homeBase.longitude)],
            ];
          }

          const polyline = L.polyline(routeCoords, {
            color: color,
            weight: 6,
            opacity: 0.8,
          }).addTo(mapRef.current!);

          polylinesRef.current.set(route.day, polyline);
        }
        setIsLoadingRoutes(false);
      };

      if (showRoadRoutes) {
        setIsLoadingRoutes(true);
      }
      drawRoutes();

      // Default framing matches the facilities button in both map modes.
      // Home base is added to bounds only by the explicit home control.
      const fitBoundsRequested = triggerFitBounds !== lastFitBoundsTriggerRef.current
        && Boolean(triggerFitBounds && triggerFitBounds > 0 && isFullScreen);
      lastFitBoundsTriggerRef.current = triggerFitBounds;
      const shouldFitBounds = !targetCoords && !justNavigatedRef.current && !locationTracking && !navigationMode && (initialLoadRef.current || fitBoundsRequested);

      if (shouldFitBounds && facilityPoints.length > 0) {
        homeOverviewRef.current = false;
        mapRef.current.fitBounds(L.latLngBounds(facilityPoints), { padding: [40, 40], maxZoom: 16, animate: false });
        initialLoadRef.current = false;
        savedMapViewRef.current = null; // Clear saved view when fitting bounds
        console.log('[RouteMap] Fit bounds triggered');
      } else if (savedMapViewRef.current && !targetCoords && !justNavigatedRef.current && !locationTracking && !navigationMode) {
        // Restore saved map view after updating markers in full-screen mode
        // SKIP restoration if we have targetCoords OR just navigated (prevents glitch after "Show on Map")
        console.log('[RouteMap] Restoring map view:', savedMapViewRef.current);
        const savedView = savedMapViewRef.current;

        // Never let a delayed marker redraw undo a newer Find me/target/pan.
        const viewGeneration = locationRequestGenerationRef.current;
        const map = mapRef.current;
        if (mapViewRestoreTimeoutRef.current) clearTimeout(mapViewRestoreTimeoutRef.current);
        mapViewRestoreTimeoutRef.current = setTimeout(() => {
          mapViewRestoreTimeoutRef.current = null;
          if (mapRef.current === map && viewGeneration === locationRequestGenerationRef.current && savedView) {
            mapRef.current.setView(savedView.center, savedView.zoom, {
              animate: false
            });
            console.log('[RouteMap] View restored to:', savedView);
          }
        }, 50);
        // Keep the saved view to restore on next render (e.g., when toggling facility visibility)
      }
    } else {
      // Clear all markers and polylines if no result
      markersRef.current.forEach(markerData => {
        mapRef.current?.removeLayer(markerData.marker);
      });
      markersRef.current.clear();
      frameFacilityPointsRef.current = [];
      syncFrameCoverage();

      polylinesRef.current.forEach(polyline => {
        mapRef.current?.removeLayer(polyline);
      });
      polylinesRef.current.clear();

      // Without facilities, preserve the current view and wait for data rather
      // than centering home base before the user asks for it.
      lastFitBoundsTriggerRef.current = triggerFitBounds;
    }
  }, [result, homeBase, nextRouteDayNumber, selectedDay, onReassignFacility, selectedFacilities, selectionMode, showRoadRoutes, completedVisibility, inspections, settings, facilities, searchQuery, recentlyAssignedIds, triggerFitBounds, surveyType, showOnlyRouteFacilities, isFullScreen, locationTracking, navigationMode, planRouteStopsByFacilityId, routeStatusStopsByScope, routeStatusRunInitialized, onPlanRouteStopChange, planRouteSavingFacilityId, openInspectionForm]);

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

    if (mapRef.current) {
      const userIcon = createUserIcon(navigationMode);

      if (userMarkerRef.current) {
        userMarkerRef.current.setLatLng(latLng);
        userMarkerRef.current.setIcon(userIcon);
        userMarkerRef.current.setPopupContent(popupContent);
      } else {
        userMarkerRef.current = L.marker(latLng, {
          icon: userIcon,
          zIndexOffset: 100
        })
          .addTo(mapRef.current)
          .bindPopup(popupContent);

        // Add click handlers after popup opens
        userMarkerRef.current.on('popupopen', () => {
          const copyBtn = document.getElementById('copy-coords-btn');
          const addFacilityBtn = document.getElementById('add-facility-btn');

          if (copyBtn) {
            copyBtn.addEventListener('click', () => handleCopyCoordinates(latitude, longitude));
          }

          if (addFacilityBtn) {
            addFacilityBtn.addEventListener('click', () => {
              handleOpenAddFacility(latitude, longitude);
              userMarkerRef.current?.closePopup();
            });
          }
        });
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
      const currentDayRoute = result.routes[closest.routeIndex];

      // Get the next facility in the route (skip current, get next one)
      const nextIndex = closest.facilityIndex + 1;

      if (nextIndex < currentDayRoute.facilities.length) {
        const nextRouteFacility = currentDayRoute.facilities[nextIndex];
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
          routeIndex: closest.routeIndex,
          facilityIndex: nextIndex
        });
      } else {
        // At the last facility of the day
        setNextFacility(null);
      }
    } else {
      setNextFacility(null);
    }
  };

  // Update next facility when location changes in navigation mode
  useEffect(() => {
    if (navigationMode && userLocation) {
      findNextFacility(userLocation.lat, userLocation.lng);
    } else {
      setNextFacility(null);
    }
  }, [navigationMode, userLocation, result, facilities]);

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
    let diff = ((targetBearing - currentBearing + 540) % 360) - 180;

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

            // Calculate shortest path to 0 (north)
            let diff = -currentBearing;
            if (diff > 180) diff -= 360;
            if (diff < -180) diff += 360;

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

      // Additional safety: Force bearing to 0 after a delay to ensure it sticks
      setTimeout(() => {
        if (mapRef.current && !navigationMode) {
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

    if (accountId) {
      try {
        await supabase
          .from('user_settings')
          .update({ show_road_routes: nextValue })
          .eq('account_id', accountId);
      } catch (error) {
        console.error('Error saving road routes preference:', error);
      }
    }
  };

  const toggleMultiSelectMode = () => {
    setSelectionMode(current => !current);
    setSelectedFacilities(new Set());
  };

  useEffect(() => {
    if (!isFullScreen) return;

    const handleFullscreenEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;

      if (showMenu) {
        setShowMenu(false);
        return;
      }
      if (showSearch) {
        setShowSearch(false);
        setSearchQuery('');
        setRecentlyAssignedIds(new Set());
        return;
      }
      if (navigationTarget || surveyFacility || spccPlanDetailFacility || ldarDetailFacility || ldarSurveyFacility || inspectionFormState || inspectionsListFacility || showAddFacilityModal) return;

      exitFullscreenMap();
    };

    window.addEventListener('keydown', handleFullscreenEscape);
    return () => window.removeEventListener('keydown', handleFullscreenEscape);
  }, [isFullScreen, locationTracking, navigationMode, navigationTarget, onExitFullscreen, showMenu, showSearch, spccPlanDetailFacility, surveyFacility, ldarDetailFacility, ldarSurveyFacility, inspectionFormState, inspectionsListFacility, showAddFacilityModal]);

  // Helper function to find overlapping markers using pixel distance
  const findOverlappingMarkers = (clickedIndex: string): string[] => {
    const clickedMarkerInfo = markersRef.current.get(clickedIndex);
    if (!clickedMarkerInfo || !mapRef.current) return [clickedIndex];

    const map = mapRef.current;
    const clickedLatLng = clickedMarkerInfo.marker.getLatLng();
    const clickedPoint = map.latLngToContainerPoint(clickedLatLng);
    const overlapping: string[] = [clickedIndex];
    const pixelThreshold = 40; // 40 pixels radius for clustering nearby markers

    markersRef.current.forEach((markerInfo, index) => {
      if (index === clickedIndex) return;

      const markerLatLng = markerInfo.marker.getLatLng();
      const markerPoint = map.latLngToContainerPoint(markerLatLng);

      // Calculate pixel distance using Pythagorean theorem
      const pixelDistance = Math.sqrt(
        Math.pow(clickedPoint.x - markerPoint.x, 2) +
        Math.pow(clickedPoint.y - markerPoint.y, 2)
      );

      if (pixelDistance <= pixelThreshold) {
        overlapping.push(index);
      }
    });

    return overlapping;
  };

  // Unspiderfy markers (restore to original position)
  const unspiderfyMarkers = () => {
    if (spiderfiedMarkers.size === 0) return;

    spiderfiedMarkers.forEach((tempMarker, index) => {
      const originalMarkerInfo = markersRef.current.get(index);
      if (originalMarkerInfo && mapRef.current) {
        // Remove temporary spiderfied marker
        mapRef.current.removeLayer(tempMarker);

        // Restore original marker opacity
        originalMarkerInfo.marker.setOpacity(1);
      }
    });

    // Remove spider lines
    spiderfyLinesRef.current.forEach(line => {
      if (mapRef.current) {
        mapRef.current.removeLayer(line);
      }
    });

    // Remove backdrop
    if (spiderfyBackdropRef.current && mapRef.current) {
      mapRef.current.removeLayer(spiderfyBackdropRef.current);
      spiderfyBackdropRef.current = null;
    }

    spiderfyLinesRef.current = [];
    setSpiderfiedMarkers(new Map());
  };

  // Spiderfy markers (spread them out horizontally)
  const spiderfyMarkers = (overlappingIndexes: string[], centerLatLng: L.LatLng) => {
    if (!mapRef.current) return;

    // First, unspiderfy any existing spiderfied markers
    unspiderfyMarkers();

    if (overlappingIndexes.length <= 1) return;

    const map = mapRef.current;
    const newSpiderfiedMarkers = new Map<string, L.Marker>();

    // Use pixel-based spacing for consistent visual distance regardless of zoom level
    const pixelSpacing = 60; // 60 pixels between markers
    const centerPoint = map.latLngToContainerPoint(centerLatLng);
    const totalPixelWidth = (overlappingIndexes.length - 1) * pixelSpacing;
    const startX = centerPoint.x - (totalPixelWidth / 2);

    // Create glass-like oblong backdrop behind spiderfied markers
    const backdropPadding = 40; // 40 pixels of padding around markers
    const backdropWidthPixels = totalPixelWidth + (backdropPadding * 2);
    const backdropHeightPixels = 60; // Shorter height for oblong shape

    // Generate ellipse points for oblong shape
    const numPoints = 64;
    const ellipsePoints: L.LatLng[] = [];

    for (let i = 0; i < numPoints; i++) {
      const angle = (i / numPoints) * 2 * Math.PI;

      // Calculate point on ellipse in pixel space
      const x = centerPoint.x + (backdropWidthPixels / 2) * Math.cos(angle);
      const y = centerPoint.y + (backdropHeightPixels / 2) * Math.sin(angle);

      // Convert pixel point back to lat/lng
      const point = L.point(x, y);
      const latLng = map.containerPointToLatLng(point);
      ellipsePoints.push(latLng);
    }

    // Create the backdrop as a glass-like oblong polygon with blur effect
    spiderfyBackdropRef.current = L.polygon(ellipsePoints, {
      fillColor: '#ffffff',
      fillOpacity: 0.75,
      color: '#3b82f6',
      weight: 2,
      opacity: 1,
      smoothFactor: 1,
      className: 'spiderfy-glass-backdrop',
      pane: 'overlayPane' // Ensures it's above tile layers but below markers
    }).addTo(map);

    overlappingIndexes.forEach((index, i) => {
      const originalMarkerInfo = markersRef.current.get(index);
      if (!originalMarkerInfo) return;

      // Calculate new position horizontally (left to right) in pixels
      // Then convert back to lat/lng
      const newX = startX + (i * pixelSpacing);
      const newY = centerPoint.y; // Keep same vertical position
      const newPoint = L.point(newX, newY);
      const newLatLng = map.containerPointToLatLng(newPoint);

      // Create a new marker at the spiderfied position
      const spiderfiedMarker = L.marker(newLatLng, {
        icon: originalMarkerInfo.marker.options.icon,
        opacity: 1,
        zIndexOffset: 50
      }).addTo(map);

      // Copy the popup to the new marker with custom options
      const originalPopup = originalMarkerInfo.marker.getPopup();
      if (originalPopup) {
        // Position popup above the markers so they remain visible
        spiderfiedMarker.bindPopup(originalPopup.getContent() as string, {
          offset: L.point(0, -20), // Move popup up above the marker
          autoPan: true,
          autoPanPadding: L.point(50, 80)
        });

        // When spiderfied marker popup opens, trigger the original marker's popupopen handlers
        // This ensures all event listeners (navigate, survey, etc.) are properly attached
        spiderfiedMarker.on('popupopen', () => {
          originalMarkerInfo.marker.fire('popupopen');
        });
      }

      // Add click handler to the spiderfied marker
      spiderfiedMarker.on('click', () => {
        spiderfiedMarker.openPopup();
      });

      // Draw line from center to spiderfied marker
      const line = L.polyline([centerLatLng, newLatLng], {
        color: '#666',
        weight: 1,
        opacity: 0.5,
        dashArray: '4, 4'
      }).addTo(map);

      spiderfyLinesRef.current.push(line);
      newSpiderfiedMarkers.set(index, spiderfiedMarker);

      // Hide original marker
      originalMarkerInfo.marker.setOpacity(0);
    });

    setSpiderfiedMarkers(newSpiderfiedMarkers);
  };

  // Click map to unspiderfy
  useEffect(() => {
    if (!mapRef.current) return;

    const handleMapClick = (e: L.LeafletMouseEvent) => {
      // Check if click was on a marker
      const clickedOnMarker = (e.originalEvent.target as HTMLElement).closest('.leaflet-marker-icon');
      if (!clickedOnMarker && spiderfiedMarkers.size > 0) {
        unspiderfyMarkers();
      }
    };

    mapRef.current.on('click', handleMapClick);

    return () => {
      if (mapRef.current) {
        mapRef.current.off('click', handleMapClick);
      }
    };
  }, [spiderfiedMarkers]);

  const handleBulkReassign = () => {
    if (selectedFacilities.size === 0 || !onBulkReassignFacilities) return;

    onBulkReassignFacilities(Array.from(selectedFacilities), bulkTargetDay);
    setSelectedFacilities(new Set());
    setSelectionMode(false);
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
          setContextMenu(null);
          const removed = await onRemoveFacilityFromRoute(facilityIndex, facilityDay);
          if (removed === false) throw new Error('The route could not be updated.');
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
    }
  };

  const handleRestoreFacility = async (facility: Facility) => {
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
    }
  };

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
                  onClick={() => {
                    setShowMenu(!showMenu);
                    // Close search when opening menu to prevent overlap
                    if (!showMenu) {
                      setShowSearch(false);
                    }
                  }}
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
                          {showRoadRoutes ? 'On' : 'Off'}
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
                disabled={isLoadingRoutes}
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
                      disabled={isLoadingRoutes}
                      className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-gray-700"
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
            {isFullScreen && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    const next = !showSearch;
                    setShowSearch(next);
                    if (!next) {
                      // Closing search — clear query and reset recently-assigned
                      // tracking (the markers that were assigned will stay because
                      // their day_assignment is now set and they survive the normal
                      // non-route rendering path).
                      setSearchQuery('');
                      setRecentlyAssignedIds(new Set());
                    }
                  }}
                  className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md border px-3 py-2 transition-colors touch-manipulation ${showSearch
                    ? 'border-transparent bg-blue-600 text-white hover:bg-blue-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-white dark:hover:bg-gray-600'
                    }`}
                  title="Search facilities"
                  aria-label="Search facilities"
                  aria-pressed={showSearch}
                >
                  <Search className="w-4 h-4" />
                  <span className="hidden sm:inline">Search</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {showSearch && isFullScreen && (
        <div className="shrink-0 px-4 sm:px-6 py-3 bg-gray-100 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 relative z-30">
          <SearchInput
            ref={searchInputRef}
            value={searchQuery}
            onChange={(val) => {
              setSearchQuery(val);
              // When search is cleared, keep recently-assigned facilities
              // visible — they remain in recentlyAssignedIds so the map
              // will still render them on the next effect run.
            }}
            placeholder="Search facilities by name..."
            size="lg"
            autoFocus
          />
          {searchQuery.trim().length > 0 && (
            <p className="text-xs text-gray-500 mt-1 pl-1">
              Showing facilities matching &ldquo;{searchQuery.trim()}&rdquo; — tap a pin to add it to your route
            </p>
          )}
        </div>
      )}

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
                const color = COLORS[(r.day - 1) % COLORS.length];
                const isSelected = bulkTargetDay === r.day;
                return (
                  <button
                    key={r.day}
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
                const newDayNumber = nextRouteDayNumber
                  ?? Math.max(0, ...result.routes.map(route => route.day)) + 1;
                const color = COLORS[(newDayNumber - 1) % COLORS.length];
                const isSelected = bulkTargetDay === newDayNumber;
                return (
                  <button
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
              onClick={handleBulkReassign}
              className="ml-4 min-h-11 px-4 py-1.5 bg-gray-500 text-white rounded-md hover:bg-gray-600 transition-colors text-sm font-semibold"
            >
              Apply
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
        <div
          ref={mapContainerRef}
          className="w-full h-full dark:[filter:invert(0.9)_hue-rotate(180deg)_brightness(0.95)_contrast(0.95)] transition-all duration-200"
          style={{ position: 'relative', zIndex: 0 }}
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
          onClose={() => setLdarDetailFacility(null)}
          onFacilityUpdated={(patch) => {
            if (patch) onFacilityPatch?.(ldarDetailFacility.id, patch);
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
          onClose={() => setLdarSurveyFacility(null)}
          accountId={accountId}
          userId={userId}
          facility={facilitiesById.get(ldarSurveyFacility.id) || ldarSurveyFacility}
          onSaved={async (savedSurvey, patch) => {
            if (patch) onFacilityPatch?.(ldarSurveyFacility.id, patch);
            if (savedSurvey.status === 'completed') {
              await onLdarRouteStopCompleted?.(ldarSurveyFacility.id, savedSurvey.id);
            }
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
            className="fixed inset-0 z-[1200]"
            onClick={() => setContextMenu(null)}
            style={{ pointerEvents: 'none' }}
          />
          <div
            className="fixed bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-300 dark:border-gray-600 overflow-hidden z-[1300]"
            style={{
              left: `${contextMenu.x}px`,
              top: `${contextMenu.y}px`,
              transform: 'translate(-50%, calc(-100% - 20px))',
              minWidth: '240px',
              maxWidth: '280px',
              pointerEvents: 'auto'
            }}
          >
            {/* Arrow pointing down */}
            <div
              className="absolute left-1/2 -translate-x-1/2 w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent border-t-[10px] border-t-white dark:border-t-gray-800"
              style={{
                bottom: '-10px',
                filter: 'drop-shadow(0 2px 1px rgba(0,0,0,0.1))'
              }}
            />

            {/* Header */}
            <div className="px-4 py-3 bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-800 dark:to-gray-900 border-b border-gray-200 dark:border-gray-700">
              <p className="font-semibold text-gray-900 dark:text-white text-base leading-tight">{contextMenu.facility.name}</p>
              <p className="text-xs text-gray-600 dark:text-gray-400 mt-1.5 font-mono">
                {(() => {
                  const c = getCoords(contextMenu.facility);
                  return c ? `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}` : 'No Coordinates';
                })()}
              </p>
            </div>

            {/* Actions */}
            <div className="py-1">
              {contextMenu.facility.day_assignment === -2 ? (
                <button
                  onClick={() => handleRestoreFacility(contextMenu.facility)}
                  className="w-full flex items-center gap-3 px-4 py-3 hover:bg-blue-50 dark:hover:bg-blue-900/30 active:bg-blue-100 transition-colors text-left touch-manipulation"
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900/50">
                    <CheckCircle className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  </div>
                  <span className="text-gray-900 dark:text-white font-medium">Restore to Route</span>
                </button>
              ) : (
                <button
                  onClick={() => handleRemoveFacility(contextMenu.facility)}
                  className="w-full flex items-center gap-3 px-4 py-3 hover:bg-red-50 dark:hover:bg-red-900/30 active:bg-red-100 transition-colors text-left touch-manipulation"
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded-full bg-red-100 dark:bg-red-900/50">
                    <X className="w-5 h-5 text-red-600 dark:text-red-400" />
                  </div>
                  <span className="text-gray-900 dark:text-white font-medium">Remove from Route</span>
                </button>
              )}
              <button
                onClick={() => setContextMenu(null)}
                className="w-full flex items-center gap-3 px-4 py-3 hover:bg-gray-100 dark:hover:bg-gray-700 active:bg-gray-200 transition-colors text-left border-t border-gray-200 dark:border-gray-700 touch-manipulation"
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
          <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] left-4 z-[1000]">
            <button
              type="button"
              onClick={exitFullscreenMap}
              aria-label="Exit fullscreen map"
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg border border-red-700 bg-red-600 px-3 py-2 text-white shadow-lg transition-colors hover:bg-red-700 sm:px-4"
              title="Exit fullscreen map"
            >
              <X className="h-4 w-4" />
              <span className="hidden text-sm font-medium sm:inline">Exit Fullscreen</span>
            </button>
          </div>

          {(isLocating || locationTracking || locationError) && (
            <div className="fixed bottom-[calc(9rem+env(safe-area-inset-bottom))] right-4 z-[1000] max-w-[calc(100vw-2rem)] rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 shadow-lg dark:border-gray-600 dark:bg-gray-800 dark:text-white sm:max-w-sm">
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

          <div className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] right-4 z-[1000] flex items-center gap-2">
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
        <div className={`fixed left-4 right-4 z-[1000] overflow-hidden rounded-lg border-2 border-blue-500 bg-white shadow-xl dark:bg-gray-800 sm:left-auto sm:w-80 sm:max-w-xs ${showSearch
          ? 'top-[calc(9.5rem+env(safe-area-inset-top))]'
          : 'top-[calc(5rem+env(safe-area-inset-top))]'
          }`}>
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
