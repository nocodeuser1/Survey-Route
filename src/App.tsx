import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { MapPin, Home, Route, UserCog, Navigation2, Calendar, Clock, TrendingUp, LogOut, Building2, X, Image, CheckCircle, Sun, Moon, Menu, ClipboardList, User } from 'lucide-react';
import GlobalModeSwitcher, { buildGlobalModeOptions } from './components/GlobalModeSwitcher';
import OfflineIndicator from './components/OfflineIndicator';
import AIAssistantBubble from './components/AIAssistantBubble';
import DeletedFacilitiesAlert from './components/DeletedFacilitiesAlert';
import FacilitiesManager from './components/FacilitiesManager';
import RoutePlanningControls from './components/RoutePlanningControls';
import RouteResults from './components/RouteResults';
import RouteMap from './components/RouteMap';
import SurveyMode from './components/SurveyMode';
import StickyStatsBar from './components/StickyStatsBar';
import { supabase, Facility, HomeBase as HomeBaseType, UserSettings, RoutePlan, Inspection, SurveyType } from './lib/supabase';
import TeamManagement from './components/TeamManagement';
import UserSignatureManagement from './components/UserSignatureManagement';
import InspectionIdentitySettings from './components/InspectionIdentitySettings';
import SignaturePromptBar from './components/SignaturePromptBar';
import DataBackup from './components/DataBackup';
import SettingsTabs, { getSettingsIcon } from './components/SettingsTabs';
import RoutePlanningSettings from './components/RoutePlanningSettings';
import NavigationSettings from './components/NavigationSettings';
import NotificationSettings from './components/NotificationSettings';
import NotificationsPanel from './components/NotificationsPanel';
import SecuritySettings from './components/SecuritySettings';
import ProfileModal from './components/ProfileModal';
import AccountBrandingSettings from './components/AccountBrandingSettings';
import SiteVisitChecklistSettings from './components/SiteVisitChecklistSettings';
import AccountSwitcher from './components/AccountSwitcher';
import ManagementSignatureSettings from './components/ManagementSignatureSettings';
import FacilityDetailModal from './components/FacilityDetailModal';
import SPCCPlanDetailModal from './components/SPCCPlanDetailModal';
import LDARFacilityDetailModal from './components/LDARFacilityDetailModal';
import LDAROverviewModal from './components/LDAROverviewModal';
import LDARReportsModal from './components/LDARReportsModal';
import LdarWalkthrough, { LDAR_WALKTHROUGH_STEP_KEY } from './components/walkthrough/LdarWalkthrough';
import type { WalkthroughScene } from './components/walkthrough/ldarWalkthroughSteps';
import { isWalkthroughActive, setWalkthroughActive } from './lib/walkthroughMode';
import SPCCPlansOverviewModal from './components/SPCCPlansOverviewModal';
import InspectionsOverviewModal from './components/InspectionsOverviewModal';
import InspectionFindingsModal from './components/InspectionFindingsModal';
import { type AIUIAction } from './utils/aiTeammateSkills';
import ReportDisplaySettings from './components/ReportDisplaySettings';
import SPCCExtractionSettings from './components/SPCCExtractionSettings';
import SurveyTypesSettings from './components/SurveyTypesSettings';
import CompletedFacilitiesVisibilityModal, { CompletedVisibility } from './components/CompletedFacilitiesVisibilityModal';
import HomeBaseModal from './components/HomeBaseModal';
import LoadingScreen from './components/LoadingScreen';
import { calculateDistanceMatrix } from './services/osrm';
import { optimizeRoutes, OptimizationResult, OptimizationConstraints, FacilityWithIndex, rebuildDayRoute, calculateDayRoute, recalculateRouteTimes, DailyRoute } from './services/routeOptimizer';
import { useAuth } from './contexts/AuthContext';
import { useAccount, getAccountDisplayName, ALL_APP_TAB_KEYS } from './contexts/AccountContext';
import { useDarkMode } from './contexts/DarkModeContext';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getFacilityInspectionExpiry } from './utils/inspectionUtils';
import { facilityNeedsSPCCPlan } from './utils/spccStatus';
import { facilityNeedsLdarAttention, canUserAccessLdarMode } from './utils/ldar';
import { haversineDistance } from './utils/geoClustering';
import { getCoords, hasCoords } from './utils/coordinates';
import {
  chooseInsertionDay,
  findRouteStop,
  findRouteStopsWithoutFacility,
  normalizeRouteDayIndexes,
  routeStopKey,
  startingSequenceForRebuild,
  withoutRouteStop,
} from './utils/routePlanEdits';
import { useActivityLogger } from './hooks/useActivityLogger';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { useSurveyTypes } from './hooks/useSurveyTypes';
import { useRouteStatusRuns } from './hooks/useRouteStatusRuns';
import RouteStatusCompletionNotice from './components/RouteStatusCompletionNotice';
import {
  replaceFacilitiesForAccount as cacheOfflineFacilitiesForAccount,
  getFacilitiesByAccount as getOfflineFacilities,
  saveRoutePlans as cacheOfflineRoutePlans,
  saveHomeBases as cacheOfflineHomeBases,
  saveAccountSnapshot,
  getAccountSnapshot,
  type OfflineAccountSnapshot,
} from './lib/offlineDb';
import {
  cacheAccountBranding,
  cacheAccountInspections,
  cacheInspectionIdentity,
  cacheSiteVisitChecklistTemplate,
  cacheUserSignatures,
  flushAllOfflineQueues,
  mergeFacilitiesWithOfflineQueue,
  mergeInspectionsWithOfflineQueue,
  onOfflineSyncChange,
  onOfflineSyncCompleted,
} from './lib/offlineSyncEngine';
import { prefetchInspectionTemplate } from './utils/inspectionTemplateCache';
import { normalizeChecklist } from './utils/siteVisitChecklist';

const DEMO_USER_ID = '00000000-0000-0000-0000-000000000001';

type View = 'facilities' | 'configure' | 'route-planning' | 'survey' | 'settings';

type DataLoadMode = 'cold-hydrate' | 'background-revalidate';

interface DataLoadOptions {
  accountId?: string;
  userId?: string;
  mode?: DataLoadMode;
}

const getOfflineScopeKey = (userId: string, accountId: string): string =>
  `${userId}:${accountId}`;

const isActiveFacility = (facility: Facility): boolean => {
  return (
    facility.day_assignment !== -1 &&
    facility.day_assignment !== -2 &&
    facility.status !== 'sold' &&
    facility.status !== 'shut_in'
  );
};

const formatHoursAndMinutes = (minutes: number): string => {
  const roundedMinutes = Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : 0;
  return `${Math.floor(roundedMinutes / 60)}h ${roundedMinutes % 60}m`;
};

/**
 * Returns a discriminator for the active survey type, normalizing both the
 * legacy enum strings ('spcc_inspection' / 'spcc_plan' / 'all') AND new
 * survey_type UUIDs to one of four cases. This lets new custom-type modes
 * coexist with the hardwired SPCC paths without rewriting every call site.
 */
const getSurveyTypeKind = (
  surveyType: string,
  dbSurveyTypes: SurveyType[]
): 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom' => {
  if (surveyType === 'all') return 'all';
  if (surveyType === 'spcc_inspection') return 'spcc_inspection';
  if (surveyType === 'spcc_plan') return 'spcc_plan';
  if (surveyType === 'ldar') return 'ldar';
  const row = dbSurveyTypes.find(t => t.id === surveyType);
  if (row?.system_kind === 'spcc_inspection') return 'spcc_inspection';
  if (row?.system_kind === 'spcc_plan') return 'spcc_plan';
  if (row?.system_kind === 'ldar') return 'ldar';
  if (row) return 'custom';
  // Unknown UUID (e.g. before dbSurveyTypes has loaded) — treat as 'all'.
  return 'all';
};

// Returns the appropriate visit duration based on the active survey type.
//
// Precedence: per-type override (survey_types.visit_duration_minutes) →
// legacy account-wide SPCC settings → facility default → account default.
const getVisitDuration = (
  facility: Facility | undefined,
  settings: UserSettings,
  surveyType: string,
  dbSurveyTypes: SurveyType[]
): number => {
  // Built-in system modes honor Route Planning Settings / Update Route Settings
  // durations directly so user edits aren't shadowed by seeded survey_types defaults.
  const kind = getSurveyTypeKind(surveyType, dbSurveyTypes);
  if (kind === 'spcc_inspection') return settings.inspection_visit_duration_minutes ?? 30;
  if (kind === 'spcc_plan') return settings.plan_visit_duration_minutes ?? 60;
  if (kind === 'ldar') return settings.ldar_visit_duration_minutes ?? 45;

  // Custom survey types use their per-type override
  const row = dbSurveyTypes.find(t => t.id === surveyType);
  if (row?.visit_duration_minutes != null) return row.visit_duration_minutes;

  return facility?.visit_duration_minutes || settings.default_visit_duration_minutes;
};

// An empty placeholder day carries the team that owns it, so team-filtered
// views can still show (and delete) it. Only meaningful while the day is empty;
// days with stops are always filtered by their stops' teams.
type TeamTaggedDailyRoute = DailyRoute & { teamAssignment?: number };

// Shown while a route restored from the device has not been confirmed
// against the server copy yet. Cleared as soon as it is confirmed.
const ROUTE_UNCONFIRMED_MESSAGE = 'This route is still being checked against the latest saved copy. Try again in a moment. If this keeps happening, load the route from Saved Routes.';
const ROUTE_UNCONFIRMED_OFFLINE_MESSAGE = "You're offline. Route changes need a connection so they don't overwrite newer edits made on another device.";
const ROUTE_KEPT_LOCAL_NOTICE = 'Showing the copy of this route saved on this device.';
const NO_CURRENT_ROUTE_MESSAGE = 'There is no longer a current saved route to load.';
/** Drop confirmation-gate messages once the route is confirmed (or settled). */
const withoutRouteConfirmationMessages = (previous: string | null) => (
  previous && [
    ROUTE_UNCONFIRMED_MESSAGE,
    ROUTE_UNCONFIRMED_OFFLINE_MESSAGE,
    ROUTE_KEPT_LOCAL_NOTICE,
    NO_CURRENT_ROUTE_MESSAGE,
  ].some(message => previous.includes(message))
    ? null
    : previous
);

// Helper function to filter optimization results by team. Keep the saved day
// numbers intact: those numbers are persisted assignment keys, not display-only
// positions. Renumbering a filtered Team 2 view made a click on its visible
// "Day 1" mutate the real account-wide Day 1 instead of Team 2's saved day.
const filterOptimizationResultByTeam = (
  result: OptimizationResult | null,
  facilities: Facility[],
  userTeam: number | null
): OptimizationResult | null => {
  if (!result) return null;

  // If user has no team assignment (admin/view all), return full result
  if (userTeam === null) return result;

  // Stable IDs are authoritative. Names are only a compatibility fallback for
  // old saved routes created before route stops carried facility IDs.
  const facilityTeamById = new Map<string, number>();
  const facilityTeamMap = new Map<string, number>();
  const facilitiesByName = new Map<string, Facility[]>();
  facilities.forEach(f => {
    if (f.team_assignment) {
      facilityTeamById.set(f.id, f.team_assignment);
    }
    const matches = facilitiesByName.get(f.name) || [];
    matches.push(f);
    facilitiesByName.set(f.name, matches);
  });
  for (const [name, matches] of facilitiesByName) {
    if (matches.length === 1 && matches[0].team_assignment) {
      facilityTeamMap.set(name, matches[0].team_assignment);
    }
  }

  // Filter routes to only include those with facilities assigned to this team
  const teamRoutes = result.routes.filter(route => {
    // An empty day has no stops to infer its team from. Show it when it is
    // tagged for this team (Add Day, a day emptied by a move) or untagged, so
    // it can be seen and deleted instead of piling up invisibly in plan_data.
    if (route.facilities.length === 0) {
      const emptyDayTeam = (route as TeamTaggedDailyRoute).teamAssignment;
      return emptyDayTeam == null || emptyDayTeam === userTeam;
    }
    // Check if any facility in this route belongs to the user's team
    return route.facilities.some(f => (
      f.id
        ? facilityTeamById.get(f.id) === userTeam
        : facilityTeamMap.get(f.name) === userTeam
    ));
  });

  // Recalculate totals for this team only
  const totalMiles = teamRoutes.reduce((sum, r) => sum + r.totalMiles, 0);
  const totalDriveTime = teamRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
  const totalVisitTime = teamRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
  const totalTime = teamRoutes.reduce((sum, r) => sum + r.totalTime, 0);
  const totalFacilities = teamRoutes.reduce((sum, r) => sum + r.facilities.length, 0);

  return {
    routes: teamRoutes,
    totalDays: teamRoutes.length,
    totalMiles,
    totalFacilities,
    totalDriveTime,
    totalVisitTime,
    totalTime
  };
};

// Helper function to filter facilities by team
const filterFacilitiesByTeam = (
  facilities: Facility[],
  userTeam: number | null
): Facility[] => {
  // If user has no team assignment (admin/view all), return all facilities
  if (userTeam === null) return facilities;

  // Filter to only facilities assigned to this team
  return facilities.filter(f => f.team_assignment === userTeam);
};

type RouteAssignment = {
  facility_id: string;
  day_assignment: number | null;
  team_assignment: number;
};

type SavedRoutePlanData = OptimizationResult & { _routeFacilityIds?: string[] };

type ActivatedRoutePlan = {
  id: string;
  name: string | null;
  plan_data: SavedRoutePlanData;
  settings: UserSettings | null;
  home_base_data: HomeBaseType | null;
  assignments: RouteAssignment[];
};

const parseActivatedRoutePlan = (payload: unknown): ActivatedRoutePlan => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('The activated route response was invalid.');
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.plan_data || typeof record.plan_data !== 'object') {
    throw new Error('The activated route response did not include a saved plan.');
  }
  if (!Array.isArray(record.assignments)) {
    throw new Error('The activated route response did not include assignments.');
  }

  const assignments = record.assignments.map((value): RouteAssignment => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('The activated route returned an invalid assignment.');
    }
    const assignment = value as Record<string, unknown>;
    if (
      typeof assignment.facility_id !== 'string'
      || !Number.isInteger(assignment.day_assignment)
      || Number(assignment.day_assignment) < 1
      || !Number.isInteger(assignment.team_assignment)
      || Number(assignment.team_assignment) < 1
    ) {
      throw new Error('The activated route returned an invalid assignment.');
    }
    return {
      facility_id: assignment.facility_id,
      day_assignment: Number(assignment.day_assignment),
      team_assignment: Number(assignment.team_assignment),
    };
  });

  return {
    id: record.id,
    name: typeof record.name === 'string' ? record.name : null,
    plan_data: record.plan_data as SavedRoutePlanData,
    settings: (record.settings as UserSettings | null) ?? null,
    home_base_data: (record.home_base_data as HomeBaseType | null) ?? null,
    assignments,
  };
};

const mergeDeletedRouteStops = (
  ...groups: Array<Array<{ name: string; day: number }>>
): Array<{ name: string; day: number }> => {
  const unique = new Map<string, { name: string; day: number }>();
  for (const stop of groups.flat()) {
    unique.set(`${stop.day}:${stop.name}`, stop);
  }
  return Array.from(unique.values());
};

const canonicalizeHydratedRoute = async (
  result: SavedRoutePlanData,
  assignments: RouteAssignment[],
  configuredHomeBases: HomeBaseType[],
  fallbackHomeBase: HomeBaseType | null,
  lunchBreakMinutes: number,
): Promise<{
  result: SavedRoutePlanData;
  dropped: Array<{ name: string; day: number }>;
}> => {
  const assignmentByFacilityId = new Map(
    assignments.map(assignment => [assignment.facility_id, assignment]),
  );
  const dropped: Array<{ name: string; day: number }> = [];

  const routes = await Promise.all(result.routes.map(async routeDay => {
    const routeStartTime = routeDay.startTime || '08:00';
    const retainedFacilities = routeDay.facilities.flatMap(routeFacility => {
      const assignment = routeFacility.id
        ? assignmentByFacilityId.get(routeFacility.id)
        : undefined;
      if (!assignment) {
        dropped.push({ name: routeFacility.name, day: routeDay.day });
        return [];
      }
      return [{ ...routeFacility, teamAssignment: assignment.team_assignment }];
    });

    if (retainedFacilities.length === routeDay.facilities.length) {
      return { ...routeDay, facilities: retainedFacilities };
    }
    if (retainedFacilities.length === 0) {
      return {
        ...routeDay,
        facilities: [],
        sequence: [],
        segments: [],
        totalMiles: 0,
        totalDriveTime: 0,
        totalVisitTime: 0,
        totalTime: 0,
        startTime: routeStartTime,
        endTime: routeStartTime,
        lastFacilityDepartureTime: routeStartTime,
      };
    }

    const teamNumber = retainedFacilities[0].teamAssignment || 1;
    const routeHomeBase = configuredHomeBases.find(base => base.team_number === teamNumber)
      ?? fallbackHomeBase
      ?? configuredHomeBases[0];
    if (!routeHomeBase) {
      throw new Error(`Home base for Team ${teamNumber} is missing.`);
    }

    const locations = [routeHomeBase, ...retainedFacilities].map(location => ({
      latitude: Number(location.latitude),
      longitude: Number(location.longitude),
    }));
    if (locations.some(location => !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude))) {
      throw new Error(`Day ${routeDay.day} contains invalid route coordinates.`);
    }

    let distanceMatrix;
    try {
      distanceMatrix = await calculateDistanceMatrix(locations);
    } catch (matrixError) {
      console.warn('[RouteActivation] Road matrix unavailable while removing a deleted stop; using a local estimate.', matrixError);
      const distances = locations.map(from => locations.map(to =>
        haversineDistance(from.latitude, from.longitude, to.latitude, to.longitude)
      ));
      distanceMatrix = {
        distances,
        durations: distances.map(row => row.map(distance => Math.round((distance / 45) * 60))),
      };
    }

    const localFacilities = retainedFacilities.map((facility, index) => ({
      ...facility,
      index: index + 1,
    }));
    const stableIndexByLocal = new Map(
      localFacilities.map((facility, index) => [facility.index, retainedFacilities[index].index]),
    );
    const rebuiltRoute = calculateDayRoute(
      localFacilities,
      localFacilities.map(facility => facility.index),
      distanceMatrix,
      0,
      routeStartTime,
      lunchBreakMinutes,
    );
    return {
      // Keep day-level fields the optimizer does not know about (returnBy…).
      ...routeDay,
      ...rebuiltRoute,
      day: routeDay.day,
      facilities: rebuiltRoute.facilities.map(facility => ({
        ...facility,
        index: stableIndexByLocal.get(facility.index) ?? facility.index,
      })),
      sequence: rebuiltRoute.sequence.map(index => stableIndexByLocal.get(index) ?? index),
    };
  }));

  const authoritativeFacilityIds = new Set(assignments.map(assignment => assignment.facility_id));
  return {
    dropped,
    result: {
      ...result,
      routes,
      totalMiles: routes.reduce((sum, route) => sum + route.totalMiles, 0),
      totalFacilities: routes.reduce((sum, route) => sum + route.facilities.length, 0),
      totalDriveTime: routes.reduce((sum, route) => sum + route.totalDriveTime, 0),
      totalVisitTime: routes.reduce((sum, route) => sum + route.totalVisitTime, 0),
      totalTime: routes.reduce((sum, route) => sum + route.totalTime, 0),
      _routeFacilityIds: Array.isArray(result._routeFacilityIds)
        ? result._routeFacilityIds.filter(facilityId => authoritativeFacilityIds.has(facilityId))
        : undefined,
    },
  };
};

const hydrateSavedRoutePlan = (
  planData: SavedRoutePlanData,
  currentFacilities: Facility[],
  configuredHomeBases: HomeBaseType[],
): {
  result: SavedRoutePlanData;
  assignments: RouteAssignment[];
  deleted: Array<{ name: string; day: number }>;
} => {
  if (!planData || !Array.isArray(planData.routes)) {
    throw new Error('This saved route does not contain a valid stop list.');
  }

  const facilityById = new Map(currentFacilities.map(facility => [facility.id, facility]));
  const facilitiesByName = new Map<string, Facility[]>();
  for (const facility of currentFacilities) {
    const matches = facilitiesByName.get(facility.name) || [];
    matches.push(facility);
    facilitiesByName.set(facility.name, matches);
  }
  const deleted: Array<{ name: string; day: number }> = [];

  const hydratedRoutes = planData.routes.map(routeDay => {
    if (!Array.isArray(routeDay.facilities) || !Number.isInteger(routeDay.day) || routeDay.day < 1) {
      throw new Error('This saved route contains an invalid day or stop list.');
    }
    const hydratedFacilities = routeDay.facilities.map(routeFacility => {
      let currentFacility: Facility | undefined;
      if (routeFacility.id) {
        currentFacility = facilityById.get(routeFacility.id);
      } else {
        const nameMatches = facilitiesByName.get(routeFacility.name) || [];
        if (nameMatches.length > 1) {
          throw new Error(
            `The legacy saved stop "${routeFacility.name}" matches more than one facility. `
            + 'Give those facilities unique names before loading this route.',
          );
        }
        currentFacility = nameMatches[0];
      }

      if (!currentFacility) {
        deleted.push({ name: routeFacility.name, day: routeDay.day });
        return routeFacility;
      }
      return {
        ...routeFacility,
        id: currentFacility.id,
        name: currentFacility.name,
        latitude: Number(currentFacility.latitude),
        longitude: Number(currentFacility.longitude),
        visitDuration: currentFacility.visit_duration_minutes,
      };
    });

    const savedTeam = hydratedFacilities.find(routeFacility =>
      Number.isInteger(routeFacility.teamAssignment)
      && (routeFacility.teamAssignment as number) > 0
    )?.teamAssignment;
    const referenceStop = hydratedFacilities.find(routeFacility =>
      Number.isFinite(Number(routeFacility.latitude))
      && Number.isFinite(Number(routeFacility.longitude))
    );
    let inferredTeam = savedTeam || configuredHomeBases[0]?.team_number || 1;
    if (!savedTeam && referenceStop && configuredHomeBases.length > 1) {
      let nearestDistance = Infinity;
      for (const candidateHomeBase of configuredHomeBases) {
        const distance = haversineDistance(
          Number(referenceStop.latitude),
          Number(referenceStop.longitude),
          Number(candidateHomeBase.latitude),
          Number(candidateHomeBase.longitude),
        );
        if (distance < nearestDistance) {
          nearestDistance = distance;
          inferredTeam = candidateHomeBase.team_number;
        }
      }
    }

    return {
      ...routeDay,
      facilities: hydratedFacilities.map(routeFacility => ({
        ...routeFacility,
        teamAssignment:
          Number.isInteger(routeFacility.teamAssignment)
          && (routeFacility.teamAssignment as number) > 0
            ? routeFacility.teamAssignment
            : inferredTeam,
      })),
    };
  });

  const assignmentsByFacilityId = new Map<string, RouteAssignment>();
  for (const routeDay of hydratedRoutes) {
    for (const routeFacility of routeDay.facilities) {
      if (!routeFacility.id || !facilityById.has(routeFacility.id)) continue;
      if (assignmentsByFacilityId.has(routeFacility.id)) {
        throw new Error(`${routeFacility.name} appears more than once in this saved route.`);
      }
      assignmentsByFacilityId.set(routeFacility.id, {
        facility_id: routeFacility.id,
        day_assignment: routeDay.day,
        team_assignment: routeFacility.teamAssignment || 1,
      });
    }
  }

  return {
    result: { ...planData, routes: hydratedRoutes },
    assignments: Array.from(assignmentsByFacilityId.values()),
    deleted,
  };
};

function App() {
  const { user, supabaseUser, loading: authLoading, signOut } = useAuth();
  const { currentAccount, accounts, accountRole, isAgencyAdmin, allowedModes, canAccessMode, canAccessTab, loading: accountLoading, selectAccount } = useAccount();
  const { isOnline } = useOnlineStatus();

  // Facility & Hub modals opened from the AI Teammate bubble.
  const [aiOpenedFacility, setAiOpenedFacility] = useState<Facility | null>(null);
  const [aiOpenedSpccPlanFacility, setAiOpenedSpccPlanFacility] = useState<Facility | null>(null);
  const [aiOpenedLdarFacility, setAiOpenedLdarFacility] = useState<{
    facility: Facility;
    tab?: 'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory';
  } | null>(null);
  const [aiOpenedHub, setAiOpenedHub] = useState<{
    hub: 'ldar_overview' | 'ldar_reports' | 'spcc_overview' | 'inspections_overview';
    tab?: 'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications';
  } | null>(null);
  const [aiOpenedFindings, setAiOpenedFindings] = useState<{
    inspection: Inspection;
    facility: Facility;
    doneIds: Set<string>;
  } | null>(null);
  const { darkMode, toggleDarkMode } = useDarkMode();
  const navigate = useNavigate();
  const { logTabView, logActivity } = useActivityLogger();
  const [currentView, setCurrentView] = useState<View>(() => {
    const savedView = localStorage.getItem('currentView');
    return (savedView as View) || 'facilities';
  });
  const lastLoadTimeRef = useRef<number>(0);
  const isLoadingDataRef = useRef<boolean>(false);
  const [facilities, setFacilities] = useState<Facility[]>([]);
  // Latest facilities for callbacks that must not re-subscribe on every change.
  const facilitiesStateRef = useRef<Facility[]>(facilities);
  facilitiesStateRef.current = facilities;
  const [homeBase, setHomeBase] = useState<HomeBaseType | null>(null);
  const [homeBases, setHomeBases] = useState<HomeBaseType[]>([]);
  const [teamCount, setTeamCount] = useState(1);
  const [optimizationResult, setOptimizationResult] = useState<OptimizationResult | null>(null);
  const [lastUsedSettings, setLastUsedSettings] = useState<UserSettings | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentRouteId, setCurrentRouteId] = useState<string | null>(null);
  // The loaded route's name, surfaced in the Save dialog so the
  // "Update <name>" / "Save as New" choice is concrete. Kept in sync
  // with currentRouteId everywhere we touch it.
  const [currentRouteName, setCurrentRouteName] = useState<string | null>(null);
  const [routeVersion, setRouteVersion] = useState(0);
  const loadedAccountRef = useRef<string | null>(null);
  const loadedUserRef = useRef<string | null>(null);
  // Selection and data ownership are deliberately separate. During an account
  // switch React still renders the prior account's arrays for one commit; only
  // stateOwnerScopeRef says which account those arrays actually belong to.
  const selectedScopeRef = useRef<string | null>(null);
  const stateOwnerScopeRef = useRef<string | null>(null);
  // The route whose content the server confirmed during this session. A route
  // restored from the device snapshot is not confirmed until loadData's online
  // pass activates the server's current plan, and route writes wait for that.
  const verifiedRouteIdRef = useRef<string | null>(null);
  // Latest values for callbacks created on an earlier render (the edit lock,
  // reconnect handlers). Synced every render.
  const currentRouteIdRef = useRef<string | null>(currentRouteId);
  currentRouteIdRef.current = currentRouteId;
  const loadDataRef = useRef<((options?: DataLoadOptions) => Promise<void>) | null>(null);
  // Throttle for confirmation reloads asked for by refused edits, so a
  // route the server can't confirm never turns into a reload loop.
  const lastRouteConfirmRequestRef = useRef(0);
  // An online pass found the restored route unconfirmed while an inspection
  // form or navigation was open; it re-runs once field work ends.
  const deferredRouteConfirmationRef = useRef(false);
  // Set to the scope key while an online load is still trying to activate the
  // saved route and has not got an authoritative answer. While set, snapshot
  // checkpoints keep the device's last offline route instead of writing null.
  const unconfirmedRouteScopeRef = useRef<string | null>(null);
  const loadGenerationRef = useRef(0);
  const activeDataLoadRef = useRef<{
    generation: number;
    scopeKey: string;
  } | null>(null);
  const renderScopeKey = currentAccount && user
    ? getOfflineScopeKey(user.id, currentAccount.id)
    : null;
  selectedScopeRef.current = renderScopeKey;
  // True while the account this render belongs to is still the selected one.
  // Async route handlers check it after every await so a result computed for
  // account A can never land in account B's state after a switch. It compares
  // the render's own key (not the ref read at entry) so chained calls from an
  // older render are rejected too.
  const isRenderScopeCurrent = () => (
    renderScopeKey !== null && selectedScopeRef.current === renderScopeKey
  );
  const [isFullScreenMap, setIsFullScreenMap] = useState(() => {
    const savedFullScreenMap = localStorage.getItem('isFullScreenMap');
    return savedFullScreenMap === 'true';
  });
  const [mapTargetCoords, setMapTargetCoords] = useState<{ latitude: number; longitude: number } | null>(null);
  const viewingFacilityRef = useRef(false);
  // Every entry point keeps the request until a newer target or Find me replaces it.
  // A fresh object also makes repeated taps on the same facility recenter.
  const showFacilityOnMap = useCallback((latitude: number, longitude: number) => {
    viewingFacilityRef.current = true;
    setMapTargetCoords({ latitude, longitude });
    setCurrentView('route-planning');
    setIsFullScreenMap(true);
  }, []);
  const [showRefreshOptions, setShowRefreshOptions] = useState(false);
  const [triggerFitBounds, setTriggerFitBounds] = useState(0);
  const [deletedFacilities, setDeletedFacilities] = useState<Array<{ name: string; day: number }>>([]);
  const [showDeletedAlert, setShowDeletedAlert] = useState(false);
  // Last set of deleted route stops the alert was shown for, so "Keep All" or
  // closing it does not re-open on every unrelated realtime update.
  const deletedStopsAlertKeyRef = useRef<string | null>(null);
  const [completedVisibility, setCompletedVisibility] = useState<CompletedVisibility>(() => {
    // Load saved visibility for the default survey type ('all')
    const saved = localStorage.getItem('facilityVisibility_all');
    if (saved) {
      try { return JSON.parse(saved); } catch { /* ignore invalid JSON */ }
    }
    return {
      hideAllCompleted: false,
      hideInternallyCompleted: false,
      hideExternallyCompleted: false,
      hideValidPlans: false,
      hideExpiringPlans: false,
    };
  });
  const [navigationMode, setNavigationMode] = useState(false);
  const [locationTracking, setLocationTracking] = useState(false);
  const [inspections, setInspections] = useState<Inspection[]>([]);
  const [userTeamAssignment, setUserTeamAssignment] = useState<number | null>(null);
  const [showVisibilityModal, setShowVisibilityModal] = useState(false);
  const [showHomeBaseModal, setShowHomeBaseModal] = useState(false);
  const exitFullScreenMap = useCallback(() => {
    setNavigationMode(false);
    setLocationTracking(false);
    setIsFullScreenMap(false);
  }, []);
  // When a route action is blocked purely because no home base is configured,
  // we don't dead-end the user on a red banner. We open the Home Base modal
  // with an explanation and remember what they were trying to do, then run it
  // for them once the home base saves. The intent is stored as data (not a
  // closure) so the resume runs against the freshly-loaded home base rather
  // than the stale one captured when the action was blocked.
  type RoutePersistenceMode = 'new' | 'update-current';
  type PendingRouteAction =
    | { kind: 'generate'; settings: UserSettings; persistenceMode: RoutePersistenceMode }
    | {
        kind: 'fromSelection';
        facilityIds: string[];
        sourceSurveyType: string;
        persistenceMode: RoutePersistenceMode;
        settings?: UserSettings;
      };
  const [pendingRouteAction, setPendingRouteAction] = useState<PendingRouteAction | null>(null);
  const [homeBaseModalContext, setHomeBaseModalContext] = useState<string | null>(null);
  // The modal auto-closes ~600ms after a successful save, which can beat the
  // reload that populates homeBase. Without this flag that close would look
  // like a dismissal and discard the action we're about to resume.
  const homeBaseJustSavedRef = useRef(false);
  // Settings tab is persisted in the URL query string so a refresh on
  // (e.g.) the Team tab lands you back on Team rather than the default
  // Route Planning tab. The param is read once on mount and updated
  // whenever the active tab changes via setActiveSettingsTab below.
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeSettingsTab, _setActiveSettingsTabRaw] = useState(
    () => searchParams.get('settingsTab') || 'route-planning',
  );
  const setActiveSettingsTab = (next: string) => {
    _setActiveSettingsTabRaw(next);
    // Mutate the URL in place. We only set the param when in settings
    // view (handled by the useEffect below) — here we just keep it in
    // sync if it's already there.
    const params = new URLSearchParams(searchParams);
    params.set('settingsTab', next);
    setSearchParams(params, { replace: true });
  };
  const [isInspectionFormActive, setIsInspectionFormActive] = useState(false);
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const [showProfileDropdown, setShowProfileDropdown] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 767px)').matches : false,
  );
  const [modeBarExpanded, setModeBarExpanded] = useState<boolean>(false);
  const modeSwitcherNavRef = useRef<HTMLElement>(null);
  const profileDropdownRef = useRef<HTMLDivElement>(null);
  // surveyType is the active route mode. Values:
  //   'all'                          → no filter
  //   'spcc_inspection' / 'spcc_plan' → legacy SPCC enum strings (still accepted)
  //   <UUID>                         → custom or system survey_types.id (new in 2026-05-20)
  const [surveyType, setSurveyType] = useState<string>(() => {
    const saved = localStorage.getItem('surveyType');
    return saved || 'all';
  });
  const [routeFacilityIds, setRouteFacilityIds] = useState<string[] | null>(null);
  const [showOnlyRouteFacilities, setShowOnlyRouteFacilities] = useState(false);

  // Latest committed plan and stop list for whole-plan edits. Handlers run
  // from closures captured at click time; reading these refs when the edit
  // actually starts keeps one edit from replaying a stale copy of the plan
  // over another. Handlers also update them in the same step they commit.
  const optimizationResultRef = useRef<OptimizationResult | null>(optimizationResult);
  optimizationResultRef.current = optimizationResult;
  const routeFacilityIdsRef = useRef<string[] | null>(routeFacilityIds);
  routeFacilityIdsRef.current = routeFacilityIds;
  const commitRoutePlan = (nextResult: OptimizationResult | null) => {
    optimizationResultRef.current = nextResult;
    setOptimizationResult(nextResult);
  };
  const commitRouteFacilityIds = (nextIds: string[] | null) => {
    routeFacilityIdsRef.current = nextIds;
    setRouteFacilityIds(nextIds);
  };

  // One non-reentrant lock for whole-plan route writes (moves, removes, adds,
  // route-list saves, time refreshes). A second edit while one is saving is
  // refused, not queued: a queued edit would carry day numbers and stop
  // positions from before the first edit renumbered the plan.
  const routeEditLockRef = useRef(false);
  const [isRouteEditing, setIsRouteEditing] = useState(false);
  const runRouteEdit = useCallback(async <T,>(
    task: () => Promise<T>,
    { requireConfirmedRoute = true }: { requireConfirmedRoute?: boolean } = {},
  ): Promise<T | undefined> => {
    if (routeEditLockRef.current) {
      setError('Your last route change is still saving. Try again when it finishes.');
      return undefined;
    }
    // A route restored from the device is not saved over until the server
    // has confirmed it. Refuse up front (resolving undefined, which the route
    // list treats as "skip and retry") and only tell the user when they
    // tapped something: the list's passive overrun watcher also lands here.
    const displayedRouteId = currentRouteIdRef.current;
    if (requireConfirmedRoute && displayedRouteId && verifiedRouteIdRef.current !== displayedRouteId) {
      requestRouteConfirmation();
      const userTriggered = (navigator as Navigator & { userActivation?: { isActive: boolean } })
        .userActivation?.isActive ?? true;
      if (userTriggered) {
        setError(navigator.onLine ? ROUTE_UNCONFIRMED_MESSAGE : ROUTE_UNCONFIRMED_OFFLINE_MESSAGE);
      }
      return undefined;
    }
    routeEditLockRef.current = true;
    setIsRouteEditing(true);
    try {
      return await task();
    } finally {
      routeEditLockRef.current = false;
      setIsRouteEditing(false);
    }
  }, []);

  /** Ask loadData to confirm the displayed route, at most every 20 seconds. */
  function requestRouteConfirmation() {
    if (!navigator.onLine) return;
    const now = Date.now();
    if (now - lastRouteConfirmRequestRef.current < 20_000) return;
    lastRouteConfirmRequestRef.current = now;
    void loadDataRef.current?.({ mode: 'background-revalidate' });
  }

  // Auto-collapse the global mode switcher whenever changing top-level views.
  useEffect(() => {
    setModeBarExpanded(false);
  }, [currentView]);

  // Auto-collapse the global mode switcher on outside click or Escape.
  useEffect(() => {
    if (!modeBarExpanded) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        modeSwitcherNavRef.current &&
        event.target instanceof Node &&
        !modeSwitcherNavRef.current.contains(event.target)
      ) {
        setModeBarExpanded(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModeBarExpanded(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modeBarExpanded]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const update = () => setIsMobileViewport(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  // Persist surveyType to localStorage
  useEffect(() => {
    localStorage.setItem('surveyType', surveyType);
  }, [surveyType]);
  const [isLoadingRoutes, setIsLoadingRoutes] = useState(() => {
    // Initialize as loading if we're starting on route-planning view
    const savedView = localStorage.getItem('currentView');
    return savedView === 'route-planning';
  });
  const [isLoadingFacilities, setIsLoadingFacilities] = useState(true); // Always start true to prevent empty flash
  // True once the FIRST Supabase fetch (or its definitive failure) completes.
  // Used to suppress the "Set Your Home Base" prompt during the brief window
  // where cached facilities are restored but homeBase hasn't been fetched yet.
  const [hasLoadedFromNetwork, setHasLoadedFromNetwork] = useState(false);
  const [facilityToEdit, setFacilityToEdit] = useState<Facility | null>(null);
  const [signatureBannerDismissed, setSignatureBannerDismissed] = useState(() => {
    return localStorage.getItem('signatureDeferred') === 'true';
  });
  const [activeSurveyTypeId, setActiveSurveyTypeId] = useState<string | null>(null);

  // Load survey types from database for app-wide filtering
  const {
    surveyTypes: dbSurveyTypes,
    getFieldsForType,
    getSurveyData,
    getCompletionStatus,
    refreshSurveyData,
    loading: surveyTypesLoading,
  } = useSurveyTypes(currentAccount?.id || '');

  // Derived: the active survey_types row, when surveyType is a UUID we recognize.
  // Null for 'all' / legacy SPCC enum strings / unknown UUIDs.
  const activeSurveyTypeRow = useMemo<SurveyType | null>(
    () => dbSurveyTypes.find(t => t.id === surveyType) ?? null,
    [dbSurveyTypes, surveyType]
  );

  // Derived: discriminator that normalizes legacy enums + UUIDs to one of:
  // 'all' | 'spcc_inspection' | 'spcc_plan' | 'custom'.
  // Use this instead of bare string equality for new code paths.
  const surveyTypeKind = useMemo(
    () => getSurveyTypeKind(surveyType, dbSurveyTypes),
    [surveyType, dbSurveyTypes]
  );

  const canAccessLdarMode = canUserAccessLdarMode(allowedModes, isAgencyAdmin || accountRole === 'account_admin');
  const globalModeOptions = useMemo(
    () => buildGlobalModeOptions(dbSurveyTypes, canAccessLdarMode, allowedModes),
    [dbSurveyTypes, canAccessLdarMode, allowedModes],
  );

  // --- LDAR walkthrough --------------------------------------------------
  // Agency owners start it from the agency dashboard (or /app?walkthrough=ldar).
  // While it runs the app is read-only (see lib/walkthroughMode) and the tour
  // shows example records that live only in memory. The step id is kept in
  // sessionStorage so a reload resumes the tour.
  const LDAR_WALKTHROUGH_PREV_KEY = 'sr_walkthrough_ldar_prev';
  const [ldarWalkthroughOn, setLdarWalkthroughOn] = useState<boolean>(() => {
    try {
      if (searchParams.get('walkthrough') === 'ldar') {
        sessionStorage.removeItem(LDAR_WALKTHROUGH_STEP_KEY);
        return true;
      }
      return !!sessionStorage.getItem(LDAR_WALKTHROUGH_STEP_KEY);
    } catch {
      return false;
    }
  });
  const ldarWalkthroughRunning =
    ldarWalkthroughOn && !!user?.isAgencyOwner && canAccessLdarMode && !!currentAccount;

  useEffect(() => {
    if (!ldarWalkthroughRunning) return;
    try {
      if (!sessionStorage.getItem(LDAR_WALKTHROUGH_PREV_KEY)) {
        sessionStorage.setItem(
          LDAR_WALKTHROUGH_PREV_KEY,
          JSON.stringify({ surveyType, currentView, settingsTab: activeSettingsTab }),
        );
      }
    } catch { /* storage unavailable */ }
    if (searchParams.get('walkthrough')) {
      const params = new URLSearchParams(searchParams);
      params.delete('walkthrough');
      setSearchParams(params, { replace: true });
    }
    // Runs once when the tour starts; the values above are the pre-tour state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ldarWalkthroughRunning]);

  // Never leave the app read-only without a tour on screen: drop a stale flag
  // (closed tab mid-demo, or a user who isn't the agency owner).
  useEffect(() => {
    if (authLoading || accountLoading) return;
    if (ldarWalkthroughOn && !ldarWalkthroughRunning) {
      try {
        sessionStorage.removeItem(LDAR_WALKTHROUGH_STEP_KEY);
        sessionStorage.removeItem(LDAR_WALKTHROUGH_PREV_KEY);
      } catch { /* storage unavailable */ }
      setLdarWalkthroughOn(false);
    }
    if (!ldarWalkthroughOn && isWalkthroughActive()) setWalkthroughActive(false);
  }, [authLoading, accountLoading, ldarWalkthroughOn, ldarWalkthroughRunning]);

  const handleLdarWalkthroughScene = (scene: WalkthroughScene) => {
    const ldarRow = dbSurveyTypes.find(t => t.system_kind === 'ldar');
    const ldarId = ldarRow?.id ?? 'ldar';
    if (surveyType !== ldarId) setSurveyType(ldarId);
    // Tour-owned modals replace any LDAR modal the AI bubble had open.
    setAiOpenedHub(null);
    setAiOpenedLdarFacility(null);
    if (scene.kind === 'notifications') {
      setActiveSettingsTab('notifications');
      localStorage.setItem('currentView', 'settings');
      setCurrentView('settings');
    } else if (currentView !== 'facilities') {
      localStorage.setItem('currentView', 'facilities');
      setCurrentView('facilities');
    }
  };

  const handleLdarWalkthroughExit = () => {
    let prev: { surveyType?: string; currentView?: View; settingsTab?: string } | null = null;
    try {
      prev = JSON.parse(sessionStorage.getItem(LDAR_WALKTHROUGH_PREV_KEY) || 'null');
      sessionStorage.removeItem(LDAR_WALKTHROUGH_PREV_KEY);
      sessionStorage.removeItem(LDAR_WALKTHROUGH_STEP_KEY);
    } catch { /* storage unavailable */ }
    setWalkthroughActive(false);
    setLdarWalkthroughOn(false);
    if (prev?.surveyType) setSurveyType(prev.surveyType);
    if (prev?.currentView) {
      if (prev.currentView === 'settings' && prev.settingsTab) setActiveSettingsTab(prev.settingsTab);
      localStorage.setItem('currentView', prev.currentView);
      setCurrentView(prev.currentView);
    }
  };

  // Per-account AI Account Manager access gate:
  // - Agency owners & agency admins: always enabled
  // - Account admins: enabled by default unless toggled off on the account
  // - Regular users: disabled by default unless toggled on by an admin
  const canUseAIAssistant = Boolean(
    user?.isAgencyOwner ||
    isAgencyAdmin ||
    (accountRole === 'account_admin' && currentAccount?.ai_enabled_for_admins !== false) ||
    (accountRole === 'user' && currentAccount?.ai_enabled_for_users === true),
  );

  // Deep links from deadline emails:
  //   /app?facility=<id>&open=ldar|ldar_leaks|spcc_plan|facility&account=<id>
  //   /app?open=ldar_certs|notifications&account=<id>
  // Only links carrying `open` are handled here.
  // Switches to the right account if needed, opens the matching screen, then
  // removes the params so a refresh doesn't reopen it.
  const deepLinkHandledRef = useRef<string | null>(null);
  useEffect(() => {
    const facilityId = searchParams.get('facility');
    const open = searchParams.get('open');
    const accountParam = searchParams.get('account');
    // Links with `modal=` (Excel dashboards) are handled by the effect below.
    if (!open || searchParams.get('modal')) return;
    const isHubLink = !facilityId && (open === 'ldar_certs' || open === 'notifications');
    if (!facilityId && !isHubLink) return;
    if (authLoading || accountLoading || !user || !currentAccount) return;
    const linkKey = `${facilityId ?? ''}|${open ?? ''}|${accountParam ?? ''}`;
    if (deepLinkHandledRef.current === linkKey) return;

    const finish = () => {
      deepLinkHandledRef.current = linkKey;
      const params = new URLSearchParams(searchParams);
      ['facility', 'open', 'account'].forEach((k) => params.delete(k));
      setSearchParams(params, { replace: true });
    };
    // Returns true when a switch was started; the effect reruns on the new account.
    const switchAccountIfNeeded = async (targetAccountId: string | null | undefined) => {
      if (!targetAccountId || targetAccountId === currentAccount.id) return false;
      if (!accounts.some((a) => a.id === targetAccountId)) return false;
      return await selectAccount(targetAccountId);
    };

    let cancelled = false;
    void (async () => {
      if (isHubLink) {
        if (await switchAccountIfNeeded(accountParam)) return;
        if (cancelled) return;
        if (open === 'notifications') {
          setCurrentView('settings');
          finish();
          // After finish() so the tab param isn't overwritten by the cleanup.
          _setActiveSettingsTabRaw('notifications');
        } else {
          setCurrentView('facilities');
          if (canAccessLdarMode) setAiOpenedHub({ hub: 'ldar_overview', tab: 'certifications' });
          finish();
        }
        return;
      }

      const { data: fac, error } = await supabase
        .from('facilities')
        .select('*')
        .eq('id', facilityId)
        .maybeSingle();
      if (cancelled) return;
      if (error || !fac) {
        console.warn('[deep-link] Facility not found or not accessible:', facilityId, error?.message);
        setCurrentView('facilities');
        finish();
        return;
      }
      const facility = fac as Facility;
      if (await switchAccountIfNeeded(facility.account_id)) return;
      if (cancelled) return;
      setCurrentView('facilities');
      if ((open === 'ldar' || open === 'ldar_leaks') && canAccessLdarMode) {
        setAiOpenedLdarFacility({ facility, tab: open === 'ldar_leaks' ? 'leaks' : 'schedule' });
      } else if (open === 'spcc_plan') {
        setAiOpenedSpccPlanFacility(facility);
      } else {
        setAiOpenedFacility(facility);
      }
      finish();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, authLoading, accountLoading, user, currentAccount?.id, canAccessLdarMode]);

  // Deep-link hydration for clickable Excel dashboard links:
  //   /app?account=<id>&facility=<id>&modal=<general|spcc_plan|ldar|inspection_findings>&tab=<tab>
  const pendingDeepLinkRef = useRef<{
    accountId: string | null;
    facilityId: string | null;
    modal: string;
    tab: string | null;
    switchedAccount: boolean;
  } | null>(null);

  useEffect(() => {
    if (pendingDeepLinkRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const facId = params.get('facility');
    if (!facId) return;
    // Deadline-email links carry `open=` and are handled by the effect above.
    if (params.get('open') && !params.get('modal')) return;
    pendingDeepLinkRef.current = {
      accountId: params.get('account'),
      facilityId: facId,
      modal: params.get('modal') || 'general',
      tab: params.get('tab'),
      switchedAccount: false,
    };
  }, []);

  useEffect(() => {
    const link = pendingDeepLinkRef.current;
    if (!link || !link.facilityId || accountLoading) return;

    if (link.accountId && currentAccount?.id !== link.accountId) {
      if (!link.switchedAccount && accounts.some((a) => a.id === link.accountId)) {
        link.switchedAccount = true;
        void selectAccount(link.accountId);
      }
      return;
    }

    const fac = facilities.find((f) => f.id === link.facilityId);
    if (!fac) return;

    pendingDeepLinkRef.current = null;
    // Strip deep-link query params so a manual reload doesn't re-open the modal.
    try {
      const url = new URL(window.location.href);
      for (const k of ['account', 'facility', 'modal', 'tab', 'field']) url.searchParams.delete(k);
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    } catch {
      // ignore history errors
    }

    if (link.modal === 'ldar' && canAccessLdarMode) {
      setAiOpenedLdarFacility({
        facility: fac,
        tab: (link.tab as any) || 'schedule',
      });
    } else if (link.modal === 'spcc_plan' && canAccessMode('spcc_plan')) {
      setAiOpenedSpccPlanFacility(fac);
    } else if (link.modal === 'inspection_findings' && canAccessMode('spcc_inspection')) {
      void (async () => {
        const latest = inspections
          .filter((ins) => ins.facility_id === fac.id && ins.status === 'completed')
          .sort((a, b) => (b.conducted_at || '').localeCompare(a.conducted_at || ''))[0];
        if (!latest) {
          setAiOpenedFacility(fac);
          return;
        }
        const { data: rows } = await supabase
          .from('inspection_item_followups')
          .select('question_id')
          .eq('inspection_id', latest.id);
        setAiOpenedFindings({
          inspection: latest,
          facility: fac,
          doneIds: new Set((rows ?? []).map((r: any) => String(r.question_id))),
        });
      })();
    } else {
      setAiOpenedFacility(fac);
    }
  }, [accountLoading, accounts, canAccessLdarMode, currentAccount?.id, facilities, inspections, selectAccount]);

  // Guard: keep surveyType inside the user's allowed modes.
  // Restricted users (e.g. LDAR-only) auto-switch to their first allowed mode
  // whenever localStorage or defaults point at 'all' or a disallowed mode.
  useEffect(() => {
    if (authLoading || accountLoading) return;
    if (allowedModes !== null) {
      if (globalModeOptions.length === 0) return;
      const isAllowedDirect = globalModeOptions.some((o) => o.id === surveyType);
      const isAllowedByKind = dbSurveyTypes.some(
        (t) =>
          t.system_kind != null &&
          t.system_kind === surveyType &&
          globalModeOptions.some((o) => o.id === t.id),
      );
      if (!isAllowedDirect && !isAllowedByKind) {
        const fallback = globalModeOptions[0];
        setSurveyType(fallback.id);
        setActiveSurveyTypeId(fallback.isSystem ? null : fallback.id);
      }
      return;
    }
    if (!canAccessLdarMode && (surveyType === 'ldar' || surveyTypeKind === 'ldar')) {
      setSurveyType('all');
    }
  }, [accountLoading, allowedModes, authLoading, canAccessLdarMode, dbSurveyTypes, globalModeOptions, surveyType, surveyTypeKind]);

  // One-shot migration: if localStorage still holds the legacy 'spcc_inspection' /
  // 'spcc_plan' string, swap it for the corresponding system_kind row's UUID so
  // the rest of the app uses a single canonical identifier going forward.
  useEffect(() => {
    if (surveyType !== 'spcc_inspection' && surveyType !== 'spcc_plan' && surveyType !== 'ldar') return;
    if (dbSurveyTypes.length === 0) return;
    const match = dbSurveyTypes.find(t => t.system_kind === surveyType);
    if (match) setSurveyType(match.id);
  }, [dbSurveyTypes, surveyType]);

  // Apply team filtering to optimization results and facilities
  // Default to team 1 if user has no assignment
  const validUserTeam =
    userTeamAssignment && userTeamAssignment >= 1 && userTeamAssignment <= teamCount
      ? userTeamAssignment
      : null;
  const effectiveUserTeam = validUserTeam || (teamCount > 1 ? 1 : null);

  const filteredOptimizationResult = useMemo(() => {
    return filterOptimizationResultByTeam(optimizationResult, facilities, effectiveUserTeam);
  }, [optimizationResult, facilities, effectiveUserTeam]);

  const nextRouteDayNumber = useMemo(
    () => Math.max(0, ...(optimizationResult?.routes.map(route => route.day) ?? [])) + 1,
    [optimizationResult],
  );

  const filteredFacilities = useMemo(() => {
    // For Route Planning and Survey Mode, filter by team
    // For Facilities tab, we want to show all facilities
    return filterFacilitiesByTeam(facilities, effectiveUserTeam);
  }, [facilities, effectiveUserTeam]);
  const visibleHomeBase = useMemo(
    () => (
      effectiveUserTeam !== null
        ? homeBases.find(base => base.team_number === effectiveUserTeam) ?? homeBase
        : homeBase
    ),
    [effectiveUserTeam, homeBases, homeBase],
  );

  useEffect(() => {
    console.log('[App] Account loading state changed:', {
      accountLoading,
      hasCurrentAccount: !!currentAccount,
      currentAccountId: currentAccount?.id
    });
    // If account loading finished but there's no account, clear the facilities
    // loading flag so the "No Account Access" screen can render instead of
    // hanging forever on "Loading your workspace…"
    if (!accountLoading && !currentAccount) {
      setIsLoadingFacilities(false);
    }
  }, [accountLoading, currentAccount]);

  // Load saved visibility settings when switching survey type, with sensible defaults for first use
  useEffect(() => {
    const saved = localStorage.getItem(`facilityVisibility_${surveyType}`);
    if (saved) {
      try {
        setCompletedVisibility(JSON.parse(saved));
        return;
      } catch { /* ignore invalid JSON */ }
    }
    // First-time defaults per survey type
    if (surveyTypeKind === 'spcc_inspection') {
      setCompletedVisibility({
        hideAllCompleted: true,
        hideInternallyCompleted: true,
        hideExternallyCompleted: true,
        hideValidPlans: false,
        hideExpiringPlans: false,
      });
    } else if (surveyTypeKind === 'spcc_plan') {
      setCompletedVisibility({
        hideAllCompleted: false,
        hideInternallyCompleted: false,
        hideExternallyCompleted: false,
        hideValidPlans: true,
        hideExpiringPlans: false,
        hideCurrentLdar: false,
      });
    } else if (surveyTypeKind === 'ldar') {
      setCompletedVisibility({
        hideAllCompleted: false,
        hideInternallyCompleted: false,
        hideExternallyCompleted: false,
        hideValidPlans: false,
        hideExpiringPlans: false,
        hideCurrentLdar: true,
      });
    } else {
      // 'all' and 'custom' modes — show everything by default; custom modes do
      // their own completion-based filtering elsewhere.
      setCompletedVisibility({
        hideAllCompleted: false,
        hideInternallyCompleted: false,
        hideExternallyCompleted: false,
        hideValidPlans: false,
        hideExpiringPlans: false,
        hideCurrentLdar: false,
      });
    }
  }, [surveyType, surveyTypeKind]);

  // Recalculate route times when surveyType changes (different modes have different onsite durations)
  const prevSurveyTypeForDurationRef = useRef<string>(surveyType);
  useEffect(() => {
    const surveyTypeChanged = prevSurveyTypeForDurationRef.current !== surveyType;
    prevSurveyTypeForDurationRef.current = surveyType;
    if (!surveyTypeChanged || !optimizationResult || !lastUsedSettings) return;

    const updatedRoutes = optimizationResult.routes.map(route => {
      const routeWithUpdatedDurations = {
        ...route,
        facilities: route.facilities.map(f => {
          const facilityRecord = f.id
            ? facilities.find(facility => facility.id === f.id)
            : facilities.find(facility => facility.name === f.name);
          return {
            ...f,
            visitDuration: getVisitDuration(facilityRecord, lastUsedSettings, surveyType, dbSurveyTypes),
          };
        }),
      };
      return recalculateRouteTimes(routeWithUpdatedDurations, lastUsedSettings.lunch_break_minutes || 0);
    });

    const totalDriveTime = updatedRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
    const totalVisitTime = updatedRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
    const totalTime = updatedRoutes.reduce((sum, r) => sum + r.totalTime, 0);

    commitRoutePlan({
      ...optimizationResult,
      routes: updatedRoutes,
      totalDriveTime,
      totalVisitTime,
      totalTime,
    });
  }, [surveyType, lastUsedSettings, dbSurveyTypes]);

  // Redirect legacy 'configure' view to route-planning + modal
  useEffect(() => {
    if (currentView === 'configure') {
      setCurrentView('route-planning');
      setShowHomeBaseModal(true);
    }
  }, [currentView]);

  // Enforce per-user navigation tab restrictions on the active account
  useEffect(() => {
    if (accountLoading) return;
    if (!canAccessTab(currentView)) {
      const fallbackTab = ALL_APP_TAB_KEYS.find((tab) => canAccessTab(tab)) || 'facilities';
      if (fallbackTab !== currentView) {
        localStorage.setItem('currentView', fallbackTab);
        setCurrentView(fallbackTab);
      }
    }
  }, [accountLoading, canAccessTab, currentView]);

  useEffect(() => {
    const handleNavigateToSettings = () => {
      // Reset to the default tab when programmatically navigating into
      // settings. setActiveSettingsTab also rewrites the URL param so
      // subsequent refreshes land back on this tab.
      setActiveSettingsTab('route-planning');
      setCurrentView('settings');
    };

    window.addEventListener('navigate-to-settings', handleNavigateToSettings);
    return () => {
      window.removeEventListener('navigate-to-settings', handleNavigateToSettings);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Log user login when component mounts and user is authenticated
  useEffect(() => {
    if (user && currentAccount?.id && isOnline) {
      logActivity({
        accountId: currentAccount.id,
        actionType: 'user_login',
        metadata: { login_time: new Date().toISOString() }
      });
    }
  }, [user, currentAccount, logActivity, isOnline]);

  // Log tab views when currentView changes
  useEffect(() => {
    if (currentAccount?.id && isOnline) {
      logTabView(currentAccount.id, currentView);
    }
  }, [currentView, currentAccount, logTabView, isOnline]);

  // Clear loading state when optimization result is available
  useEffect(() => {
    if (optimizationResult) {
      setIsLoadingRoutes(false);
    }
  }, [optimizationResult]);

  // Persist one cohesive, account-scoped recovery point as route state changes.
  // iOS can terminate Safari's WebContent process without firing unload, so
  // saving only in pagehide/beforeunload is not reliable enough. IndexedDB is
  // written during normal use and pagehide merely requests one final checkpoint.
  const persistOfflineAccountSnapshot = useCallback(async () => {
    if (!currentAccount || !user) return;

    const scopeKey = getOfflineScopeKey(user.id, currentAccount.id);
    if (stateOwnerScopeRef.current !== scopeKey) return;

    // A stale realtime callback or superseded request must never make another
    // account's rows durable under the selected account's snapshot key.
    const hasForeignRows = facilities.some(
      (facility) => facility.account_id && facility.account_id !== currentAccount.id
    ) || inspections.some(
      (inspection) => inspection.account_id !== currentAccount.id
    ) || (
      lastUsedSettings?.account_id
      && lastUsedSettings.account_id !== currentAccount.id
    );
    if (hasForeignRows) {
      console.error('[offline] Refusing to persist a mixed-account recovery snapshot');
      return;
    }

    const planData = optimizationResult
      ? (routeFacilityIds !== null
        ? { ...optimizationResult, _routeFacilityIds: routeFacilityIds }
        : optimizationResult)
      : null;

    const routePlan: RoutePlan | null = currentRouteId && planData
      ? {
          id: currentRouteId,
          user_id: user.id,
          upload_batch_id: facilities[0]?.upload_batch_id ?? '',
          plan_data: planData,
          total_days: optimizationResult?.totalDays ?? 0,
          total_miles: optimizationResult?.totalMiles ?? 0,
          total_facilities: optimizationResult?.totalFacilities ?? 0,
          name: currentRouteName || 'Current Route',
          is_last_viewed: true,
          settings: lastUsedSettings,
          home_base_data: homeBase,
          created_at: new Date().toISOString(),
        }
      : null;

    let snapshotRoutePlan = routePlan;
    let snapshotRouteFacilityIds = routeFacilityIds;
    let snapshotShowOnlyRouteFacilities = showOnlyRouteFacilities;
    if (
      routePlan === null
      && optimizationResult === null
      && unconfirmedRouteScopeRef.current === scopeKey
    ) {
      // The online load has not confirmed (or failed to activate) the saved
      // route yet. "No route in memory" is not an answer from the server, so
      // keep the device's offline copy of the route instead of erasing it.
      // Everything else in the snapshot is still refreshed.
      const stored = await getAccountSnapshot(currentAccount.id, user.id);
      if (
        stateOwnerScopeRef.current !== scopeKey
        || unconfirmedRouteScopeRef.current !== scopeKey
      ) {
        return;
      }
      if (stored?.routePlan) {
        snapshotRoutePlan = stored.routePlan;
        snapshotRouteFacilityIds = stored.routeFacilityIds;
        snapshotShowOnlyRouteFacilities = stored.showOnlyRouteFacilities;
      }
    }

    const snapshot: OfflineAccountSnapshot = {
      accountId: currentAccount.id,
      userId: user.id,
      facilities,
      homeBases,
      inspections,
      routePlan: snapshotRoutePlan,
      settings: lastUsedSettings,
      teamCount,
      userTeamAssignment,
      routeFacilityIds: snapshotRouteFacilityIds,
      showOnlyRouteFacilities: snapshotShowOnlyRouteFacilities,
      savedAt: Date.now(),
    };

    await saveAccountSnapshot(snapshot);
  }, [
    currentAccount?.id,
    user?.id,
    facilities,
    homeBases,
    inspections,
    optimizationResult,
    currentRouteId,
    currentRouteName,
    lastUsedSettings,
    homeBase,
    teamCount,
    userTeamAssignment,
    routeFacilityIds,
    showOnlyRouteFacilities,
  ]);

  useEffect(() => {
    const checkpointTimer = window.setTimeout(() => {
      persistOfflineAccountSnapshot().catch((snapshotError) => {
        console.warn('[offline] Unable to save account recovery snapshot:', snapshotError);
      });
    }, 300);

    return () => window.clearTimeout(checkpointTimer);
  }, [persistOfflineAccountSnapshot]);

  // A route in memory (generated, loaded or restored) supersedes the offline
  // copy that was being carried forward while activation was unconfirmed.
  useEffect(() => {
    if (optimizationResult) unconfirmedRouteScopeRef.current = null;
  }, [optimizationResult]);


  useEffect(() => {
    if (
      currentAccount
      && user
      && (
        currentAccount.id !== loadedAccountRef.current
        || user.id !== loadedUserRef.current
      )
    ) {
      const isAccountSwitch = loadedAccountRef.current !== null || loadedUserRef.current !== null;
      const accountId = currentAccount.id;
      const userId = user.id;

      // Invalidate every prior async load before clearing state. A superseded
      // request may still finish at the transport layer, but it can no longer
      // apply setters, clear a newer loading flag, or write another account's
      // cache.
      loadGenerationRef.current += 1;
      activeDataLoadRef.current = null;
      isLoadingDataRef.current = false;
      stateOwnerScopeRef.current = null;
      verifiedRouteIdRef.current = null;
      unconfirmedRouteScopeRef.current = null;
      deletedStopsAlertKeyRef.current = null;
      loadedAccountRef.current = currentAccount.id;
      loadedUserRef.current = user.id;
      lastLoadTimeRef.current = Date.now();

      // CRITICAL on account switch: clear per-account state immediately.
      // Without this, the UI keeps showing the OLD account's facilities /
      // inspections / route until the new account's network fetch
      // completes (~hundreds of ms). User saw this as "I switched to
      // Validus and it's still showing Camino's 150 facilities." DB
      // partitioning is fine — this is purely a UI transition concern.
      //
      // Only clear on an actual account SWITCH, not on the very first
      // load — clearing during the initial mount would race with the
      // stale-while-revalidate cache restore inside loadData().
      if (isAccountSwitch) {
        setFacilities([]);
        setInspections([]);
        setHomeBases([]);
        setHomeBase(null);
        setTeamCount(1);
        setUserTeamAssignment(null);
        setLastUsedSettings(null);
        commitRoutePlan(null);
        setCurrentRouteId(null);
        setCurrentRouteName(null);
        commitRouteFacilityIds(null);
        setShowOnlyRouteFacilities(false);
        // A route operation still running for the previous account must not
        // leave its spinner, error or deleted-stop prompt on this one.
        setIsGenerating(false);
        setError(null);
        setDeletedFacilities([]);
        setShowDeletedAlert(false);
        setShowRefreshOptions(false);
        // Reset the global survey-type filter back to "All" on every
        // account switch. Without this, switching from Camino (where the
        // user may have been in Plans or Inspections mode) into Validus
        // lands the user in the same scoped mode, which felt arbitrary
        // and made the facility list look filtered/empty before they'd
        // touched anything. "All" is the safe, unsurprising landing.
        setSurveyType('all');
      }

      // Set loading state when switching accounts
      setIsLoadingFacilities(true);
      loadData({ accountId, userId, mode: 'cold-hydrate' });
    }
  }, [currentAccount?.id, user?.id]);

  // Reload data when returning to the app (e.g., from agency dashboard)
  useEffect(() => {
    console.log('[useEffect-reload] Checking if need to reload:', {
      hasAccount: !!currentAccount,
      hasResult: !!optimizationResult,
      currentView
    });

    if (currentAccount && user && !optimizationResult && isOnline && !isLoadingDataRef.current) {
      const accountId = currentAccount.id;
      const scopeKey = getOfflineScopeKey(user.id, accountId);
      // Check if we should have a route loaded
      const checkAndLoad = async () => {
        const { data: lastRoutePlan } = await supabase
          .from('route_plans')
          .select('id')
          .eq('account_id', accountId)
          .eq('is_last_viewed', true)
          .maybeSingle();

        if (selectedScopeRef.current !== scopeKey) return;
        console.log('[useEffect-reload] Query result:', { hasLastRoute: !!lastRoutePlan });

        // If there's a saved route but we don't have it loaded, reload data
        if (lastRoutePlan) {
          console.log('[useEffect-reload] Detected saved route not loaded, reloading data');
          loadData({ mode: 'background-revalidate' });
        }
      };
      checkAndLoad();
    }
  }, [currentAccount, user?.id, optimizationResult, isOnline]);

  useEffect(() => {
    if (!currentAccount?.id || !user || !isOnline) return;

    const subscriptionAccountId = currentAccount.id;
    const subscriptionScopeKey = getOfflineScopeKey(user.id, subscriptionAccountId);

    console.log('[App] Setting up real-time subscription for inspections');

    const channel = supabase
      .channel('inspections-changes')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'inspections',
          filter: `account_id=eq.${subscriptionAccountId}`
        },
        async (payload) => {
          console.log('[App] Real-time inspection change:', payload);

          // CRITICAL: Do not update if inspection form is active or in navigation mode
          // This prevents map refresh while user is filling out an inspection
          if (isInspectionFormActive || navigationMode) {
            console.log('[App] Skipping inspection update - form active or navigation mode');
            return;
          }

          const { data: updatedInspections } = await supabase
            .from('inspections')
            .select('*')
            .eq('account_id', subscriptionAccountId)
            .order('conducted_at', { ascending: false });

          if (updatedInspections && selectedScopeRef.current === subscriptionScopeKey) {
            console.log('[App] Updating inspections from real-time:', updatedInspections.length);
            // The inspections prop carries this change to the map; remounting
            // it would throw away the user's zoom, popups and open drawers.
            setInspections(updatedInspections);
          }
        }
      )
      .subscribe();

    return () => {
      console.log('[App] Cleaning up real-time subscription');
      supabase.removeChannel(channel);
    };
  }, [currentAccount?.id, user?.id, isInspectionFormActive, navigationMode, isOnline]);

  // Field work in progress. Read through refs by the facilities channel so a
  // change in these flags never tears down and resubscribes the channel.
  const fieldWorkActiveRef = useRef(false);
  fieldWorkActiveRef.current = isInspectionFormActive || navigationMode;
  // Bumped when a remote facility change means the map should refetch its
  // SPCC plans / LDAR data. RouteMap refetches in place (no remount), so
  // the map keeps its view, popups and any open form.
  const [mapDomainRefreshToken, setMapDomainRefreshToken] = useState(0);
  // A route-relevant remote facility change that arrived during field work.
  // The map refetches once the form closes / navigation ends.
  const deferredMapRefreshRef = useRef(false);
  useEffect(() => {
    if (isInspectionFormActive || navigationMode) return;
    if (deferredMapRefreshRef.current) {
      deferredMapRefreshRef.current = false;
      setMapDomainRefreshToken(prev => prev + 1);
    }
    if (deferredRouteConfirmationRef.current) {
      deferredRouteConfirmationRef.current = false;
      void loadDataRef.current?.({ mode: 'background-revalidate' });
    }
  }, [isInspectionFormActive, navigationMode]);

  // Real-time subscription for facility changes (SPCC plan uploads, status updates, new/deleted)
  useEffect(() => {
    if (!currentAccount?.id || !user || !isOnline) return;

    const subscriptionAccountId = currentAccount.id;
    const subscriptionScopeKey = getOfflineScopeKey(user.id, subscriptionAccountId);

    // INSERT, UPDATE and DELETE are all coalesced into one state update per
    // 750 ms window. Bulk imports and deletes used to apply (and remount the
    // route map) once per row.
    const pendingInserts = new Map<string, Facility>();
    const pendingUpdates = new Map<string, Facility>();
    const pendingDeletes = new Set<string>();
    let flushTimer: number | null = null;
    const isRouteRelevantChange = (before: Facility | undefined, after: Facility) => {
      if (!before) return true;
      return Object.keys(after).some(key => {
        if (key === 'updated_at') return false;
        const a = (before as unknown as Record<string, unknown>)[key];
        const b = (after as unknown as Record<string, unknown>)[key];
        if (a === b) return false;
        if (a && b && typeof a === 'object' && typeof b === 'object') {
          return JSON.stringify(a) !== JSON.stringify(b);
        }
        return true;
      });
    };
    const flushFacilityChanges = () => {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (pendingInserts.size === 0 && pendingUpdates.size === 0 && pendingDeletes.size === 0) return;
      const inserts = new Map(pendingInserts);
      const updates = new Map(pendingUpdates);
      const deletes = new Set(pendingDeletes);
      pendingInserts.clear();
      pendingUpdates.clear();
      pendingDeletes.clear();
      if (selectedScopeRef.current !== subscriptionScopeKey) return;
      console.log(`[App] Real-time facility changes: +${inserts.size} ~${updates.size} -${deletes.size}`);
      const current = facilitiesStateRef.current;
      const byId = new Map(current.map(f => [f.id, f]));
      // New and deleted facilities reach the map through the facilities prop
      // (its length change also refetches plans and leaks), so only a change
      // to an existing record needs the inline map rebuilt.
      const routeRelevant = Array.from(updates.values()).some(next =>
        isRouteRelevantChange(byId.get(next.id), next),
      );
      setFacilities(prev => {
        let next = deletes.size > 0 ? prev.filter(f => !deletes.has(f.id)) : prev;
        if (updates.size > 0 || inserts.size > 0) {
          next = next.map(f => {
            // An insert for an id already present (optimistic add) merges.
            const change = updates.get(f.id) ?? inserts.get(f.id);
            return change ? { ...f, ...change } : f;
          });
        }
        if (inserts.size > 0) {
          const present = new Set(next.map(f => f.id));
          const added = Array.from(inserts.values()).filter(f => !present.has(f.id));
          if (added.length > 0) next = [...next, ...added];
        }
        return next;
      });
      if (routeRelevant) {
        if (fieldWorkActiveRef.current) {
          // Don't refetch under an open inspection form or during
          // navigation. Apply the data now and refresh the map afterwards.
          deferredMapRefreshRef.current = true;
        } else {
          setMapDomainRefreshToken(prev => prev + 1);
        }
      }
    };
    const scheduleFlush = () => {
      if (flushTimer === null) flushTimer = window.setTimeout(flushFacilityChanges, 750);
    };

    const facilitiesChannel = supabase
      .channel('facilities-changes')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'facilities',
          filter: `account_id=eq.${subscriptionAccountId}`,
        },
        (payload) => {
          if (selectedScopeRef.current !== subscriptionScopeKey) return;
          if (payload.eventType === 'INSERT') {
            const row = payload.new as Facility;
            // A later INSERT of the same id (backup restore re-inserts) wins
            // over an earlier DELETE in the same window.
            pendingDeletes.delete(row.id);
            pendingUpdates.delete(row.id);
            pendingInserts.set(row.id, { ...(pendingInserts.get(row.id) ?? {}), ...row } as Facility);
            scheduleFlush();
          } else if (payload.eventType === 'UPDATE') {
            const row = payload.new as Facility;
            pendingDeletes.delete(row.id);
            if (pendingInserts.has(row.id)) {
              pendingInserts.set(row.id, { ...pendingInserts.get(row.id)!, ...row });
            } else {
              pendingUpdates.set(row.id, row);
            }
            scheduleFlush();
          } else if (payload.eventType === 'DELETE') {
            const id = (payload.old as { id?: string } | null)?.id;
            if (!id) return;
            // A DELETE after an INSERT/UPDATE of the same id must win.
            pendingInserts.delete(id);
            pendingUpdates.delete(id);
            pendingDeletes.add(id);
            scheduleFlush();
          }
        }
      )
      .subscribe();

    return () => {
      // Inserts and deletes are deferred now, so apply anything still pending
      // (the flush re-checks the scope) instead of silently dropping it.
      flushFacilityChanges();
      supabase.removeChannel(facilitiesChannel);
    };
  }, [currentAccount?.id, user?.id, isOnline]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      const now = Date.now();
      const timeSinceLastLoad = now - lastLoadTimeRef.current;
      console.log('[App] Visibility change', {
        hidden: document.hidden,
        timeSinceLastLoad: Math.round(timeSinceLastLoad / 1000) + 's',
        timestamp: new Date().toISOString(),
        currentView
      });

      if (!document.hidden && currentAccount) {
        // Only do a background refresh if it's been more than 4 hours.
        // In practice, iOS evicts the page from memory when it runs low
        // (cold relaunch) rather than triggering visibilitychange — that
        // case is now handled by the stale-while-revalidate cache restore
        // at the top of loadData(). Here we just keep data fresh over
        // long sessions without interrupting active field work.
        if (isOnline && timeSinceLastLoad > 4 * 60 * 60 * 1000) {
          console.log('[App] Tab visible after 4h+ absence, background refresh');
          lastLoadTimeRef.current = now;
          loadData({ mode: 'background-revalidate' });
        } else {
          console.log('[App] Tab visible, state preserved (no reload)');
        }
      } else if (document.hidden) {
        console.log('[App] Tab hidden, preserving all state including inspections');
        persistOfflineAccountSnapshot().catch((snapshotError) => {
          console.warn('[offline] Final hidden-state checkpoint failed:', snapshotError);
        });
      }
    };

    const handlePageHide = () => {
      // Best effort only. The regular debounced snapshot above is the primary
      // protection because mobile Safari may terminate without an unload event.
      persistOfflineAccountSnapshot().catch((snapshotError) => {
        console.warn('[offline] Final pagehide checkpoint failed:', snapshotError);
      });
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      console.log('[App] Page showing (iOS Safari)', {
        persisted: event.persisted,
        timestamp: new Date().toISOString(),
        currentView
      });
      // CRITICAL: NEVER reload automatically on pageshow
      // This was causing data loss when switching apps on iOS
      if (event.persisted && currentAccount) {
        console.log('[App] Page restored from back-forward cache, state preserved (no reload)');
      }
    };

    // Handle window focus/blur - do nothing, just log for debugging
    const handleFocus = () => {
      console.log('[App] Window focused at', new Date().toISOString(), '(no action taken)');
    };

    const handleBlur = () => {
      console.log('[App] Window blurred at', new Date().toISOString(), '(no action taken)');
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleBlur);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow as EventListener);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleBlur);
    };
  }, [currentAccount?.id, currentView, isOnline, persistOfflineAccountSnapshot]);

  useEffect(() => {
    localStorage.setItem('currentView', currentView);

    // Set loading state and load data when switching to route-planning if we don't have results yet
    if (
      isOnline &&
      currentView === 'route-planning' &&
      !optimizationResult &&
      facilities.length > 0 &&
      !isLoadingDataRef.current
    ) {
      // Check if we actually have a saved route before showing loading
      const checkForSavedRoute = async () => {
        if (currentAccount && user) {
          const accountId = currentAccount.id;
          const scopeKey = getOfflineScopeKey(user.id, accountId);
          const { data: lastRoutePlan } = await supabase
            .from('route_plans')
            .select('id')
            .eq('account_id', accountId)
            .eq('is_last_viewed', true)
            .maybeSingle();

          if (selectedScopeRef.current !== scopeKey) return;
          // If there's a route to load, show loading and trigger loadData
          if (lastRoutePlan) {
            setIsLoadingRoutes(true);
            loadData({ mode: 'background-revalidate' });
          }
        }
      };
      checkForSavedRoute();
    }

    // Check if coordinates were updated and reload if switching to route-planning
    if (isOnline && currentView === 'route-planning') {
      const lastUpdate = localStorage.getItem('facilities_coords_updated');
      if (lastUpdate) {
        loadData({ mode: 'background-revalidate' });
        localStorage.removeItem('facilities_coords_updated');
      }
    }

  }, [currentView, optimizationResult, currentAccount, user?.id, isFullScreenMap, mapTargetCoords, facilities.length, isOnline]);

  // Clear facility viewing state when navigation mode is activated
  useEffect(() => {
    if (navigationMode) {
      viewingFacilityRef.current = false;
      setMapTargetCoords(null);
    }
  }, [navigationMode]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      localStorage.setItem('currentView', currentView);
      localStorage.setItem('isFullScreenMap', String(isFullScreenMap));
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [currentView, isFullScreenMap]);

  // Save fullscreen map state whenever it changes
  useEffect(() => {
    localStorage.setItem('isFullScreenMap', String(isFullScreenMap));
  }, [isFullScreenMap]);

  // Load user's team assignment and account team count
  const loadTeamSettings = async () => {
    if (!currentAccount || !user || !isOnline) return;

    const accountId = currentAccount.id;
    const authUserId = user.authUserId;
    const scopeKey = getOfflineScopeKey(user.id, accountId);

    try {
      // Load team count from settings
      const { data: settings } = await supabase
        .from('user_settings')
        .select('team_count')
        .eq('account_id', accountId)
        .maybeSingle();

      if (settings && selectedScopeRef.current === scopeKey) {
        setTeamCount(settings.team_count || 1);
      }

      // Load user's team assignment from account_users
      const { data: userProfile } = await supabase
        .from('users')
        .select('id')
        .eq('auth_user_id', authUserId)
        .maybeSingle();

      if (selectedScopeRef.current !== scopeKey) return;

      if (userProfile) {
        const { data: accountUser } = await supabase
          .from('account_users')
          .select('team_assignment')
          .eq('user_id', userProfile.id)
          .eq('account_id', accountId)
          .maybeSingle();

        if (accountUser && selectedScopeRef.current === scopeKey) {
          setUserTeamAssignment(accountUser.team_assignment);
        }
      }
    } catch (err) {
      console.error('Error loading team settings:', err);
    }
  };

  // Load team settings when account changes
  useEffect(() => {
    loadTeamSettings();
  }, [currentAccount, user, isOnline]);

  const loadData = async (options: DataLoadOptions = {}) => {
    const accountId = options.accountId ?? currentAccount?.id;
    const userId = options.userId ?? user?.id;
    if (!accountId || !userId) {
      console.log('[loadData] Skipped: no current account/user scope');
      return;
    }

    const scopeKey = getOfflineScopeKey(userId, accountId);
    // An async callback from an effect belonging to the prior account can run
    // after selection changes. Reject it before it can supersede the new load.
    if (selectedScopeRef.current !== scopeKey) {
      console.log('[loadData] Skipped stale account request:', accountId);
      return;
    }

    const loadMode: DataLoadMode = options.mode
      ?? (stateOwnerScopeRef.current === scopeKey
        ? 'background-revalidate'
        : 'cold-hydrate');
    const activeLoad = activeDataLoadRef.current;
    if (activeLoad?.scopeKey === scopeKey) {
      console.log('[loadData] Already loading this account, skipping duplicate call');
      return;
    }

    const generation = ++loadGenerationRef.current;
    activeDataLoadRef.current = { generation, scopeKey };
    isLoadingDataRef.current = true;

    const requestIsCurrent = () => (
      activeDataLoadRef.current?.generation === generation
      && loadGenerationRef.current === generation
      && selectedScopeRef.current === scopeKey
    );
    const finishRequest = () => {
      if (activeDataLoadRef.current?.generation !== generation) return;
      activeDataLoadRef.current = null;
      isLoadingDataRef.current = false;
      // The "Set Your Home Base" prompt is gated on this so it does not flash
      // during either the local-hydration or network-revalidation window.
      setHasLoadedFromNetwork(true);
    };

    const loadStartTime = Date.now();
    console.log(`[loadData] Starting ${loadMode} for account:`, accountId);

    // ── Account snapshot recovery ─────────────────────────────────────────────
    // A route/survey view is an active field session. Restore its last atomic
    // IndexedDB checkpoint regardless of age, then revalidate only when online.
    // This replaces the old 60-second gate that failed after a 15-minute lock.
    let hydratedLocally = false;
    // Only a route the server already confirmed this session is preserved
    // as-is. A route restored from the device snapshot is reconciled with the
    // server's current plan by the activation pass below.
    const verifiedAtStart = verifiedRouteIdRef.current;
    // The route on screen when this load started (refs: reconnect handlers
    // may hold an older loadData closure).
    const displayedRouteIdAtStart = currentRouteIdRef.current;
    const preserveActiveRoute = loadMode === 'background-revalidate'
      && stateOwnerScopeRef.current === scopeKey
      && !!optimizationResult
      && (!currentRouteId || verifiedRouteIdRef.current === currentRouteId);
    // A route on screen (confirmed or not) is never blanked by a failed or
    // empty online pass; it stays visible while edits wait for confirmation.
    let keepDisplayedRoute = loadMode === 'background-revalidate' && !!optimizationResult;

    const applySnapshot = async (snapshot: OfflineAccountSnapshot): Promise<boolean> => {
      const [mergedSnapshotFacilities, mergedSnapshotInspections] = await Promise.all([
        mergeFacilitiesWithOfflineQueue(accountId, snapshot.facilities),
        mergeInspectionsWithOfflineQueue(accountId, snapshot.inspections),
      ]);
      if (!requestIsCurrent()) return false;
      let routeRestored = false;

      stateOwnerScopeRef.current = scopeKey;
      setFacilities(mergedSnapshotFacilities);
      setHomeBases(snapshot.homeBases);
      setInspections(mergedSnapshotInspections);
      setTeamCount(snapshot.teamCount || snapshot.homeBases.length || 1);
      setUserTeamAssignment(snapshot.userTeamAssignment);

      const snapshotRoute = snapshot.routePlan;
      if (snapshotRoute?.plan_data) {
        try {
          const hydrated = hydrateSavedRoutePlan(
            snapshotRoute.plan_data as SavedRoutePlanData,
            mergedSnapshotFacilities,
            snapshot.homeBases,
          );
          const assignmentsByFacilityId = new Map(
            hydrated.assignments.map(assignment => [assignment.facility_id, assignment]),
          );
          setFacilities(mergedSnapshotFacilities.map(facility => {
            const assignment = assignmentsByFacilityId.get(facility.id);
            if (assignment) {
              return {
                ...facility,
                day_assignment: assignment.day_assignment,
                team_assignment: assignment.team_assignment,
              };
            }
            return facility.day_assignment != null && facility.day_assignment > 0
              ? { ...facility, day_assignment: null }
              : facility;
          }));
          commitRoutePlan(hydrated.result);
          setCurrentRouteId(snapshotRoute.id);
          setCurrentRouteName(snapshotRoute.name ?? null);
          setDeletedFacilities(hydrated.deleted);
          setShowDeletedAlert(hydrated.deleted.length > 0);
          setRouteVersion(prev => prev + 1);

          const savedIds = snapshot.routeFacilityIds
            ?? snapshotRoute.plan_data?._routeFacilityIds
            ?? null;
          // Drop ids whose facility no longer exists so a later edit or
          // re-optimize does not fail on a stop deleted while offline.
          const knownFacilityIds = new Set(mergedSnapshotFacilities.map(facility => facility.id));
          commitRouteFacilityIds(savedIds ? savedIds.filter((id: string) => knownFacilityIds.has(id)) : null);
          setShowOnlyRouteFacilities(snapshot.showOnlyRouteFacilities);
          routeRestored = true;
        } catch (snapshotRouteError: any) {
          setError(snapshotRouteError?.message || 'The offline saved route could not be loaded safely.');
          setFacilities(mergedSnapshotFacilities.map(facility =>
            facility.day_assignment != null && facility.day_assignment > 0
              ? { ...facility, day_assignment: null }
              : facility
          ));
          commitRoutePlan(null);
          setCurrentRouteId(null);
          setCurrentRouteName(null);
          commitRouteFacilityIds(null);
          setShowOnlyRouteFacilities(false);
        }
      } else {
        commitRoutePlan(null);
        setCurrentRouteId(null);
        setCurrentRouteName(null);
        commitRouteFacilityIds(null);
        setShowOnlyRouteFacilities(false);
      }

      const routeHomeBaseId = snapshotRoute?.home_base_data?.id;
      const restoredHomeBase = (
        routeHomeBaseId
          ? snapshot.homeBases.find((base) => base.id === routeHomeBaseId)
          : null
      ) ?? snapshot.homeBases[0];
      setHomeBase(restoredHomeBase ?? null);
      setLastUsedSettings(snapshot.settings ?? snapshotRoute?.settings ?? null);
      setIsLoadingFacilities(false);
      setIsLoadingRoutes(false);
      return routeRestored;
    };

    const shouldHydrateSnapshot = loadMode === 'cold-hydrate'
      && (!isOnline || currentView === 'route-planning' || currentView === 'survey');

    if (shouldHydrateSnapshot) {
      try {
        const snapshot = await getAccountSnapshot(accountId, userId);
        if (!requestIsCurrent()) {
          finishRequest();
          return;
        }
        if (snapshot) {
          console.log('[loadData] Restoring account snapshot from', new Date(snapshot.savedAt).toISOString());
          const routeRestored = await applySnapshot(snapshot);
          hydratedLocally = true;
          // Show the restored route instantly, but do not treat it as current:
          // the online pass below still activates the server's plan.
          keepDisplayedRoute = routeRestored;
        }
      } catch (snapshotError) {
        console.warn('[loadData] Account snapshot restore failed:', snapshotError);
      }
    }

    if (!requestIsCurrent()) {
      finishRequest();
      return;
    }

    // Backward-compatible first-run fallback for devices that still only have
    // the v1 normalized facility cache. New route sessions use the atomic v2
    // snapshot because legacy home-base/route user ids were not consistently
    // keyed and cannot be trusted for account recovery.
    if (loadMode === 'cold-hydrate' && !hydratedLocally && !isOnline) {
      try {
        const cachedFacilities = await getOfflineFacilities(accountId);
        if (!requestIsCurrent()) {
          finishRequest();
          return;
        }
        if (cachedFacilities.length > 0) {
          stateOwnerScopeRef.current = scopeKey;
          setFacilities(cachedFacilities);
          hydratedLocally = true;
        }
      } catch (cacheError) {
        console.warn('[loadData] Legacy facility cache restore failed:', cacheError);
      }
      if (!requestIsCurrent()) {
        finishRequest();
        return;
      }
      if (requestIsCurrent()) {
        setIsLoadingFacilities(false);
        setIsLoadingRoutes(false);
      }
    } else if (loadMode === 'cold-hydrate' && !hydratedLocally) {
      // Online Facilities-tab loads retain the prior no-stale-flash behavior.
      setIsLoadingFacilities(true);
    } else if (loadMode === 'background-revalidate') {
      console.log('[loadData] Background refresh; preserving the active workspace');
    }

    if (!isOnline) {
      console.log('[loadData] Offline cold start restored locally; skipping Supabase refresh');
      finishRequest();
      return;
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Show loading state if we're on route-planning view and don't have results yet
    if (!preserveActiveRoute && !keepDisplayedRoute && currentView === 'route-planning' && !optimizationResult && homeBase) {
      setIsLoadingRoutes(true);
    }

    try {
      // Load all data in parallel for faster initial load
      const [
        settingsResult,
        facilitiesResult,
        homeBaseResult,
        inspectionsResult,
        routePlanResult
      ] = await Promise.all([
        supabase
          .from('user_settings')
          .select('*')
          .eq('account_id', accountId)
          .maybeSingle(),
        supabase
          .from('facilities')
          .select('*')
          .eq('account_id', accountId)
          .order('created_at', { ascending: true }),
        supabase
          .from('home_base')
          .select('*')
          .eq('account_id', accountId)
          .order('team_number', { ascending: true }),
        supabase
          .from('inspections')
          .select('*')
          .eq('account_id', accountId)
          .order('conducted_at', { ascending: false }),
        supabase
          .from('route_plans')
          .select('*')
          .eq('account_id', accountId)
          .eq('is_last_viewed', true)
          .maybeSingle()
      ]);

      if (!requestIsCurrent()) return;

      const loadError = settingsResult.error
        || facilitiesResult.error
        || homeBaseResult.error
        || inspectionsResult.error
        || routePlanResult.error;
      if (loadError) {
        throw loadError;
      }

      const settingsData = settingsResult.data;
      const rawFacilitiesData = facilitiesResult.data;
      const homeBaseData = homeBaseResult.data;
      const rawInspectionsData = inspectionsResult.data;
      const lastRoutePlan = routePlanResult.data;

      // Preserve any locally queued offline edits/submissions that have not finished
      // syncing yet so a server refresh can never overwrite or hide offline work.
      const facilitiesData = rawFacilitiesData
        ? await mergeFacilitiesWithOfflineQueue(accountId, rawFacilitiesData)
        : rawFacilitiesData;
      const inspectionsData = rawInspectionsData
        ? await mergeInspectionsWithOfflineQueue(accountId, rawInspectionsData)
        : rawInspectionsData;

      if (!requestIsCurrent()) return;

      const autoRefresh = settingsData?.auto_refresh_route ?? false;
      const currentSettings = settingsData;

      // Activating replaces (and may remount) the route under an open
      // inspection form or navigation. Confirm the restored route once field
      // work ends instead; edits stay paused until then.
      const deferRouteConfirmation = Boolean(lastRoutePlan)
        && keepDisplayedRoute
        && !preserveActiveRoute
        && fieldWorkActiveRef.current;
      if (deferRouteConfirmation) deferredRouteConfirmationRef.current = true;
      const willActivateRoute = Boolean(
        lastRoutePlan && facilitiesData && facilitiesData.length > 0 && !preserveActiveRoute && !deferRouteConfirmation,
      );
      // Until activation answers, "no route in memory" must not overwrite the
      // device's offline route. Set before ownership so the first checkpoint
      // already sees it.
      if (willActivateRoute) {
        unconfirmedRouteScopeRef.current = scopeKey;
      } else if (!lastRoutePlan) {
        // The server authoritatively has no current route.
        unconfirmedRouteScopeRef.current = null;
      }

      // From this point every setter is owned by the validated request. Mark
      // even an empty successful response as hydrated so [] can be persisted
      // as authoritative state instead of being mistaken for "not loaded".
      stateOwnerScopeRef.current = scopeKey;

      cacheOfflineFacilitiesForAccount(accountId, facilitiesData ?? []).catch((cacheError) => {
        console.warn('[offline] Unable to replace account facility cache:', cacheError);
      });

      if (facilitiesData && facilitiesData.length > 0) {
        setFacilities(facilitiesData);
      } else if (!preserveActiveRoute && !keepDisplayedRoute) {
        // A successful, empty online response is authoritative on a normal
        // load. Never let it erase an active route restored for field use.
        setFacilities([]);
      }

      if (homeBaseData && homeBaseData.length > 0) {
        setHomeBases(homeBaseData);
        setHomeBase(homeBaseData[0]);
        setTeamCount(settingsData?.team_count || homeBaseData.length);
        // Cache to IndexedDB for offline use
        cacheOfflineHomeBases(homeBaseData).catch(() => {});
      }

      console.log('[App] Loaded inspections:', {
        count: inspectionsData?.length || 0,
        error: inspectionsResult.error,
        sample: inspectionsData?.slice(0, 3).map(i => ({
          facility_id: i.facility_id,
          status: i.status,
          conducted_at: i.conducted_at
        }))
      });

      if (inspectionsData) {
        setInspections(inspectionsData);
        void cacheAccountInspections(accountId, inspectionsData);
      }

      console.log('[loadData] Route plan query result:', {
        hasRoutePlan: !!lastRoutePlan,
        routeName: lastRoutePlan?.name,
        hasFacilities: facilitiesData && facilitiesData.length > 0,
        facilityCount: facilitiesData?.length || 0
      });

      // The server has no current route, but the device restored one. Settle
      // it once so edits don't wait for a confirmation that never comes: if
      // the route still exists it is confirmed as is; if it was deleted it
      // stays on screen as an unsaved route (saving creates a new one).
      const settleDisplayedRouteWithoutServerCurrent = async (): Promise<boolean> => {
        const displayedId = currentRouteIdRef.current;
        if (!keepDisplayedRoute || !displayedId || verifiedRouteIdRef.current === displayedId) return true;
        const { data: stillSaved, error: stillSavedError } = await supabase
          .from('route_plans')
          .select('id')
          .eq('account_id', accountId)
          .eq('id', displayedId)
          .maybeSingle();
        if (!requestIsCurrent()) return false;
        if (stillSavedError) {
          console.warn('[loadData] Could not check the restored route:', stillSavedError.message);
          return true;
        }
        if (currentRouteIdRef.current !== displayedId) return true;
        unconfirmedRouteScopeRef.current = null;
        if (stillSaved) {
          verifiedRouteIdRef.current = displayedId;
          setError(withoutRouteConfirmationMessages);
        } else {
          currentRouteIdRef.current = null;
          setCurrentRouteId(null);
          setError('This route was deleted from Saved Routes (perhaps on another device). It is still shown here — save it to keep it as a new route.');
        }
        return true;
      };
      if (!lastRoutePlan && !(await settleDisplayedRouteWithoutServerCurrent())) return;

      if (willActivateRoute && lastRoutePlan && facilitiesData) {
        console.log('[loadData] Loading route plan:', lastRoutePlan.name);
        let routeToActivate = lastRoutePlan;
        let activatedRoute: ActivatedRoutePlan | null = null;
        let serverHasNoCurrentRoute = false;

        for (let activationAttempt = 0; activationAttempt < 2; activationAttempt += 1) {
          const { data: activationData, error: activationError } = await supabase.rpc(
            'activate_route_plan_with_assignments',
            {
              target_account_id: accountId,
              target_route_plan_id: routeToActivate.id,
              // Kept for compatibility with the RPC signature. The locked
              // server plan_data, never this client value, is authoritative.
              target_assignments: [],
              target_require_current: true,
            },
          );
          if (!requestIsCurrent()) return;

          if (!activationError) {
            try {
              activatedRoute = parseActivatedRoutePlan(activationData);
            } catch (activationResponseError: any) {
              setError(activationResponseError?.message || 'The saved route could not be activated safely.');
            }
            break;
          }

          const currentRouteChanged = activationError.message?.includes('no longer current');
          if (currentRouteChanged && activationAttempt === 0) {
            const { data: refreshedCurrentRoute, error: refreshCurrentRouteError } = await supabase
              .from('route_plans')
              .select('*')
              .eq('account_id', accountId)
              .eq('is_last_viewed', true)
              .maybeSingle();
            if (!requestIsCurrent()) return;
            if (refreshCurrentRouteError) {
              setError(`The current saved route could not be refreshed: ${refreshCurrentRouteError.message}`);
              break;
            }
            if (!refreshedCurrentRoute) {
              // Authoritative: nothing to carry forward offline.
              unconfirmedRouteScopeRef.current = null;
              serverHasNoCurrentRoute = true;
              setError(NO_CURRENT_ROUTE_MESSAGE);
              break;
            }
            routeToActivate = refreshedCurrentRoute;
            continue;
          }

          setError(`The saved route could not be activated: ${activationError.message}`);
          break;
        }

        const keepUnconfirmedRoute = () => {
          setError(previous => `${previous ? `${previous}\n` : ''}${ROUTE_KEPT_LOCAL_NOTICE} Route changes are paused until it reloads — load it from Saved Routes or generate a new one if this keeps happening.`);
          setIsLoadingRoutes(false);
          setIsLoadingFacilities(false);
        };
        if (!activatedRoute) {
          if (keepDisplayedRoute && serverHasNoCurrentRoute) {
            if (!(await settleDisplayedRouteWithoutServerCurrent())) return;
            setIsLoadingRoutes(false);
            setIsLoadingFacilities(false);
            return;
          }
          if (keepDisplayedRoute) {
            keepUnconfirmedRoute();
            return;
          }
          commitRoutePlan(null);
          setCurrentRouteId(null);
          setCurrentRouteName(null);
          commitRouteFacilityIds(null);
          setShowOnlyRouteFacilities(false);
          setIsLoadingRoutes(false);
          setIsLoadingFacilities(false);
          return;
        }

        const canonicalRoutePlan = {
          ...routeToActivate,
          id: activatedRoute.id,
          name: activatedRoute.name,
          plan_data: activatedRoute.plan_data,
          settings: activatedRoute.settings,
          home_base_data: activatedRoute.home_base_data,
          is_last_viewed: true,
        };

        let hydratedSavedRoute: ReturnType<typeof hydrateSavedRoutePlan>;
        try {
          hydratedSavedRoute = hydrateSavedRoutePlan(
            activatedRoute.plan_data,
            facilitiesData,
            homeBaseData || [],
          );
        } catch (routeHydrationError: any) {
          setError(routeHydrationError?.message || 'The saved route could not be loaded safely.');
          if (keepDisplayedRoute) {
            keepUnconfirmedRoute();
            return;
          }
          commitRoutePlan(null);
          setCurrentRouteId(null);
          setCurrentRouteName(null);
          commitRouteFacilityIds(null);
          setShowOnlyRouteFacilities(false);
          setIsLoadingRoutes(false);
          setIsLoadingFacilities(false);
          return;
        }
        const canonicalizedRoute = await canonicalizeHydratedRoute(
          hydratedSavedRoute.result,
          activatedRoute.assignments,
          homeBaseData || [],
          activatedRoute.home_base_data,
          currentSettings?.lunch_break_minutes || 0,
        );
        if (!requestIsCurrent()) return;
        if (verifiedRouteIdRef.current !== verifiedAtStart) {
          // A load, generate or save landed while this activation was in
          // flight. Its route is newer than this answer; keep it.
          setIsLoadingRoutes(false);
          setIsLoadingFacilities(false);
          return;
        }
        let loadedResult = canonicalizedRoute.result;
        const deletedRouteStops = mergeDeletedRouteStops(
          hydratedSavedRoute.deleted,
          canonicalizedRoute.dropped,
        );

        // If NOT auto-refresh, update the loaded route with current facility data
        if (!autoRefresh && loadedResult) {
          const updatedRoutes = loadedResult.routes.map(route =>
            recalculateRouteTimes(route, currentSettings?.lunch_break_minutes || 0)
          );

          // Recalculate totals
          const totalMiles = updatedRoutes.reduce((sum, r) => sum + r.totalMiles, 0);
          const totalDriveTime = updatedRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
          const totalVisitTime = updatedRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
          const totalTime = updatedRoutes.reduce((sum, r) => sum + r.totalTime, 0);

          loadedResult = {
            ...loadedResult,
            routes: updatedRoutes,
            totalMiles,
            totalDriveTime,
            totalVisitTime,
            totalTime
          };
        }
        cacheOfflineRoutePlans([{
          ...canonicalRoutePlan,
          plan_data: loadedResult,
          total_days: loadedResult.totalDays,
          total_miles: loadedResult.totalMiles,
          total_facilities: loadedResult.totalFacilities,
        }]).catch(() => {});

        const assignmentsByFacilityId = new Map(
          activatedRoute.assignments.map(assignment => [assignment.facility_id, assignment]),
        );
        setFacilities(facilitiesData.map(facility => {
          const assignment = assignmentsByFacilityId.get(facility.id);
          if (assignment) {
            return {
              ...facility,
              day_assignment: assignment.day_assignment,
              team_assignment: assignment.team_assignment,
            };
          }
          return facility.day_assignment != null && facility.day_assignment > 0
            ? { ...facility, day_assignment: null }
            : facility;
        }));

        // Set the optimization result (either original or updated)
        console.log('[loadData] Setting optimization result:', {
          hasResult: !!loadedResult,
          totalDays: loadedResult?.totalDays,
          totalFacilities: loadedResult?.totalFacilities
        });
        // Confirming the route already on screen updates it in place; only a
        // different route remounts the map (to re-fit it).
        const sameRouteOnScreen = keepDisplayedRoute && displayedRouteIdAtStart === activatedRoute.id;
        commitRoutePlan(loadedResult);
        setCurrentRouteId(activatedRoute.id);
        setCurrentRouteName(activatedRoute.name);
        verifiedRouteIdRef.current = activatedRoute.id;
        unconfirmedRouteScopeRef.current = null;
        setError(withoutRouteConfirmationMessages);
        setDeletedFacilities(deletedRouteStops);
        setShowDeletedAlert(deletedRouteStops.length > 0);
        if (!sameRouteOnScreen) setRouteVersion(prev => prev + 1);

        // Restore custom facility selection if saved with the route
        const savedFacilityIds = loadedResult._routeFacilityIds;
        if (Array.isArray(savedFacilityIds)) {
          commitRouteFacilityIds(savedFacilityIds);
          setShowOnlyRouteFacilities(true);
        } else {
          // Marker scope and route membership are separate. A legacy/full route
          // can open focused on its stops without being frozen into an explicit
          // subset when it is later updated.
          commitRouteFacilityIds(null);
          setShowOnlyRouteFacilities(true);
        }

        // Always use current settings from database, not saved settings from route plan
        if (currentSettings) {
          setLastUsedSettings(currentSettings);
        }
        if (activatedRoute.home_base_data && homeBaseData) {
          const matchingHomeBase = homeBaseData.find(
            (hb: HomeBaseType) => hb.id === activatedRoute.home_base_data?.id
          );
          if (matchingHomeBase) {
            setHomeBase(matchingHomeBase);
          }
        }
        const savedView = localStorage.getItem('currentView');
        if (!savedView) {
          setCurrentView('route-planning');
        }
        // Clear loading state since we have a route
        setIsLoadingRoutes(false);
      } else if (currentSettings) {
        if (preserveActiveRoute && lastRoutePlan) {
          console.log('[loadData] Kept the active local route during background revalidation');
        }
        // If no route plan, still set the current settings
        setLastUsedSettings(currentSettings);
        // Only clear loading state if we're not expecting a route
        if (currentView === 'route-planning' && !lastRoutePlan) {
          setIsLoadingRoutes(false);
        }
      } else {
        // No settings or route plan found, clear loading state
        if (currentView === 'route-planning') {
          setIsLoadingRoutes(false);
        }
      }

      // Clear facilities loading state after all data processing is complete
      // If we have facilities, clear immediately. If 0 facilities, ensure 7s minimum wait.
      const hasFacilities = facilitiesData && facilitiesData.length > 0;

      if (hasFacilities) {
        setIsLoadingFacilities(false);
      } else {
        // Enforce minimum 7 second wait time for empty state
        const elapsed = Date.now() - loadStartTime;
        const minimumWait = 7000; // 7 seconds
        const remainingWait = Math.max(0, minimumWait - elapsed);

        if (remainingWait > 0) {
          console.log(`[loadData] No facilities found. Waiting ${remainingWait}ms before showing empty state.`);
          setTimeout(() => {
            if (
              selectedScopeRef.current === scopeKey
              && loadGenerationRef.current === generation
            ) {
              setIsLoadingFacilities(false);
            }
          }, remainingWait);
        } else {
          setIsLoadingFacilities(false);
        }
      }

    } catch (err) {
      console.error('Error loading data:', err);

      if (!requestIsCurrent()) return;

      // Supabase/PostgREST network failures normally resolve as { data, error }
      // instead of rejecting. Those errors are promoted above, and every
      // cold-start failure can restore local state regardless of navigator.onLine
      // (which is unreliable on weak/captive connections). A background failure
      // deliberately leaves the newer in-memory workspace untouched.
      if (loadMode === 'cold-hydrate' && !hydratedLocally) {
        try {
          const snapshot = await getAccountSnapshot(accountId, userId);
          if (!requestIsCurrent()) return;
          if (snapshot) {
            await applySnapshot(snapshot);
            hydratedLocally = true;
          } else {
            const cachedFacilities = await getOfflineFacilities(accountId);
            if (!requestIsCurrent()) return;
            if (cachedFacilities.length > 0) {
              const mergedFacilities = await mergeFacilitiesWithOfflineQueue(accountId, cachedFacilities);
              if (!requestIsCurrent()) return;
              stateOwnerScopeRef.current = scopeKey;
              setFacilities(mergedFacilities);
              hydratedLocally = true;
            }
          }
        } catch (cacheErr) {
          console.error('Error loading offline cache:', cacheErr);
        }
      }

      // On error, clear loading state
      if (requestIsCurrent()) {
        setIsLoadingRoutes(false);
        setIsLoadingFacilities(false);
      }
    } finally {
      finishRequest();
    }
  };

  // Pre-warm offline caches (inspection template, user signature, identity,
  // branding, site-visit checklist template) whenever online so every field
  // form works immediately offline even if it wasn't opened beforehand.
  useEffect(() => {
    if (!isOnline || !currentAccount?.id || !user?.id) return;
    const accountId = currentAccount.id;
    const profileId = user.id;

    prefetchInspectionTemplate(accountId);
    void cacheInspectionIdentity(profileId, {
      fullName: user.fullName ?? null,
      inspectionEmail: user.inspectionEmail ?? null,
    });

    void (async () => {
      try {
        const [sigRes, accountRes] = await Promise.all([
          supabase
            .from('user_signatures')
            .select('*')
            .eq('user_id', profileId)
            .order('created_at', { ascending: false }),
          supabase
            .from('accounts')
            .select('company_name, logo_url, site_visit_checklist')
            .eq('id', accountId)
            .maybeSingle(),
        ]);

        if (!sigRes.error && sigRes.data) {
          await cacheUserSignatures(profileId, sigRes.data as any);
        }
        if (!accountRes.error && accountRes.data) {
          await cacheAccountBranding(accountId, {
            company_name: accountRes.data.company_name,
            logo_url: accountRes.data.logo_url,
          });
          await cacheSiteVisitChecklistTemplate(
            accountId,
            normalizeChecklist(accountRes.data.site_visit_checklist),
          );
        }
      } catch {
        // Best-effort offline warmup
      }
    })();
  }, [isOnline, currentAccount?.id, user?.id, user?.fullName, user?.inspectionEmail]);

  const facilitiesForSyncRef = useRef(facilities);
  facilitiesForSyncRef.current = facilities;
  const inspectionsForSyncRef = useRef(inspections);
  inspectionsForSyncRef.current = inspections;

  // Keep in-memory facilities & inspections aligned with newly queued offline writes
  // so Map, Route Results, Survey Mode, and Facilities Table update immediately offline.
  useEffect(() => {
    const accountId = currentAccount?.id;
    if (!accountId) return;

    const unsubChange = onOfflineSyncChange(() => {
      void (async () => {
        const currentFacs = facilitiesForSyncRef.current;
        const currentInsps = inspectionsForSyncRef.current;
        const [mergedFacs, mergedInsps] = await Promise.all([
          mergeFacilitiesWithOfflineQueue(accountId, currentFacs),
          mergeInspectionsWithOfflineQueue(accountId, currentInsps),
        ]);
        if (JSON.stringify(mergedFacs) !== JSON.stringify(currentFacs)) {
          setFacilities(mergedFacs);
        }
        if (JSON.stringify(mergedInsps) !== JSON.stringify(currentInsps)) {
          setInspections(mergedInsps);
        }
      })();
    });

    const unsubCompleted = onOfflineSyncCompleted((result) => {
      const totalSynced =
        result.syncedMutations + result.syncedMedia + result.syncedLdarMedia + result.syncedLegacy;
      if (totalSynced > 0 && navigator.onLine) {
        console.log('[loadData] Offline sync flushed items; revalidating workspace:', result);
        lastLoadTimeRef.current = Date.now();
        void loadData({ mode: 'background-revalidate' });
      }
    });

    return () => {
      unsubChange();
      unsubCompleted();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentAccount?.id]);

  const wasOnlineRef = useRef(isOnline);
  useEffect(() => {
    const reconnected = isOnline && !wasOnlineRef.current;
    wasOnlineRef.current = isOnline;

    if (reconnected && currentAccount) {
      console.log('[loadData] Connectivity restored; flushing offline queue before revalidating');
      lastLoadTimeRef.current = Date.now();
      void (async () => {
        await flushAllOfflineQueues();
        await loadData({ mode: 'background-revalidate' });
      })();
    }
    // loadData intentionally remains outside the dependency list. It is scoped
    // to the current render and this effect should run only on connectivity or
    // account changes, not on every state update during a refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline, currentAccount?.id, user?.id]);

  // Applies the account's default visit duration to every facility. Called
  // once from Route Planning Settings' Apply, which awaits it: it throws on
  // any failure so the settings panel can say the facilities weren't updated
  // and let the user retry.
  loadDataRef.current = loadData;

  const handleUpdateVisitDuration = async (newDuration: number): Promise<void> => {
    if (!currentAccount) throw new Error('Select an account before changing visit durations.');
    if (!Number.isInteger(newDuration) || newDuration < 5 || newDuration > 480) {
      throw new Error('Visit duration must be a whole number of minutes from 5 to 480.');
    }
    const accountId = currentAccount.id;

    try {
      const { error } = await supabase
        .from('facilities')
        .update({ visit_duration_minutes: newDuration })
        .eq('account_id', accountId);

      if (error) throw error;
      if (!isRenderScopeCurrent()) return;

      // Update the ref synchronously so an Apply that runs right after this
      // resolves (from an older render's closure) computes with the new value.
      const nextFacilities = facilitiesStateRef.current.map(f => ({ ...f, visit_duration_minutes: newDuration }));
      facilitiesStateRef.current = nextFacilities;
      setFacilities(prevFacilities =>
        prevFacilities.map(f => ({ ...f, visit_duration_minutes: newDuration }))
      );
      cacheOfflineFacilitiesForAccount(accountId, nextFacilities).catch(() => {});
    } catch (err) {
      console.error('Error updating visit durations:', err);
      throw err instanceof Error
        ? err
        : new Error((err as { message?: string } | null)?.message || 'Failed to update visit durations');
    }
  };

  // Opens the Home Base modal in place of a dead-end error, remembering what
  // the user was trying to do so it can be resumed once a home base exists.
  const promptForHomeBase = (action: PendingRouteAction, why: string) => {
    setError(null);
    setPendingRouteAction(action);
    setHomeBaseModalContext(why);
    setShowHomeBaseModal(true);
  };

  /**
   * The single optimization entry point. Both "Generate Routes" and
   * "Create route from selection" (which is what Apply & Re-optimize calls
   * when the user has a selected facility list) go through here, so a
   * multi-team account gets per-team home bases either way. The selection
   * path used to skip the per-team branch entirely and route everything from
   * team 1's home base.
   */
  const runRouteOptimization = async (
    facilitiesForRouting: Facility[],
    settings: UserSettings,
    constraints: OptimizationConstraints,
    surveyTypeForDuration: string
  ): Promise<{
    result: OptimizationResult;
    usePerTeamOptimization: boolean;
    teamHomeBases: HomeBaseType[];
    currentTeamCount: number;
  }> => {
    if (!homeBase) throw new Error('Home base is required to optimize routes');

    const currentTeamCount = settings.team_count || 1;
    const teamHomeBases = homeBases
      .filter(hb => hb.team_number <= currentTeamCount)
      .sort((a, b) => a.team_number - b.team_number);

    // Per-team optimization: when multiple teams have their own home bases,
    // pre-assign facilities to nearest team and optimize each team separately
    const usePerTeamOptimization = currentTeamCount > 1 && teamHomeBases.length >= currentTeamCount;

    let result: OptimizationResult;

    if (usePerTeamOptimization) {
      console.log(`Per-team optimization: ${currentTeamCount} teams with individual home bases`);

      // Pre-assign each facility to the nearest team's home base. When two or
      // more teams share the same home base (within ~0.05 mi), partition those
      // facilities across the tied teams by angular sector so Team 1 never
      // starves Teams 2..N.
      const teamFacilities = new Map<number, Facility[]>();
      for (let t = 1; t <= currentTeamCount; t++) teamFacilities.set(t, []);

      const tiedBuckets = new Map<string, { bases: HomeBaseType[]; facilities: Facility[] }>();

      for (const facility of facilitiesForRouting) {
        let minDist = Infinity;
        const dists = teamHomeBases.map(hb => {
          const dist = haversineDistance(
            Number(facility.latitude), Number(facility.longitude),
            hb.latitude, hb.longitude,
          );
          if (dist < minDist) minDist = dist;
          return { hb, dist };
        });

        const tied = dists.filter(d => d.dist <= minDist + 0.05).map(d => d.hb);
        if (tied.length <= 1) {
          const winner = tied[0]?.team_number ?? dists[0]?.hb.team_number ?? 1;
          teamFacilities.get(winner)!.push(facility);
        } else {
          const tieKey = tied.map(b => b.team_number).join(',');
          const bucket = tiedBuckets.get(tieKey) ?? { bases: tied, facilities: [] };
          bucket.facilities.push(facility);
          tiedBuckets.set(tieKey, bucket);
        }
      }

      for (const { bases, facilities: groupFacs } of tiedBuckets.values()) {
        const origin = bases[0];
        const sortedByAngle = [...groupFacs].sort((a, b) => {
          const angleA = Math.atan2(Number(a.longitude) - origin.longitude, Number(a.latitude) - origin.latitude);
          const angleB = Math.atan2(Number(b.longitude) - origin.longitude, Number(b.latitude) - origin.latitude);
          return angleA - angleB;
        });
        sortedByAngle.forEach((fac, idx) => {
          const slot = Math.min(bases.length - 1, Math.floor((idx / sortedByAngle.length) * bases.length));
          teamFacilities.get(bases[slot].team_number)!.push(fac);
        });
      }

      console.log('Facility distribution by team:', Array.from(teamFacilities.entries()).map(
        ([team, facs]) => `Team ${team}: ${facs.length} facilities`
      ));

      // Optimize each team separately with their own home base
      const allRoutes: DailyRoute[] = [];
      let globalDayNumber = 1;

      for (let t = 1; t <= currentTeamCount; t++) {
        const teamFacs = teamFacilities.get(t) || [];
        if (teamFacs.length === 0) continue;

        const teamHB = teamHomeBases.find(hb => hb.team_number === t)!;
        const teamLocations = [
          { latitude: teamHB.latitude, longitude: teamHB.longitude },
          ...teamFacs.map(f => ({ latitude: Number(f.latitude), longitude: Number(f.longitude) })),
        ];

        const teamDistMatrix = await calculateDistanceMatrix(teamLocations);
        const teamFacilitiesWithIndex: FacilityWithIndex[] = teamFacs.map((f, idx) => ({
          id: f.id,
          index: idx + 1,
          name: f.name,
          latitude: Number(f.latitude),
          longitude: Number(f.longitude),
          visitDuration: getVisitDuration(f, settings, surveyTypeForDuration, dbSurveyTypes),
        }));

        const teamResult = optimizeRoutes(
          teamFacilitiesWithIndex,
          teamDistMatrix,
          constraints,
          { latitude: teamHB.latitude, longitude: teamHB.longitude }
        );

        console.log(`Team ${t} optimization: ${teamResult.totalDays} days, ${teamResult.totalFacilities} facilities`);

        // Assign global day numbers and add routes
        for (const route of teamResult.routes) {
          route.day = globalDayNumber++;
          allRoutes.push(route);
        }
      }

      // Build combined result
      result = {
        routes: allRoutes,
        totalDays: allRoutes.length,
        totalMiles: allRoutes.reduce((sum, r) => sum + r.totalMiles, 0),
        totalFacilities: allRoutes.reduce((sum, r) => sum + r.facilities.length, 0),
        totalDriveTime: allRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0),
        totalVisitTime: allRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0),
        totalTime: allRoutes.reduce((sum, r) => sum + r.totalTime, 0),
      };
    } else {
      // Single-team or fallback: single optimization pass
      const locations = [
        { latitude: Number(homeBase.latitude), longitude: Number(homeBase.longitude) },
        ...facilitiesForRouting.map((f) => ({
          latitude: Number(f.latitude),
          longitude: Number(f.longitude),
        })),
      ];

      const distanceMatrix = await calculateDistanceMatrix(locations);

      const facilitiesWithIndex: FacilityWithIndex[] = facilitiesForRouting.map((f, idx) => ({
        id: f.id,
        index: idx + 1,
        name: f.name,
        latitude: Number(f.latitude),
        longitude: Number(f.longitude),
        visitDuration: getVisitDuration(f, settings, surveyTypeForDuration, dbSurveyTypes),
      }));

      result = optimizeRoutes(
        facilitiesWithIndex,
        distanceMatrix,
        constraints,
        {
          latitude: Number(homeBase.latitude),
          longitude: Number(homeBase.longitude),
        }
      );
    }

    return { result, usePerTeamOptimization, teamHomeBases, currentTeamCount };
  };

  const stampRoutePlanAssignments = (
    planData: OptimizationResult & { _routeFacilityIds?: string[] },
    assignments: RouteAssignment[],
  ): OptimizationResult & { _routeFacilityIds?: string[] } => {
    const assignmentByFacilityId = new Map(
      assignments.map(assignment => [assignment.facility_id, assignment]),
    );
    return {
      ...planData,
      routes: planData.routes.map(route => ({
        ...route,
        facilities: route.facilities.map(routeFacility => {
          let facilityId = routeFacility.id;
          if (!facilityId) {
            const nameMatches = facilitiesStateRef.current.filter(facility => facility.name === routeFacility.name);
            if (nameMatches.length === 1) facilityId = nameMatches[0].id;
          }
          const assignment = facilityId ? assignmentByFacilityId.get(facilityId) : undefined;
          return assignment
            ? {
                ...routeFacility,
                id: facilityId,
                teamAssignment: assignment.team_assignment,
              }
            : routeFacility;
        }),
      })),
    };
  };

  const persistRoutePlanWithAssignments = async ({
    result,
    planData = result,
    settings,
    assignments,
    routePlanId,
    routeName,
  }: {
    result: OptimizationResult;
    planData?: OptimizationResult & { _routeFacilityIds?: string[] };
    settings: UserSettings;
    assignments: RouteAssignment[];
    routePlanId: string | null;
    routeName: string;
  }) => {
    if (!currentAccount || !homeBase) {
      throw new Error('Account and home base are required to save this route.');
    }
    assertRouteBaseVerified(routePlanId);
    const uploadBatchId = facilitiesStateRef.current.find(facility => facility.upload_batch_id)?.upload_batch_id;
    if (!routePlanId && !uploadBatchId) {
      throw new Error('The route cannot be saved because its upload batch is missing.');
    }

    const { data, error: persistenceError } = await supabase.rpc(
      'save_route_plan_with_assignments',
      {
        target_account_id: currentAccount.id,
        target_route_plan_id: routePlanId,
        target_user_id: DEMO_USER_ID,
        target_upload_batch_id: uploadBatchId ?? null,
        target_plan_data: stampRoutePlanAssignments(planData, assignments),
        target_total_days: result.totalDays,
        target_total_miles: result.totalMiles,
        target_total_facilities: result.totalFacilities,
        target_name: routeName,
        target_settings: settings,
        target_home_base_data: homeBase,
        target_assignments: assignments,
        target_mark_last_viewed: true,
      },
    );
    if (persistenceError) throw persistenceError;
    const saved = data as { id: string; name: string | null; assignment_count: number };
    if (saved?.id && isRenderScopeCurrent()) verifiedRouteIdRef.current = saved.id;
    return saved;
  };

  // A route restored from the device snapshot may be older than the server's
  // copy (another device or the office edited it). Saving it would silently
  // overwrite that newer plan, so route writes wait until loadData's online
  // pass has confirmed (activated) the route this session.
  const assertRouteBaseVerified = (routePlanId: string | null) => {
    if (!routePlanId || verifiedRouteIdRef.current === routePlanId) return;
    if (isOnline) {
      requestRouteConfirmation();
      throw new Error(ROUTE_UNCONFIRMED_MESSAGE);
    }
    throw new Error(ROUTE_UNCONFIRMED_OFFLINE_MESSAGE);
  };

  const applyRouteAssignmentsLocally = (assignments: RouteAssignment[]) => {
    const assignmentsByFacilityId = new Map(
      assignments.map(assignment => [assignment.facility_id, assignment]),
    );
    const applyAssignments = (current: Facility[]) => current.map(facility => {
      const assignment = assignmentsByFacilityId.get(facility.id);
      return assignment
        ? {
            ...facility,
            day_assignment: assignment.day_assignment,
            team_assignment: assignment.team_assignment,
          }
        : facility.day_assignment != null && facility.day_assignment > 0
          ? { ...facility, day_assignment: null }
          : facility;
    });
    // The next route edit reads team assignments from the ref before React
    // re-renders, so keep it in step with the state update.
    facilitiesStateRef.current = applyAssignments(facilitiesStateRef.current);
    setFacilities(applyAssignments);
  };

  const buildRouteAssignments = ({
    result,
    candidateFacilities,
    usePerTeamOptimization,
    teamHomeBases,
    currentTeamCount,
  }: {
    result: OptimizationResult;
    candidateFacilities: Facility[];
    usePerTeamOptimization: boolean;
    teamHomeBases: HomeBaseType[];
    currentTeamCount: number;
  }): RouteAssignment[] => {
    const dayToTeamMap = new Map<number, number>();

    if (currentTeamCount <= 1) {
      result.routes.forEach(route => dayToTeamMap.set(route.day, 1));
    } else if (usePerTeamOptimization) {
      for (const route of result.routes) {
        if (route.facilities.length === 0) continue;
        const sampleFacility = route.facilities[0];
        let nearestTeam = 1;
        let minimumDistance = Infinity;
        for (const teamHomeBase of teamHomeBases) {
          const distance = haversineDistance(
            sampleFacility.latitude,
            sampleFacility.longitude,
            teamHomeBase.latitude,
            teamHomeBase.longitude,
          );
          if (distance < minimumDistance) {
            minimumDistance = distance;
            nearestTeam = teamHomeBase.team_number;
          }
        }
        dayToTeamMap.set(route.day, nearestTeam);
      }
    } else if (teamHomeBases.length >= currentTeamCount) {
      const maximumDaysPerTeam = Math.ceil(result.totalDays / currentTeamCount);
      const teamDayCounts = new Map<number, number>();
      for (let team = 1; team <= currentTeamCount; team += 1) {
        teamDayCounts.set(team, 0);
      }

      const routeDistances = result.routes.map(route => {
        const centroidLatitude = route.facilities.reduce(
          (sum, facility) => sum + facility.latitude,
          0,
        ) / route.facilities.length;
        const centroidLongitude = route.facilities.reduce(
          (sum, facility) => sum + facility.longitude,
          0,
        ) / route.facilities.length;
        return {
          day: route.day,
          distances: teamHomeBases
            .map(teamHomeBase => ({
              team: teamHomeBase.team_number,
              distance: haversineDistance(
                centroidLatitude,
                centroidLongitude,
                teamHomeBase.latitude,
                teamHomeBase.longitude,
              ),
            }))
            .sort((a, b) => a.distance - b.distance),
        };
      });

      routeDistances.sort((a, b) => {
        const spreadA = a.distances.length > 1
          ? a.distances[1].distance - a.distances[0].distance
          : Infinity;
        const spreadB = b.distances.length > 1
          ? b.distances[1].distance - b.distances[0].distance
          : Infinity;
        return spreadA - spreadB;
      });

      for (const routeDistance of routeDistances) {
        const available = routeDistance.distances.find(({ team }) =>
          (teamDayCounts.get(team) || 0) < maximumDaysPerTeam
        );
        const team = available?.team
          ?? Array.from(teamDayCounts.entries()).sort((a, b) => a[1] - b[1])[0]?.[0]
          ?? 1;
        dayToTeamMap.set(routeDistance.day, team);
        teamDayCounts.set(team, (teamDayCounts.get(team) || 0) + 1);
      }
    } else {
      const daysPerTeam = Math.ceil(result.totalDays / currentTeamCount);
      for (let day = 1; day <= result.totalDays; day += 1) {
        dayToTeamMap.set(day, Math.min(Math.ceil(day / daysPerTeam), currentTeamCount));
      }
    }

    const assignments: RouteAssignment[] = [];
    for (const route of result.routes) {
      const teamAssignment = dayToTeamMap.get(route.day) || 1;
      for (const routeFacility of route.facilities) {
        const facility = candidateFacilities.find(candidate =>
          (routeFacility.id && candidate.id === routeFacility.id)
          || (!routeFacility.id && candidate.name === routeFacility.name)
        );
        if (!facility) {
          throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
        }
        assignments.push({
          facility_id: facility.id,
          day_assignment: route.day,
          team_assignment: teamAssignment,
        });
      }
    }
    return assignments;
  };

  const inferRouteTeamAssignment = (route: DailyRoute, fallback = 1): number => {
    const counts = new Map<number, number>();
    for (const routeFacility of route.facilities) {
      const record = facilitiesStateRef.current.find(facility =>
        (routeFacility.id && facility.id === routeFacility.id)
        || (!routeFacility.id && facility.name === routeFacility.name)
      );
      const team = record?.team_assignment;
      if (team && team > 0) counts.set(team, (counts.get(team) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  };

  const rebuildRouteDayForTeam = async (
    route: DailyRoute,
    teamAssignment: number,
    settings: UserSettings,
  ): Promise<DailyRoute> => {
    if (route.facilities.length === 0) return route;
    const routeHomeBase = homeBases.find(base => base.team_number === teamAssignment) ?? homeBase;
    if (!routeHomeBase) throw new Error(`Home base for Team ${teamAssignment} is missing.`);

    const facilityRecords = facilitiesStateRef.current;
    const localToStableIndex = new Map<number, number>();
    const normalizedFacilities: FacilityWithIndex[] = route.facilities.map((routeFacility, index) => {
      const normalizedIndex = index + 1;
      const recordIndex = facilityRecords.findIndex(facility =>
        (routeFacility.id && facility.id === routeFacility.id)
        || (!routeFacility.id && facility.name === routeFacility.name)
      );
      const record = recordIndex >= 0 ? facilityRecords[recordIndex] : null;
      if (!record) {
        throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
      }
      // Route calculations use a compact day-local matrix (1..N), but the
      // saved/displayed result must keep account-wide unique indexes. Without
      // this remap, two rebuilt days both produced index 1 and Leaflet popup
      // controls could target the wrong stop.
      localToStableIndex.set(normalizedIndex, recordIndex + 1);
      // Route from the facility's current pin, not the copy stored in the
      // route when it was built (a pin fixed this session would otherwise be
      // ignored). getCoords rejects null and 0,0, so a cleared pin falls back
      // to the route copy instead of routing to 0,0.
      const currentPin = getCoords(record);
      return {
        ...routeFacility,
        id: record.id,
        name: record.name,
        ...(currentPin ? { latitude: currentPin.lat, longitude: currentPin.lng } : {}),
        index: normalizedIndex,
        visitDuration: routeFacility.visitDuration
          ?? getVisitDuration(record, settings, surveyType, dbSurveyTypes),
      };
    });
    // Saved stop numbers are not unique across numbering schemes (generation,
    // rebuilds and the route list each number stops differently), so never use
    // them as lookup keys here. Positions are: facilities[] and sequence[] are
    // kept in lockstep by every producer.
    const completeSequence = startingSequenceForRebuild(
      route.facilities.map(routeFacility => routeFacility.index),
      route.sequence,
    );
    const distanceMatrix = await calculateDistanceMatrix([
      {
        latitude: Number(routeHomeBase.latitude),
        longitude: Number(routeHomeBase.longitude),
      },
      ...normalizedFacilities.map(facility => ({
        latitude: Number(facility.latitude),
        longitude: Number(facility.longitude),
      })),
    ]);
    const rebuilt = rebuildDayRoute(
      normalizedFacilities,
      completeSequence,
      distanceMatrix,
      0,
      route.startTime || settings.start_time || '08:00',
      settings.lunch_break_minutes || 0,
    );
    return {
      // Keep day-level fields the optimizer does not produce (returnBy…).
      ...route,
      ...rebuilt,
      day: route.day,
      facilities: rebuilt.facilities.map(facility => ({
        ...facility,
        index: localToStableIndex.get(facility.index) ?? facility.index,
      })),
      sequence: rebuilt.sequence.map(index => localToStableIndex.get(index) ?? index),
    };
  };

  const countPlanStops = (plan: OptimizationResult) =>
    plan.routes.reduce((sum, route) => sum + route.facilities.length, 0);

  const countDuplicateStops = (plan: OptimizationResult) => {
    const seen = new Set<string>();
    let duplicates = 0;
    for (const route of plan.routes) {
      for (const stop of route.facilities) {
        const key = routeStopKey(stop);
        if (seen.has(key)) duplicates += 1;
        seen.add(key);
      }
    }
    return duplicates;
  };

  /**
   * Stop-count and no-new-duplicates check before a whole-plan save, so a
   * numbering mix-up can never silently drop or duplicate a stop.
   * `stopDelta` is how many stops the edit adds (negative for removals).
   * Duplicates already in the saved plan are tolerated, so an old plan never
   * becomes uneditable; the edit just may not add more.
   */
  const assertPlanStopsIntact = (
    nextResult: OptimizationResult,
    basePlan: OptimizationResult,
    stopDelta = 0,
  ) => {
    if (countDuplicateStops(nextResult) > countDuplicateStops(basePlan)) {
      throw new Error('This change would put a stop on the route twice. Nothing was saved; reload the route and try again.');
    }
    if (countPlanStops(nextResult) !== countPlanStops(basePlan) + stopDelta) {
      throw new Error('This change would lose a stop from the route. Nothing was saved; reload the route and try again.');
    }
  };

  const generateRoutesUnlocked = async (
    settings: UserSettings,
    persistenceMode: RoutePersistenceMode = 'new',
    facilitiesOverride?: Facility[],
  ) => {
    if (!isRenderScopeCurrent()) return false;
    if (!homeBase) {
      promptForHomeBase(
        { kind: 'generate', settings, persistenceMode },
        "Routes start and end at your home base, so we need one before planning. Set it below and we'll pick up right where you left off."
      );
      return false;
    }

    if (facilities.length === 0) {
      setError('Please upload facilities first');
      return false;
    }

    setIsGenerating(true);
    setError(null);

    try {
      // In specific survey modes (SPCC Plans/Inspections/Custom), include all non-sold facilities
      // since day_assignment=-1 exclusions are for general routing, not targeted survey routing.
      // Only manually removed (-2) and sold facilities remain excluded.
      // Read the latest facilities: Settings' Apply may have just rewritten
      // every visit duration from an older render's closure.
      const routeSourceFacilities = facilitiesOverride ?? facilitiesStateRef.current;
      const activeFacilities = (
        surveyTypeKind === 'spcc_plan' ||
        surveyTypeKind === 'spcc_inspection' ||
        surveyTypeKind === 'ldar' ||
        surveyTypeKind === 'custom'
      )
        ? routeSourceFacilities.filter(f => f.day_assignment !== -2 && f.status !== 'sold')
        : routeSourceFacilities.filter(isActiveFacility);

      // Map visibility is display-only. Route membership is determined by the
      // active survey mode and explicit route actions, never by hidden markers.
      let facilitiesForRouting = activeFacilities;

      // Survey type filtering: only route facilities relevant to the selected mode
      if (surveyTypeKind === 'spcc_plan') {
        facilitiesForRouting = facilitiesForRouting.filter(f => facilityNeedsSPCCPlan(f));
        console.log(`SPCC Plans mode: ${facilitiesForRouting.length} facilities need plan attention`);
      } else if (surveyTypeKind === 'spcc_inspection') {
        facilitiesForRouting = facilitiesForRouting.filter(f => {
          const insp = inspections.find(i => i.facility_id === f.id);
          const expiry = getFacilityInspectionExpiry(f, insp);
          // Include expired, expiring (within 90 days), and pending inspections
          return expiry.status !== 'valid';
        });
        console.log(`SPCC Inspections mode: ${facilitiesForRouting.length} facilities need inspection`);
      } else if (surveyTypeKind === 'ldar') {
        facilitiesForRouting = facilitiesForRouting.filter(f => facilityNeedsLdarAttention(f));
        console.log(`LDAR mode: ${facilitiesForRouting.length} facilities need LDAR survey or leak attention`);
      } else if (surveyTypeKind === 'custom' && activeSurveyTypeRow) {
        // Custom modes: route only facilities that don't yet have complete data
        // for this survey type. Types with no fields defined yet route nothing
        // (no point routing to a survey that has nothing to fill out).
        facilitiesForRouting = facilitiesForRouting.filter(f => {
          const status = getCompletionStatus(f.id, activeSurveyTypeRow.id);
          if (status.total === 0) return false;
          return status.percent < 100;
        });
        console.log(`Custom mode "${activeSurveyTypeRow.name}": ${facilitiesForRouting.length} facilities need surveying`);
      }

      // A facility with no coordinates on file can't be placed in a route —
      // it would be optimized as if it sat at 0,0 and wreck the day's mileage.
      // Drop it and tell the user which ones need coordinates.
      const facilitiesMissingCoords = facilitiesForRouting.filter(f => !hasCoords(f));
      if (facilitiesMissingCoords.length > 0) {
        facilitiesForRouting = facilitiesForRouting.filter(f => hasCoords(f));
        console.warn(
          `[App] Excluding ${facilitiesMissingCoords.length} facility(ies) with no coordinates from routing:`,
          facilitiesMissingCoords.map(f => f.name)
        );
      }

      if (facilitiesForRouting.length === 0) {
        setError(
          facilitiesMissingCoords.length > 0
            ? `No routable facilities: ${facilitiesMissingCoords.length} facility(ies) have no coordinates on file. Add coordinates to route them.`
            : 'No active facilities to route. Please restore excluded facilities or upload new ones.'
        );
        setIsGenerating(false);
        return false;
      }

      const constraints = {
        maxFacilitiesPerDay: settings.max_facilities_per_day,
        maxHoursPerDay: settings.max_hours_per_day,
        useFacilitiesConstraint: settings.use_facilities_constraint,
        useHoursConstraint: settings.use_hours_constraint,
        startTime: settings.start_time || '08:00',
        clusteringTightness: settings.clustering_tightness ?? 0.75,
        clusterBalanceWeight: settings.cluster_balance_weight ?? 0.35,
        lunchBreakMinutes: settings.lunch_break_minutes || 0,
        maxDriveTimeMinutes: settings.max_drive_time_minutes || 0,
        returnByTime: settings.return_by_time || '',
      };

      console.log('Generating routes with constraints:', constraints);
      console.log('Using default visit duration:', settings.default_visit_duration_minutes, 'minutes');

      const {
        result,
        usePerTeamOptimization,
        teamHomeBases,
        currentTeamCount,
      } = await runRouteOptimization(facilitiesForRouting, settings, constraints, surveyType);

      console.log('Route generation complete:', {
        totalDays: result.totalDays,
        totalFacilities: result.totalFacilities,
        totalTime: result.totalTime,
        totalDriveTime: result.totalDriveTime,
        totalVisitTime: result.totalVisitTime,
        perTeam: usePerTeamOptimization,
        routeBreakdown: result.routes.map(r => ({
          day: r.day,
          facilities: r.facilities.length,
          totalTime: r.totalTime,
          driveTime: r.totalDriveTime,
          visitTime: r.totalVisitTime
        }))
      });

      const routeAssignments = buildRouteAssignments({
        result,
        candidateFacilities: facilitiesForRouting,
        usePerTeamOptimization,
        teamHomeBases,
        currentTeamCount,
      });

      if (routeAssignments.length !== result.totalFacilities) {
        throw new Error('The route assignments do not match the optimized stop list.');
      }
      const routedFacilityIds = new Set(
        routeAssignments.map(assignment => assignment.facility_id),
      );
      if (facilitiesOverride) {
        for (const originalFacility of facilities) {
          const restoredFacility = facilitiesOverride.find(
            candidate => candidate.id === originalFacility.id,
          );
          if (
            originalFacility.day_assignment === -1
            && restoredFacility
            && restoredFacility.day_assignment == null
            && !routedFacilityIds.has(originalFacility.id)
          ) {
            routeAssignments.push({
              facility_id: originalFacility.id,
              day_assignment: null,
              team_assignment: restoredFacility.team_assignment || 1,
            });
          }
        }
      }

      const generatedRouteName = `Route ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString()}`;
      const persistedRoute = await persistRoutePlanWithAssignments({
        result,
        settings,
        assignments: routeAssignments,
        routePlanId:
          persistenceMode === 'update-current' && currentRouteId
            ? currentRouteId
            : null,
        routeName: generatedRouteName,
      });
      // The save went to the account this generate started in. If the user
      // has since switched accounts, it must not land in the new one's state.
      if (!isRenderScopeCurrent()) return false;
      applyRouteAssignmentsLocally(routeAssignments);
      setCurrentRouteId(persistedRoute.id);
      setCurrentRouteName(persistedRoute.name ?? generatedRouteName);

      // Commit the all-eligible scope only after the replacement route has
      // generated and persisted successfully. Clearing it up front could leave
      // the old selected route on screen with the wrong label after an error,
      // and could make autosave drop its saved subset metadata.
      commitRoutePlan(result);
      setLastUsedSettings(settings);
      commitRouteFacilityIds(null);
      setShowOnlyRouteFacilities(false);
      setRouteVersion(prev => prev + 1);
      localStorage.setItem('currentView', 'route-planning');
      setCurrentView('route-planning');
      return true;
    } catch (err: any) {
      console.error('Error generating routes:', err);
      if (isRenderScopeCurrent()) setError(err.message || 'Failed to generate routes');
      return false;
    } finally {
      setIsGenerating(false);
    }
  };

  const createRouteFromSelectionUnlocked = async (
    facilityIds: string[],
    sourceSurveyType: string,
    persistenceMode: RoutePersistenceMode = 'new',
    // Settings just applied by the caller (Re-optimize, Settings → Apply).
    // Without this the rebuild silently used the previous lastUsedSettings.
    settingsOverride?: UserSettings,
  ) => {
    if (!isRenderScopeCurrent()) return false;
    if (!homeBase) {
      promptForHomeBase(
        { kind: 'fromSelection', facilityIds, sourceSurveyType, persistenceMode, settings: settingsOverride },
        `Routes start and end at your home base, so we need one first. Set it below and we'll build the route for your ${facilityIds.length} selected ${facilityIds.length === 1 ? 'facility' : 'facilities'} straight after — your selection is safe.`
      );
      return false;
    }

    if (facilityIds.length === 0) {
      setError('No facilities selected');
      return false;
    }

    // Set the survey type from the facilities tab so visit durations are correct
    setSurveyType(sourceSurveyType);

    // Get current settings
    let settings = settingsOverride ?? lastUsedSettings;
    if (!settings && currentAccount) {
      const { data: dbSettings } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', currentAccount.id)
        .maybeSingle();
      if (!isRenderScopeCurrent()) return false;
      if (dbSettings) {
        settings = dbSettings;
        setLastUsedSettings(dbSettings);
      }
    }
    if (!settings) {
      setError('Route planning settings not found. Please configure settings first.');
      return false;
    }

    setIsGenerating(true);
    setError(null);
    setCurrentView('route-planning');
    localStorage.setItem('currentView', 'route-planning');

    try {
      // Filter to only selected facilities with valid coordinates. Read the
      // latest facilities (Settings' Apply may have just rewritten durations).
      // A selected id with no facility record was deleted: leave it out and
      // say so. A real facility without coordinates still blocks the build,
      // so no selected stop is ever silently dropped.
      const facilityRecords = facilitiesStateRef.current;
      const requestedIds = new Set(facilityIds);
      const knownIds = new Set(facilityRecords.map(facility => facility.id));
      const deletedSelectionCount = Array.from(requestedIds).filter(id => !knownIds.has(id)).length;
      const selectedRecords = facilityRecords.filter(f => requestedIds.has(f.id));
      const selectedFacilities = selectedRecords.filter(f => hasCoords(f));
      const routableFacilityIds = selectedFacilities.map(facility => facility.id);
      const excludedSelectionCount = selectedRecords.length - routableFacilityIds.length;

      if (selectedRecords.length === 0) {
        setError(
          deletedSelectionCount > 0
            ? 'None of the selected facilities still exist.'
            : 'Selected facilities have no valid coordinates',
        );
        return false;
      }
      if (selectedFacilities.length === 0) {
        setError('Selected facilities have no valid coordinates');
        return false;
      }
      if (excludedSelectionCount > 0) {
        setError(
          `${excludedSelectionCount} selected ${excludedSelectionCount === 1 ? 'facility has' : 'facilities have'} no valid coordinates. Add coordinates before building this route so no selected stop is silently left out.`
        );
        return false;
      }

      const constraints = {
        maxFacilitiesPerDay: settings.max_facilities_per_day,
        maxHoursPerDay: settings.max_hours_per_day,
        useFacilitiesConstraint: settings.use_facilities_constraint,
        useHoursConstraint: settings.use_hours_constraint,
        startTime: settings.start_time || '08:00',
        clusteringTightness: settings.clustering_tightness ?? 0.75,
        clusterBalanceWeight: settings.cluster_balance_weight ?? 0.35,
        lunchBreakMinutes: settings.lunch_break_minutes || 0,
        maxDriveTimeMinutes: settings.max_drive_time_minutes || 0,
        returnByTime: settings.return_by_time || '',
      };

      // Same optimizer the full generate uses, so a multi-team account gets
      // its per-team home bases here too. Pass sourceSurveyType (the param)
      // rather than the surveyType state — setSurveyType is async and hasn't
      // landed yet at this point.
      const {
        result,
        usePerTeamOptimization,
        teamHomeBases,
        currentTeamCount,
      } = await runRouteOptimization(
        selectedFacilities,
        settings,
        constraints,
        sourceSurveyType
      );

      const routeAssignments = buildRouteAssignments({
        result,
        candidateFacilities: selectedFacilities,
        usePerTeamOptimization,
        teamHomeBases,
        currentTeamCount,
      });
      if (routeAssignments.length !== result.totalFacilities) {
        throw new Error('The selected route assignments do not match the optimized stop list.');
      }

      // Build descriptive name — use sourceSurveyType (param) since setSurveyType is async.
      const now = new Date();
      const dateStr = `${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
      const sourceKind = getSurveyTypeKind(sourceSurveyType, dbSurveyTypes);
      const sourceRow = dbSurveyTypes.find(t => t.id === sourceSurveyType);
      let routeName: string;
      if (sourceKind === 'spcc_plan') {
        routeName = `SPCC Plan Route ${dateStr}`;
      } else if (sourceKind === 'spcc_inspection') {
        routeName = `SPCC Inspection Route ${dateStr}`;
      } else if (sourceKind === 'ldar') {
        routeName = `LDAR Route ${dateStr}`;
      } else if (sourceKind === 'custom' && sourceRow) {
        routeName = `${sourceRow.name} Route ${dateStr}`;
      } else {
        routeName = `Selected Facilities Route ${dateStr}`;
      }

      // Updating preserves the saved route id, so the current outing and its
      // accomplishments remain attached. The subset metadata is committed in
      // the same transaction as the facility day assignments.
      const planData = { ...result, _routeFacilityIds: routableFacilityIds };
      const persistedRoute = await persistRoutePlanWithAssignments({
        result,
        planData,
        settings,
        assignments: routeAssignments,
        routePlanId:
          persistenceMode === 'update-current' && currentRouteId
            ? currentRouteId
            : null,
        routeName,
      });
      if (!isRenderScopeCurrent()) return false;
      applyRouteAssignmentsLocally(routeAssignments);
      setCurrentRouteId(persistedRoute.id);
      setCurrentRouteName(persistedRoute.name ?? routeName);

      // Do not change membership or marker scope until the selected route has
      // generated and persisted. On any failure, the prior route remains fully
      // intact instead of being relabeled with an uncommitted selection.
      commitRoutePlan(result);
      // The route was built with these settings; later moves, reopening the
      // Update route dialog and the offline snapshot must use them too.
      setLastUsedSettings(settings);
      commitRouteFacilityIds(routableFacilityIds);
      setShowOnlyRouteFacilities(true);
      setRouteVersion(prev => prev + 1);
      if (deletedSelectionCount > 0) {
        setError(`${deletedSelectionCount} selected ${deletedSelectionCount === 1 ? 'facility no longer exists and was' : 'facilities no longer exist and were'} left out.`);
      }
      return true;
    } catch (err: any) {
      console.error('Error creating route from selection:', err);
      if (isRenderScopeCurrent()) setError(err.message || 'Failed to create route from selected facilities');
      return false;
    } finally {
      setIsGenerating(false);
    }
  };

  // Resume the action the user was blocked on once a home base exists. The
  // handlers are re-created each render, so calling them from here runs them
  // against the home base that just loaded rather than the missing one that
  // triggered the prompt.
  useEffect(() => {
    if (!homeBase || !pendingRouteAction) return;
    const action = pendingRouteAction;
    setPendingRouteAction(null);
    setHomeBaseModalContext(null);
    if (action.kind === 'generate') {
      handleGenerateRoutes(action.settings, action.persistenceMode);
    } else {
      handleCreateRouteFromSelection(
        action.facilityIds,
        action.sourceSurveyType,
        action.persistenceMode,
        action.settings,
      );
    }
  }, [homeBase, pendingRouteAction]);


  const handleApplyWithTimeRefresh = async () => {
    if (!isRenderScopeCurrent()) return;
    if (optimizationResultRef.current && (!lastUsedSettings || !currentRouteId || !currentAccount)) {
      setError('Save or reload this route before refreshing its times.');
      return;
    }
    if (!optimizationResultRef.current || !lastUsedSettings || !currentRouteId || !currentAccount) {
      setShowRefreshOptions(false);
      if (!currentAccount) return;
      // No saved route to re-time. The settings themselves were saved; load
      // them so the next generated route uses them instead of showing an error.
      const accountId = currentAccount.id;
      const { data: latestSettings, error: settingsError } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', accountId)
        .maybeSingle();
      if (!isRenderScopeCurrent()) return;
      if (settingsError) {
        console.warn('[RefreshTimes] Settings could not be reloaded:', settingsError.message);
        return;
      }
      if (latestSettings) setLastUsedSettings(latestSettings);
      return;
    }

    await runRouteEdit(async () => {
      // Switch to route planning view and show loading
      setCurrentView('route-planning');
      localStorage.setItem('currentView', 'route-planning');
      setShowRefreshOptions(false);
      setIsGenerating(true);

      try {
        // Reload settings from database to get latest values
        const { data: latestSettings, error: settingsError } = await supabase
          .from('user_settings')
          .select('*')
          .eq('account_id', currentAccount.id)
          .maybeSingle();

        if (settingsError) throw settingsError;
        if (!isRenderScopeCurrent()) return;
        if (!latestSettings) {
          console.error('Settings not found');
          return;
        }

        // Read the plan as it is now, not as it was when this handler was
        // created: an earlier move may have finished while settings loaded.
        const basePlan = optimizationResultRef.current;
        if (!basePlan) return;
        const facilityRecords = facilitiesStateRef.current;
        const savedRouteFacilityIds = routeFacilityIdsRef.current;

        console.log('Refreshing route times with settings:', {
          startTime: latestSettings.start_time,
          defaultVisitDuration: latestSettings.default_visit_duration_minutes
        });

        // Recalculate times for each route without reassigning facilities.
        // Spreading the route keeps team tags and other saved day fields.
        const updatedRoutes = basePlan.routes.map(route => {
          // Update start time and visit durations if changed
          const routeWithNewStartTime = {
            ...route,
            startTime: latestSettings.start_time || route.startTime,
            facilities: route.facilities.map(f => {
              const facilityRecord = f.id
                ? facilityRecords.find(facility => facility.id === f.id)
                : facilityRecords.find(facility => facility.name === f.name);
              return {
                ...f,
                visitDuration: getVisitDuration(facilityRecord, latestSettings as UserSettings, surveyType, dbSurveyTypes)
              };
            })
          };

          // Recalculate all times
          return recalculateRouteTimes(routeWithNewStartTime, latestSettings.lunch_break_minutes || 0);
        });

        // Update totals
        const totalMiles = updatedRoutes.reduce((sum, r) => sum + r.totalMiles, 0);
        const totalDriveTime = updatedRoutes.reduce((sum, r) => sum + r.totalDriveTime, 0);
        const totalVisitTime = updatedRoutes.reduce((sum, r) => sum + r.totalVisitTime, 0);
        const totalTime = updatedRoutes.reduce((sum, r) => sum + r.totalTime, 0);

        const refreshedResult: OptimizationResult = {
          routes: updatedRoutes,
          totalDays: updatedRoutes.length,
          totalMiles,
          totalFacilities: basePlan.totalFacilities,
          totalDriveTime,
          totalVisitTime,
          totalTime,
        };

        const routeAssignments: RouteAssignment[] = refreshedResult.routes.flatMap(route =>
          route.facilities.map(routeFacility => {
            const facilityRecord = routeFacility.id
              ? facilityRecords.find(facility => facility.id === routeFacility.id)
              : facilityRecords.find(facility => facility.name === routeFacility.name);
            if (!facilityRecord) {
              throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
            }
            return {
              facility_id: facilityRecord.id,
              day_assignment: route.day,
              team_assignment: facilityRecord.team_assignment || 1,
            };
          }),
        );
        const planData = savedRouteFacilityIds !== null
          ? { ...refreshedResult, _routeFacilityIds: savedRouteFacilityIds }
          : refreshedResult;

        await persistRoutePlanWithAssignments({
          result: refreshedResult,
          planData,
          settings: latestSettings as UserSettings,
          assignments: routeAssignments,
          routePlanId: currentRouteId,
          routeName: currentRouteName || 'Route',
        });
        if (!isRenderScopeCurrent()) return;

        applyRouteAssignmentsLocally(routeAssignments);
        commitRoutePlan(refreshedResult);
        setLastUsedSettings(latestSettings);

        console.log('Route times refreshed successfully:', {
          oldTotalVisitTime: basePlan.totalVisitTime,
          newTotalVisitTime: totalVisitTime,
          oldTotalTime: basePlan.totalTime,
          newTotalTime: totalTime
        });
      } catch (err: any) {
        console.error('Error refreshing route times:', err);
        if (isRenderScopeCurrent()) {
          alert(err?.message ? `Failed to refresh route times: ${err.message}` : 'Failed to refresh route times');
        }
      } finally {
        setIsGenerating(false);
      }
    });
  };

  // Generate and re-optimize write the whole plan too, so they take the same
  // route-edit lock as moves and adds: a move can no longer land in the
  // middle of a re-plan and be overwritten by it (or the other way round).
  // Replacing the current route needs it confirmed by the server first; a
  // brand-new route does not.
  const handleGenerateRoutes = async (
    settings: UserSettings,
    persistenceMode: RoutePersistenceMode = 'new',
    facilitiesOverride?: Facility[],
  ): Promise<boolean> => (
    (await runRouteEdit(
      () => generateRoutesUnlocked(settings, persistenceMode, facilitiesOverride),
      { requireConfirmedRoute: persistenceMode === 'update-current' },
    )) ?? false
  );

  const handleCreateRouteFromSelection = async (
    facilityIds: string[],
    sourceSurveyType: string,
    persistenceMode: RoutePersistenceMode = 'new',
    settingsOverride?: UserSettings,
  ): Promise<boolean> => (
    (await runRouteEdit(
      () => createRouteFromSelectionUnlocked(facilityIds, sourceSurveyType, persistenceMode, settingsOverride),
      { requireConfirmedRoute: persistenceMode === 'update-current' },
    )) ?? false
  );

  const regenerateCurrentRouteScope = async (settings: UserSettings): Promise<boolean> => {
    // Callers reach here after awaiting a settings read; use the stop list as
    // it is now, not as it was when the caller's render ran.
    const currentRouteFacilityIds = routeFacilityIdsRef.current;
    if (currentRouteFacilityIds !== null) {
      if (currentRouteFacilityIds.length === 0) {
        setError('This route has no stops. Add facilities or choose Use all eligible facilities.');
        return false;
      }
      return handleCreateRouteFromSelection(
        currentRouteFacilityIds,
        surveyType,
        'update-current',
        settings,
      );
    }
    return handleGenerateRoutes(settings, 'update-current');
  };

  const handleApplyWithFullOptimization = async () => {
    if (!currentAccount) return;
    // Switch to route planning view and show loading
    setCurrentView('route-planning');
    localStorage.setItem('currentView', 'route-planning');
    setShowRefreshOptions(false);

    // Reload settings and trigger route regeneration
    const { data: latestSettings, error } = await supabase
      .from('user_settings')
      .select('*')
      .eq('account_id', currentAccount.id)
      .maybeSingle();

    if (!isRenderScopeCurrent()) return;
    if (error) {
      console.error('Error loading settings:', error);
      alert('Failed to load settings');
      return;
    }

    if (latestSettings) {
      await regenerateCurrentRouteScope(latestSettings);
    }
  };

  // Loading replaces the whole plan, so it waits its turn behind a route
  // change that is still saving (otherwise that save would land on top).
  const handleLoadRoute = async (route: RoutePlan): Promise<boolean> => (
    (await runRouteEdit(() => loadRouteUnlocked(route), { requireConfirmedRoute: false })) === true
  );

  const loadRouteUnlocked = async (route: RoutePlan): Promise<boolean> => {
    if (!currentAccount) {
      setError('Select an account before loading a saved route.');
      return false;
    }
    if (!isRenderScopeCurrent()) return false;
    try {
      const { data: activationData, error: activationError } = await supabase.rpc(
        'activate_route_plan_with_assignments',
        {
          target_account_id: currentAccount.id,
          target_route_plan_id: route.id,
          // The server resolves this from the locked route plan. Passing an
          // empty compatibility value prevents this stale list snapshot from
          // becoming assignment authority.
          target_assignments: [],
          target_require_current: false,
        },
      );
      if (activationError) throw activationError;
      const activatedRoute = parseActivatedRoutePlan(activationData);
      if (!isRenderScopeCurrent()) return false;
      const hydrated = hydrateSavedRoutePlan(
        activatedRoute.plan_data,
        facilitiesStateRef.current,
        homeBases,
      );
      const canonicalizedRoute = await canonicalizeHydratedRoute(
        hydrated.result,
        activatedRoute.assignments,
        homeBases,
        activatedRoute.home_base_data,
        lastUsedSettings?.lunch_break_minutes || 0,
      );
      if (!isRenderScopeCurrent()) return false;
      const updatedResult = canonicalizedRoute.result;
      const deletedRouteStops = mergeDeletedRouteStops(
        hydrated.deleted,
        canonicalizedRoute.dropped,
      );
      cacheOfflineRoutePlans([{
        ...route,
        id: activatedRoute.id,
        name: activatedRoute.name ?? route.name,
        plan_data: updatedResult,
        total_days: updatedResult.totalDays,
        total_miles: updatedResult.totalMiles,
        total_facilities: updatedResult.totalFacilities,
        settings: activatedRoute.settings,
        home_base_data: activatedRoute.home_base_data,
        is_last_viewed: true,
      }]).catch(() => {});

      applyRouteAssignmentsLocally(activatedRoute.assignments);
      commitRoutePlan(updatedResult);
      setCurrentRouteId(activatedRoute.id);
      setCurrentRouteName(activatedRoute.name);
      // Freshly activated from the server: edits may save against it.
      verifiedRouteIdRef.current = activatedRoute.id;
      unconfirmedRouteScopeRef.current = null;

      const savedFacilityIds = updatedResult._routeFacilityIds;
      commitRouteFacilityIds(Array.isArray(savedFacilityIds) ? savedFacilityIds : null);
      setShowOnlyRouteFacilities(true);

      const { data: currentSettings, error: settingsError } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', currentAccount.id)
        .maybeSingle();
      if (!isRenderScopeCurrent()) return false;
      if (settingsError) {
        console.warn('[LoadRoute] Current settings could not be refreshed:', settingsError.message);
      } else if (currentSettings) {
        setLastUsedSettings(currentSettings);
      }

      if (activatedRoute.home_base_data && homeBases.length > 0) {
        const matchingHomeBase = homeBases.find(
          (hb: HomeBaseType) => hb.id === activatedRoute.home_base_data?.id
        );
        if (matchingHomeBase) setHomeBase(matchingHomeBase);
      }
      localStorage.setItem('currentView', 'route-planning');
      setCurrentView('route-planning');
      setRouteVersion(prev => prev + 1);
      setDeletedFacilities(deletedRouteStops);
      setShowDeletedAlert(deletedRouteStops.length > 0);
      return true;
    } catch (loadError: any) {
      console.error('[LoadRoute] Failed to activate saved route:', loadError);
      if (isRenderScopeCurrent()) setError(loadError?.message || 'Failed to load the saved route.');
      return false;
    }
  };

  const handleRouteRenamed = (routeId: string, name: string) => {
    if (routeId === currentRouteId) {
      setCurrentRouteName(name);
    }
  };

  const handleEditFacility = (facility: Facility) => {
    setFacilityToEdit(facility);
    setCurrentView('facilities');
  };

  // Called by RouteMap after a user taps "Add to Route — Day N" in the
  // fullscreen-search popup. The facility's day_assignment is already updated
  // in Supabase by the map's click handler. We now need to:
  //   1. Include the facility in routeFacilityIds (so "show only route
  //      facilities" mode keeps it visible and re-optimization includes it).
  //   2. Re-run route generation so the route plan actually contains the
  //      new facility and gets auto-saved — otherwise reloading the app
  //      would pull the original route without the newly-added facility.
  /**
   * Set of facility IDs currently in the loaded route. Used both by the
   * bulk-add handler (to compute the union with the selection) and by
   * FacilitiesManager's selection bar (to context-hide the "Add to Route"
   * button when every selected facility is already on the route).
   *
   * In subset mode (showOnlyRouteFacilities + routeFacilityIds populated)
   * the IDs are right there. In full-route mode we have to derive them
   * from optimizationResult.routes by name-matching back to the facilities
   * list — the route's per-facility payload only carries names, not IDs.
   */
  const currentRouteFacilityIds = useMemo<Set<string>>(() => {
    if (!optimizationResult) return new Set();
    if (routeFacilityIds !== null) {
      return new Set(routeFacilityIds);
    }
    const idsInRoute = new Set<string>();
    const legacyNamesInRoute = new Set<string>();
    for (const route of optimizationResult.routes ?? []) {
      for (const rf of (route as any).facilities ?? []) {
        if (rf?.id) idsInRoute.add(rf.id);
        else if (rf?.name) legacyNamesInRoute.add(rf.name);
      }
    }
    return new Set(
      facilities
        .filter((facility) => idsInRoute.has(facility.id) || legacyNamesInRoute.has(facility.name))
        .map((facility) => facility.id),
    );
  }, [optimizationResult, routeFacilityIds, facilities]);

  /**
   * Facility ids the loaded plan already covers: the saved stop list (subset
   * routes) plus every stop in the plan, legacy stops matched by name.
   */
  const facilityIdsInPlan = (plan: OptimizationResult): string[] => {
    const idsInRoute = new Set<string>();
    const legacyNamesInRoute = new Set<string>();
    for (const route of plan.routes ?? []) {
      for (const rf of route.facilities ?? []) {
        if (rf?.id) idsInRoute.add(rf.id);
        else if (rf?.name) legacyNamesInRoute.add(rf.name);
      }
    }
    return facilitiesStateRef.current
      .filter((facility) => idsInRoute.has(facility.id) || legacyNamesInRoute.has(facility.name))
      .map((facility) => facility.id);
  };

  // Above this many new stops, offer a full re-plan instead of slotting each
  // stop into its nearest day.
  const ADD_STOPS_REPLAN_PROMPT_THRESHOLD = 5;

  /**
   * Slot new stops into the saved plan without re-planning it: each stop
   * joins the nearest day of its team that has room (a new day when none
   * does), and only the days that changed are re-sequenced. Days the crew
   * arranged by hand stay as they are. Must run inside runRouteEdit.
   */
  const insertFacilitiesIntoPlanUnlocked = async (
    newRecords: Facility[],
    basePlan: OptimizationResult,
    settings: UserSettings,
  ): Promise<boolean> => {
    if (!currentRouteId || !currentAccount) {
      throw new Error('Save this route before adding stops to it.');
    }
    const teamCount = settings.team_count || 1;
    const teamHomeBases = homeBases.filter(base => base.team_number <= teamCount);
    const usePerTeamHomeBases = teamCount > 1 && teamHomeBases.length >= teamCount;
    const teamForRecord = (record: Facility): number => {
      if (effectiveUserTeam != null) return effectiveUserTeam;
      if (!usePerTeamHomeBases) return 1;
      let nearestTeam = 1;
      let nearestDistance = Infinity;
      for (const base of teamHomeBases) {
        const distance = haversineDistance(
          Number(record.latitude), Number(record.longitude),
          base.latitude, base.longitude,
        );
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestTeam = base.team_number;
        }
      }
      return nearestTeam;
    };
    const maxStopsPerDay = settings.use_facilities_constraint && settings.max_facilities_per_day > 0
      ? settings.max_facilities_per_day
      : Infinity;

    const updatedRoutes: DailyRoute[] = basePlan.routes.map(route => ({
      ...route,
      facilities: [...route.facilities],
      sequence: [...route.sequence],
    }));
    // Each day's crew, captured before any stop is added.
    const teamByDay = new Map<number, number | null>(updatedRoutes.map(route => {
      const tag = (route as TeamTaggedDailyRoute).teamAssignment;
      return [
        route.day,
        route.facilities.length === 0 ? tag ?? null : inferRouteTeamAssignment(route, tag ?? 1),
      ];
    }));
    // Temporary indexes unique across the whole plan; the day rebuild
    // renumbers them. Reusing a number already on the day would merge stops.
    let nextTempIndex = Math.max(0, ...updatedRoutes.flatMap(route => route.facilities.map(stop => stop.index))) + 1;
    const changedDayTeams = new Map<number, number>();
    const newTeams = new Map<string, number>();

    for (const record of newRecords) {
      const pin = getCoords(record);
      if (!pin) throw new Error(`${record.name} has no valid coordinates.`);
      const team = teamForRecord(record);
      const candidates = updatedRoutes
        .filter(route => {
          if (teamCount <= 1) return true;
          const dayTeam = teamByDay.get(route.day);
          return dayTeam == null || dayTeam === team;
        })
        .map(route => ({
          day: route.day,
          stops: route.facilities,
          full: route.facilities.length >= maxStopsPerDay,
        }));
      let day = chooseInsertionDay(candidates, { latitude: pin.lat, longitude: pin.lng });
      if (day === null) {
        day = Math.max(0, ...updatedRoutes.map(route => route.day)) + 1;
        updatedRoutes.push(emptyRouteDay({ day }, team, settings));
      }
      teamByDay.set(day, team);
      const target = updatedRoutes.find(route => route.day === day)!;
      const index = nextTempIndex++;
      target.facilities.push({
        id: record.id,
        name: record.name,
        latitude: pin.lat,
        longitude: pin.lng,
        index,
        visitDuration: getVisitDuration(record, settings, surveyType, dbSurveyTypes),
      });
      target.sequence.push(index);
      changedDayTeams.set(day, team);
      newTeams.set(record.id, team);
    }

    const overLimitDays: number[] = [];
    for (const [day, team] of changedDayTeams) {
      const position = updatedRoutes.findIndex(route => route.day === day);
      const rebuilt = await rebuildRouteDayForTeam(updatedRoutes[position], team, settings);
      updatedRoutes[position] = rebuilt;
      if (settings.use_hours_constraint && settings.max_hours_per_day > 0
        && rebuilt.totalTime > settings.max_hours_per_day * 60) {
        overLimitDays.push(day);
      }
    }
    updatedRoutes.sort((a, b) => a.day - b.day);

    const newResult = summarizeRoutePlan(updatedRoutes);
    assertPlanStopsIntact(newResult, basePlan, newRecords.length);
    const routeAssignments = buildPlanAssignments(newResult, newTeams);
    // Keep the stop list frozen (subset mode) so an eligibility-policy route
    // cannot filter the stops the user just picked back out.
    const nextIds = Array.from(new Set([
      ...(routeFacilityIdsRef.current ?? facilityIdsInPlan(basePlan)),
      ...newRecords.map(record => record.id),
    ]));
    await persistRoutePlanWithAssignments({
      result: newResult,
      planData: planDataWithStopList(newResult, nextIds),
      settings,
      assignments: routeAssignments,
      routePlanId: currentRouteId,
      routeName: currentRouteName || 'Route',
    });
    if (!isRenderScopeCurrent()) return false;

    applyRouteAssignmentsLocally(routeAssignments);
    commitRoutePlan(newResult);
    commitRouteFacilityIds(nextIds);
    setShowOnlyRouteFacilities(true);
    if (overLimitDays.length > 0) {
      setError(`Added. Day ${overLimitDays.join(', ')} now runs past your ${settings.max_hours_per_day}-hour limit — move a stop or Re-optimize if that's too long.`);
    }
    return true;
  };

  /**
   * Shared add path for the map, the facilities action bar, the route list's
   * Restore and the assistant. Runs under the route-edit lock, ignores ids
   * already on the route, and resolves true only when the route was saved.
   */
  const addFacilitiesToRouteUnlocked = async (
    facilityIds: string[],
    allowFreshRoute: boolean,
  ): Promise<boolean> => {
    const basePlan = optimizationResultRef.current;
    if (!basePlan) {
      if (!allowFreshRoute) {
        setError('No current route to add to — generate a route first.');
        return false;
      }
      return createRouteFromSelectionUnlocked(Array.from(new Set(facilityIds)), surveyType, 'update-current');
    }

    // A stop whose facility was deleted can't be matched when the plan is
    // saved, so the add would fail. Offer the existing "remove deleted
    // stops" prompt first instead of a confusing "Could not match" error.
    const stopsWithoutFacility = findRouteStopsWithoutFacility(basePlan.routes, facilitiesStateRef.current);
    if (stopsWithoutFacility.length > 0) {
      setDeletedFacilities(stopsWithoutFacility);
      setShowDeletedAlert(true);
      setError(`${stopsWithoutFacility.length === 1 ? 'A stop on this route belongs' : `${stopsWithoutFacility.length} stops on this route belong`} to a deleted facility. Remove ${stopsWithoutFacility.length === 1 ? 'it' : 'them'} from the route first, then add again.`);
      return false;
    }

    const stopList = routeFacilityIdsRef.current;
    const alreadyRouted = new Set([...(stopList ?? []), ...facilityIdsInPlan(basePlan)]);
    const knownIds = new Set(facilitiesStateRef.current.map(facility => facility.id));
    const newIds = Array.from(new Set(facilityIds)).filter(id => !alreadyRouted.has(id) && knownIds.has(id));
    if (newIds.length === 0) {
      const anyRouted = facilityIds.some(id => alreadyRouted.has(id));
      setError(anyRouted
        ? 'Those facilities are already on this route.'
        : 'Those facilities no longer exist.');
      return false;
    }
    const baseIds = stopList ?? facilityIdsInPlan(basePlan);
    const mergedIds = Array.from(new Set([...baseIds, ...newIds]));

    const settings = lastUsedSettings;
    const canInsert = !!settings && !!homeBase && !!currentRouteId && basePlan.routes.length > 0;
    const replanEverything = !canInsert || (
      newIds.length > ADD_STOPS_REPLAN_PROMPT_THRESHOLD
      && window.confirm(
        `Adding ${newIds.length} stops. Re-plan the whole route? This replaces days you arranged by hand.\n\nOK = re-plan everything. Cancel = add each stop to its nearest day and keep the rest as is.`,
      )
    );
    if (replanEverything || !settings) {
      return createRouteFromSelectionUnlocked(mergedIds, surveyType, 'update-current');
    }

    const newRecords = facilitiesStateRef.current.filter(facility => newIds.includes(facility.id));
    if (newRecords.some(record => !hasCoords(record))) {
      setError('Selected facilities have no valid coordinates');
      return false;
    }
    try {
      return await insertFacilitiesIntoPlanUnlocked(newRecords, basePlan, settings);
    } catch (err: any) {
      console.error('[AddToRoute] Failed:', err);
      if (isRenderScopeCurrent()) setError(err?.message || 'Failed to add facilities to the route');
      return false;
    }
  };

  /**
   * Bulk add, called from the facilities multi-select action bar, the map's
   * "Add Filtered to Route", the route list's Restore and the assistant.
   */
  const handleAddFacilitiesToCurrentRoute = async (facilityIds: string[]): Promise<boolean> => {
    if (facilityIds.length === 0) return false;
    if (!optimizationResultRef.current || !homeBase) {
      setError('No current route to add to — generate a route first.');
      return false;
    }
    const outcome = await runRouteEdit(() => addFacilitiesToRouteUnlocked(facilityIds, false));
    return outcome === true;
  };

  const handleAddFacilityToRoute = async (facilityId: string): Promise<boolean> => {
    const plan = optimizationResultRef.current;
    if (plan) {
      const alreadyRouted = (routeFacilityIdsRef.current ?? []).includes(facilityId)
        || facilityIdsInPlan(plan).includes(facilityId);
      if (alreadyRouted) return true;
    }
    if (!lastUsedSettings) {
      console.warn('[handleAddFacilityToRoute] No lastUsedSettings; cannot add to route');
      setError('Generate a route before adding stops to it.');
      return false;
    }
    const outcome = await runRouteEdit(() => addFacilitiesToRouteUnlocked([facilityId], true));
    return outcome === true;
  };

  // Silent, optimistic facility patch — updates a single facility in local state
  // without triggering a full loadData() / routeVersion bump. Used by RouteMap's
  // photo-toggle so the user's map view, zoom, and open popup stay intact.
  const handleFacilityPatch = useCallback((id: string, patch: Record<string, any>) => {
    setFacilities(prev => prev.map(f => f.id === id ? { ...f, ...patch } : f));
  }, []);

  const routeStatusRuns = useRouteStatusRuns({
    accountId: currentAccount?.id,
    routePlanId: currentRouteId ?? undefined,
    teamNumber: effectiveUserTeam ?? 1,
    result: filteredOptimizationResult,
    facilities: filteredFacilities,
    onFacilityPatch: handleFacilityPatch,
  });

  // Stable props for the map, route list and Survey Mode: fresh objects or
  // arrays on every App render re-ran their marker and list effects.
  const routeStatusRunInitialized = useMemo(() => ({
    spcc_inspection: routeStatusRuns.authoritativeByScope.spcc_inspection,
    spcc_plan: routeStatusRuns.authoritativeByScope.spcc_plan,
    ldar: routeStatusRuns.authoritativeByScope.ldar,
  }), [
    routeStatusRuns.authoritativeByScope.spcc_inspection,
    routeStatusRuns.authoritativeByScope.spcc_plan,
    routeStatusRuns.authoritativeByScope.ldar,
  ]);
  const unsoldFilteredFacilities = useMemo(
    () => filteredFacilities.filter(f => f.status !== 'sold'),
    [filteredFacilities],
  );

  // Visit length for a facility under the active survey type, the same rule
  // route generation uses. The route list uses it when it re-times days.
  const visitDurationFor = useCallback((facility: Facility): number => (
    lastUsedSettings
      ? getVisitDuration(facility, lastUsedSettings, surveyType, dbSurveyTypes)
      : facility.visit_duration_minutes || 30
  ), [lastUsedSettings, surveyType, dbSurveyTypes]);

  // A facility on the loaded route was deleted mid-session (here, on another
  // device or by the office). Say so once per change instead of leaving a
  // stop that can no longer be saved; nothing is changed until the user picks
  // Remove from route. Waits for an open form or navigation to finish.
  useEffect(() => {
    if (!optimizationResult || !currentRouteId) return;
    if (isLoadingFacilities || facilities.length === 0) return;
    if (isInspectionFormActive || navigationMode) return;
    if (stateOwnerScopeRef.current !== selectedScopeRef.current) return;
    const missing = findRouteStopsWithoutFacility(optimizationResult.routes, facilities);
    if (missing.length === 0) {
      deletedStopsAlertKeyRef.current = null;
      return;
    }
    const alertKey = [
      selectedScopeRef.current,
      currentRouteId,
      ...missing.map(stop => `${stop.day}:${stop.name}`).sort(),
    ].join('|');
    if (deletedStopsAlertKeyRef.current === alertKey) return;
    deletedStopsAlertKeyRef.current = alertKey;
    setDeletedFacilities(missing);
    setShowDeletedAlert(true);
  }, [facilities, optimizationResult, currentRouteId, isInspectionFormActive, navigationMode, isLoadingFacilities]);

  const planActiveStops = routeStatusRuns.stopsByScope.spcc_plan.filter(stop =>
    Boolean(stop.facility_id) && !stop.removed_at && stop.status !== 'removed'
  );
  const planRouteRun = {
    run: routeStatusRuns.runsByScope.spcc_plan ?? null,
    stopsByFacilityId: routeStatusRuns.stopsMapByScope.spcc_plan,
    completedCount: planActiveStops.filter(stop => stop.status === 'completed').length,
    totalCount: planActiveStops.length || routeStatusRuns.plannedStops.length,
    loading: routeStatusRuns.loading,
    savingFacilityId: routeStatusRuns.savingFacilityIdByScope.spcc_plan ?? null,
    schemaUnavailable: routeStatusRuns.schemaUnavailable,
    error: routeStatusRuns.error,
    setFacilityCompleted: routeStatusRuns.setPlanStopCompleted,
  };

  const planRouteProgressProps = useMemo(() => ({
    runId: planRouteRun.run?.id ?? null,
    stopsByFacilityId: planRouteRun.stopsByFacilityId,
    completedCount: planRouteRun.completedCount,
    totalCount: planRouteRun.totalCount,
    loading: planRouteRun.loading,
    savingFacilityId: planRouteRun.savingFacilityId,
    schemaUnavailable: planRouteRun.schemaUnavailable,
    error: planRouteRun.error,
    setFacilityCompleted: planRouteRun.setFacilityCompleted,
    isOnline: routeStatusRuns.isOnline,
    resetting: routeStatusRuns.resetting,
    resetRouteStatus: routeStatusRuns.resetRouteStatus,
    inspectionStopsByFacilityId: routeStatusRuns.stopsMapByScope.spcc_inspection,
    ldarStopsByFacilityId: routeStatusRuns.stopsMapByScope.ldar,
    inspectionRunInitialized: routeStatusRuns.authoritativeByScope.spcc_inspection,
    planRunInitialized: routeStatusRuns.authoritativeByScope.spcc_plan,
    ldarRunInitialized: routeStatusRuns.authoritativeByScope.ldar,
    completeInspectionStop: routeStatusRuns.completeInspectionStop,
    completeLdarStop: routeStatusRuns.completeLdarStop,
    recordManualInspectionCompletion: routeStatusRuns.recordManualInspectionCompletion,
  }), [
    planRouteRun.run?.id,
    planRouteRun.stopsByFacilityId,
    planRouteRun.completedCount,
    planRouteRun.totalCount,
    planRouteRun.loading,
    planRouteRun.savingFacilityId,
    planRouteRun.schemaUnavailable,
    planRouteRun.error,
    planRouteRun.setFacilityCompleted,
    routeStatusRuns.isOnline,
    routeStatusRuns.resetting,
    routeStatusRuns.resetRouteStatus,
    routeStatusRuns.stopsMapByScope.spcc_inspection,
    routeStatusRuns.stopsMapByScope.ldar,
    routeStatusRuns.authoritativeByScope.spcc_inspection,
    routeStatusRuns.authoritativeByScope.spcc_plan,
    routeStatusRuns.authoritativeByScope.ldar,
    routeStatusRuns.completeInspectionStop,
    routeStatusRuns.completeLdarStop,
    routeStatusRuns.recordManualInspectionCompletion,
  ]);

  // ---- Whole-plan route edits ---------------------------------------------
  // Every edit below runs under runRouteEdit, reads the plan, stop list and
  // facilities from refs at run time (an earlier edit may have finished since
  // the user tapped), identifies stops by facility id, and changes local state
  // only after the save succeeds and the account is still the one on screen.

  const findFacilityRecordForStop = (stop: { id?: string; name: string }) =>
    facilitiesStateRef.current.find(facility =>
      (stop.id && facility.id === stop.id)
      || (!stop.id && facility.name === stop.name)
    );

  const summarizeRoutePlan = (routes: DailyRoute[]): OptimizationResult => ({
    routes,
    totalDays: routes.length,
    totalMiles: routes.reduce((sum, route) => sum + route.totalMiles, 0),
    totalFacilities: routes.reduce((sum, route) => sum + route.facilities.length, 0),
    totalDriveTime: routes.reduce((sum, route) => sum + route.totalDriveTime, 0),
    totalVisitTime: routes.reduce((sum, route) => sum + route.totalVisitTime, 0),
    totalTime: routes.reduce((sum, route) => sum + route.totalTime, 0),
  });

  /** Assignments for every stop in the plan; `teamFor` overrides a stop's team. */
  const buildPlanAssignments = (
    result: OptimizationResult,
    teamFor: Map<string, number> = new Map(),
  ): RouteAssignment[] => result.routes.flatMap(route =>
    route.facilities.map(routeFacility => {
      const record = findFacilityRecordForStop(routeFacility);
      if (!record) {
        throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
      }
      return {
        facility_id: record.id,
        day_assignment: route.day,
        team_assignment: teamFor.get(record.id) ?? (record.team_assignment || 1),
      };
    }),
  );

  /** A day with no stops. Keeps its start time and saved fields, tagged with its team. */
  const emptyRouteDay = (
    route: Pick<DailyRoute, 'day'> & Partial<DailyRoute>,
    teamAssignment: number,
    settings: UserSettings,
  ): TeamTaggedDailyRoute => {
    const startTime = route.startTime || settings.start_time || '08:00';
    return {
      ...route,
      day: route.day,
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
      teamAssignment,
    };
  };

  /** The route-list's stop list after an edit, saved alongside the plan. */
  const planDataWithStopList = (result: OptimizationResult, stopList: string[] | null) => (
    stopList !== null ? { ...result, _routeFacilityIds: stopList } : result
  );

  const handleReassignFacility = async (
    facilityIndex: number,
    fromDay: number,
    toDay: number,
    facilityId?: string,
  ): Promise<boolean> => {
    const outcome = await runRouteEdit(async () => {
      const basePlan = optimizationResultRef.current;
      const settings = lastUsedSettings;
      if (!basePlan || !homeBase || !settings) return false;

      try {
        if (!currentRouteId || !currentAccount) {
          throw new Error('Save this route before reassigning its stops.');
        }
        // Resolve the stop by facility id (index only as a fallback): an
        // earlier edit may have renumbered or moved it since the user tapped.
        const legacyRecord = facilityId
          ? facilitiesStateRef.current.find(facility => facility.id === facilityId)
          : undefined;
        const located = findRouteStop(basePlan.routes, {
          facilityId,
          legacyName: legacyRecord?.name,
          index: facilityIndex,
          preferDay: fromDay,
        });
        if (!located) {
          throw new Error('That stop is no longer on this route day. The route list has been refreshed; try again.');
        }
        const actualFromDay = located.route.day;
        if (actualFromDay === toDay) return true;

        // Clone the routes and move the facility
        const updatedRoutes: DailyRoute[] = basePlan.routes.map(route => ({
          ...route,
          facilities: [...route.facilities],
          sequence: [...route.sequence],
        }));
        const fromPosition = updatedRoutes.findIndex(route => route.day === actualFromDay);
        const fromRoute = updatedRoutes[fromPosition];
        let toRoute = updatedRoutes.find(route => route.day === toDay);

        // A multi-team route may use a different home base for every day. Capture
        // each day's team before moving the stop so both rebuilt loops continue
        // to start and end at the home base the crew actually uses.
        const fromTeamAssignment = inferRouteTeamAssignment(
          located.route,
          effectiveUserTeam ?? 1,
        );
        if (!toRoute) {
          const nextDayNumber = Math.max(0, ...updatedRoutes.map(route => route.day)) + 1;
          if (toDay !== nextDayNumber) {
            throw new Error(`Route day ${toDay} was not found.`);
          }
          toRoute = emptyRouteDay({ day: toDay }, fromTeamAssignment, settings);
          updatedRoutes.push(toRoute);
        }
        const toTeamAssignment = toRoute.facilities.length === 0
          ? (toRoute as TeamTaggedDailyRoute).teamAssignment ?? fromTeamAssignment
          : inferRouteTeamAssignment(toRoute, fromTeamAssignment);

        const facilityToMove = located.stop;
        console.log(`[Reassign] Moving facility "${facilityToMove.name}" from Day ${actualFromDay} to Day ${toDay}`);

        // Remove from old day, add to new day (by identity, not index).
        updatedRoutes[fromPosition] = withoutRouteStop(fromRoute, facilityToMove);
        toRoute.facilities.push(facilityToMove);
        toRoute.sequence.push(facilityToMove.index);

        // Re-optimize both affected routes using the correct team home base.
        const emptiedFrom = updatedRoutes[fromPosition];
        updatedRoutes[fromPosition] = emptiedFrom.facilities.length > 0
          ? await rebuildRouteDayForTeam(emptiedFrom, fromTeamAssignment, settings)
          // Keep the empty day (so day numbers don't shift) and tag it with
          // its team so that team's view still shows it and can delete it.
          : emptyRouteDay(emptiedFrom, fromTeamAssignment, settings);

        const toPosition = updatedRoutes.findIndex(route => route.day === toDay);
        updatedRoutes[toPosition] = await rebuildRouteDayForTeam(
          updatedRoutes[toPosition],
          toTeamAssignment,
          settings,
        );

        // Ensure routes are sorted by day number
        updatedRoutes.sort((a, b) => a.day - b.day);

        // Count facilities from the route's actual days, NOT from the
        // account-wide active list (that once stomped a 15-stop custom route
        // with the whole account's 148).
        const newResult = summarizeRoutePlan(updatedRoutes);
        assertPlanStopsIntact(newResult, basePlan);

        const movedFacilityRecord = findFacilityRecordForStop(facilityToMove);
        if (!movedFacilityRecord) {
          throw new Error(`Could not match ${facilityToMove.name} to its facility record.`);
        }
        const routeAssignments = buildPlanAssignments(
          newResult,
          new Map([[movedFacilityRecord.id, toTeamAssignment]]),
        );
        await persistRoutePlanWithAssignments({
          result: newResult,
          planData: planDataWithStopList(newResult, routeFacilityIdsRef.current),
          settings,
          assignments: routeAssignments,
          routePlanId: currentRouteId,
          routeName: currentRouteName || 'Route',
        });
        if (!isRenderScopeCurrent()) return false;

        applyRouteAssignmentsLocally(routeAssignments);
        commitRoutePlan(newResult);

        console.log('Route reassignment complete:', {
          totalDays: newResult.totalDays,
          affectedDays: [actualFromDay, toDay],
        });
        return true;
      } catch (err: any) {
        console.error('Error reassigning facility:', err);
        if (isRenderScopeCurrent()) setError(err?.message || 'Failed to reassign facility');
        return false;
      }
    });
    return outcome === true;
  };

  const handleBulkReassignFacilities = async (facilityKeys: string[], toDay: number): Promise<boolean> => {
    if (facilityKeys.length === 0) return false;
    const outcome = await runRouteEdit(async () => {
      const basePlan = optimizationResultRef.current;
      const settings = lastUsedSettings;
      if (!basePlan || !homeBase || !settings) return false;

      try {
        if (!currentRouteId || !currentAccount) {
          throw new Error('Save this route before reassigning its stops.');
        }
        const selectedFacilityKeys = new Set(facilityKeys);
        const originalTargetRoute = basePlan.routes.find(route => route.day === toDay) as TeamTaggedDailyRoute | undefined;
        const targetTeamAssignment = originalTargetRoute
          ? (originalTargetRoute.facilities.length === 0 && originalTargetRoute.teamAssignment != null
              ? originalTargetRoute.teamAssignment
              : inferRouteTeamAssignment(originalTargetRoute, effectiveUserTeam ?? 1))
          : effectiveUserTeam ?? 1;
        const teamByOriginalDay = new Map(
          basePlan.routes.map(route => [
            route.day,
            inferRouteTeamAssignment(route, targetTeamAssignment),
          ]),
        );

        // Clone the routes
        const updatedRoutes: DailyRoute[] = basePlan.routes.map(route => ({
          ...route,
          facilities: [...route.facilities],
          sequence: [...route.sequence],
        }));

        // Track facilities to move and their original days
        const facilitiesToMove: Array<{ facility: FacilityWithIndex; fromDay: number }> = [];

        // Remove facilities from their original days, by identity (stop
        // indexes are not unique, so removing by index could take a neighbour).
        updatedRoutes.forEach((route, position) => {
          if (route.day === toDay) return;
          const movingFromRoute = route.facilities.filter(facility =>
            selectedFacilityKeys.has(routeStopKey(facility)),
          );
          if (movingFromRoute.length === 0) return;
          let remaining = route;
          movingFromRoute.forEach(facility => {
            facilitiesToMove.push({ facility, fromDay: route.day });
            remaining = withoutRouteStop(remaining, facility);
          });
          updatedRoutes[position] = remaining;
        });

        if (facilitiesToMove.length === 0) {
          const alreadyThere = originalTargetRoute?.facilities.some(facility =>
            selectedFacilityKeys.has(routeStopKey(facility)),
          );
          if (alreadyThere) return true;
          throw new Error('None of the selected facilities could be found in this route.');
        }

        console.log(`[BulkReassign] Moving ${facilitiesToMove.length} facilities to Day ${toDay}:`, facilitiesToMove.map(f => f.facility.name));

        // Add all facilities to the target day
        let toPosition = updatedRoutes.findIndex(route => route.day === toDay);
        if (toPosition < 0) {
          const nextDayNumber = Math.max(0, ...updatedRoutes.map(route => route.day)) + 1;
          if (toDay !== nextDayNumber) {
            throw new Error(`Route day ${toDay} was not found.`);
          }
          updatedRoutes.push(emptyRouteDay({ day: toDay }, targetTeamAssignment, settings));
          toPosition = updatedRoutes.length - 1;
        }
        const toRoute = updatedRoutes[toPosition];
        updatedRoutes[toPosition] = {
          ...toRoute,
          facilities: [...toRoute.facilities, ...facilitiesToMove.map(({ facility }) => facility)],
          sequence: [...toRoute.sequence, ...facilitiesToMove.map(({ facility }) => facility.index)],
        };

        const affectedDays = new Set([toDay, ...facilitiesToMove.map(f => f.fromDay)]);

        // Re-optimize all affected routes. Days this move emptied are dropped
        // (as before); other empty days (team placeholders) are kept.
        const routesToKeep: DailyRoute[] = [];
        for (const route of updatedRoutes) {
          if (!affectedDays.has(route.day)) {
            routesToKeep.push(route);
            continue;
          }
          if (route.facilities.length === 0) continue;
          const routeTeamAssignment = route.day === toDay
            ? targetTeamAssignment
            : teamByOriginalDay.get(route.day) ?? targetTeamAssignment;
          routesToKeep.push(await rebuildRouteDayForTeam(
            route,
            routeTeamAssignment,
            settings,
          ));
        }

        // Renumber days if needed (spread so day-level fields survive).
        const renumberedRoutes = routesToKeep
          .sort((a, b) => a.day - b.day)
          .map((route, idx) => ({ ...route, day: idx + 1 }));

        const newResult = summarizeRoutePlan(renumberedRoutes);
        assertPlanStopsIntact(newResult, basePlan);

        const movedTeams = new Map<string, number>();
        facilitiesToMove.forEach(({ facility: routeFacility }) => {
          const record = findFacilityRecordForStop(routeFacility);
          if (!record) {
            throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
          }
          movedTeams.set(record.id, targetTeamAssignment);
        });
        const routeAssignments = buildPlanAssignments(newResult, movedTeams);
        await persistRoutePlanWithAssignments({
          result: newResult,
          planData: planDataWithStopList(newResult, routeFacilityIdsRef.current),
          settings,
          assignments: routeAssignments,
          routePlanId: currentRouteId,
          routeName: currentRouteName || 'Route',
        });
        if (!isRenderScopeCurrent()) return false;

        applyRouteAssignmentsLocally(routeAssignments);
        commitRoutePlan(newResult);

        console.log('Bulk reassignment complete:', {
          totalDays: newResult.totalDays,
          facilitiesMoved: facilitiesToMove.length,
          affectedDays: Array.from(affectedDays),
        });
        return true;
      } catch (err: any) {
        console.error('Error bulk reassigning facilities:', err);
        if (isRenderScopeCurrent()) setError(err?.message || 'Failed to bulk reassign facilities');
        return false;
      }
    });
    return outcome === true;
  };

  const handleRouteListMoveFacility = async (
    facilityId: string,
    fromDay: number,
    toDay: number,
  ): Promise<boolean> => {
    const plan = optimizationResultRef.current;
    const facilityRecord = facilitiesStateRef.current.find(facility => facility.id === facilityId);
    const located = plan
      ? findRouteStop(plan.routes, { facilityId, legacyName: facilityRecord?.name, preferDay: fromDay })
      : null;
    if (!located) {
      setError('The selected facility is no longer present on that route day.');
      return false;
    }
    // handleReassignFacility takes the route-edit lock and re-resolves the
    // stop by id when it runs.
    return handleReassignFacility(located.stop.index, located.route.day, toDay, facilityId);
  };

  const handleRemoveFacilityFromRoute = async (
    facilityIndex: number,
    fromDay: number,
    facilityId?: string,
  ): Promise<boolean> => {
    const outcome = await runRouteEdit(async () => {
      const basePlan = optimizationResultRef.current;
      const settings = lastUsedSettings;
      if (!basePlan || !homeBase || !settings) return false;

      try {
        const legacyRecord = facilityId
          ? facilitiesStateRef.current.find(facility => facility.id === facilityId)
          : undefined;
        const located = findRouteStop(basePlan.routes, {
          facilityId,
          legacyName: legacyRecord?.name,
          index: facilityIndex,
          preferDay: fromDay,
        });
        if (!located) {
          throw new Error('The selected facility was not found in this route.');
        }
        const routeToUpdate = located.route;
        const actualDay = routeToUpdate.day;
        const facilityToRemove = located.stop;
        console.log(`Removing "${facilityToRemove.name}" from Day ${actualDay} and re-optimizing`);

        const routeTeamAssignment = inferRouteTeamAssignment(
          routeToUpdate,
          effectiveUserTeam ?? 1,
        );
        const facilityRecord = findFacilityRecordForStop(facilityToRemove);
        if (!facilityRecord || !currentAccount || !currentRouteId) {
          throw new Error('This saved route could not be matched to the facility record.');
        }

        const remainingDay = withoutRouteStop(routeToUpdate, facilityToRemove);
        let updatedRoutes: DailyRoute[];

        if (remainingDay.facilities.length === 0) {
          updatedRoutes = basePlan.routes
            .filter(route => route.day !== actualDay)
            .sort((a, b) => a.day - b.day)
            .map((route, index) => ({ ...route, day: index + 1 }));
        } else {
          const newRoute = await rebuildRouteDayForTeam(
            remainingDay,
            routeTeamAssignment,
            settings,
          );
          updatedRoutes = basePlan.routes.map(route =>
            route.day === actualDay ? newRoute : route
          );
        }

        const newResult = summarizeRoutePlan(updatedRoutes);
        assertPlanStopsIntact(newResult, basePlan, -1);

        const currentStopList = routeFacilityIdsRef.current;
        const nextRouteFacilityIds = currentStopList !== null
          ? currentStopList.filter(id => id !== facilityRecord.id)
          : null;
        const routeAssignments = buildPlanAssignments(newResult);
        routeAssignments.push({
          facility_id: facilityRecord.id,
          day_assignment: -2,
          team_assignment: facilityRecord.team_assignment || 1,
        });

        await persistRoutePlanWithAssignments({
          result: newResult,
          planData: planDataWithStopList(newResult, nextRouteFacilityIds),
          settings,
          assignments: routeAssignments,
          routePlanId: currentRouteId,
          routeName: currentRouteName || 'Route',
        });
        if (!isRenderScopeCurrent()) return false;

        applyRouteAssignmentsLocally(routeAssignments);
        commitRoutePlan(newResult);
        commitRouteFacilityIds(nextRouteFacilityIds);

        console.log('Facility removed and route re-optimized:', {
          day: actualDay,
          newFacilityCount: remainingDay.facilities.length,
          newTotalMiles: newResult.totalMiles
        });
        return true;
      } catch (err: any) {
        console.error('Error removing facility and re-optimizing:', err);
        if (isRenderScopeCurrent()) setError(err?.message || 'Failed to remove facility from route');
        return false;
      }
    });
    return outcome === true;
  };

  /**
   * Save the current route under `name`. Two modes:
   *
   *   mode='update': UPDATE the currently-loaded row (currentRouteId).
   *                  Used when the user picks "Update <name>" from the
   *                  save dialog. Falls through to 'new' if nothing is
   *                  currently loaded (no row to update).
   *
   *   mode='new':    INSERT a brand-new route_plans row and re-point
   *                  currentRouteId/Name at it. Used by "Save as New"
   *                  and by the first save in a fresh session.
   *
   * Name-collision handling: if a DIFFERENT row already has this name,
   * confirm overwrite once and replace it.
   */
  // Saving writes the whole plan, so it waits behind a route change that is
  // still saving instead of writing the pre-change copy over it.
  const handleSaveCurrentRoute = async (name: string, mode: 'update' | 'new' = 'update'): Promise<boolean> => (
    // Not gated up front: "Save as new" needs no confirmed base, and an
    // update still checks inside (assertRouteBaseVerified).
    (await runRouteEdit(() => saveCurrentRouteUnlocked(name, mode), { requireConfirmedRoute: false })) === true
  );

  const saveCurrentRouteUnlocked = async (name: string, mode: 'update' | 'new'): Promise<boolean> => {
    const optimizationResult = optimizationResultRef.current;
    const facilities = facilitiesStateRef.current;
    const routeFacilityIds = routeFacilityIdsRef.current;
    if (!optimizationResult || !currentAccount || !lastUsedSettings || !homeBase) return false;

    // No row loaded yet — fall back to inserting a new row even if the
    // caller asked for update. Keeps the dialog's "Update" button safe
    // when invoked from a fresh-but-unsaved state.
    const effectiveMode: 'update' | 'new' =
      mode === 'update' && currentRouteId ? 'update' : 'new';

    try {
      // Overwriting the loaded row needs the same freshness check as edits.
      if (effectiveMode === 'update') assertRouteBaseVerified(currentRouteId);
      // Detect name collisions with OTHER rows. In update mode we
      // exclude the currently-loaded id so renaming a route to itself
      // doesn't trip the confirm. In new mode we don't have a current
      // id to exclude.
      let collisionQuery = supabase
        .from('route_plans')
        .select('id, name')
        .eq('account_id', currentAccount.id)
        .eq('name', name);
      if (effectiveMode === 'update' && currentRouteId) {
        collisionQuery = collisionQuery.neq('id', currentRouteId);
      }
      const { data: existingRoutes, error: checkError } = await collisionQuery;
      if (checkError) throw checkError;
      if (!isRenderScopeCurrent()) return false;

      if (existingRoutes && existingRoutes.length > 1) {
        throw new Error('More than one saved route uses this name. Rename the duplicates before replacing one.');
      }

      let replacementRouteId: string | null = null;
      if (existingRoutes && existingRoutes.length === 1) {
        const confirmOverwrite = window.confirm(
          `A saved route named "${name}" already exists. Do you want to overwrite it?`
        );
        if (!confirmOverwrite) return false;
        replacementRouteId = existingRoutes[0].id;
      }

      // Include routeFacilityIds in plan_data so custom selections persist
      const planDataToSave = routeFacilityIds !== null
        ? { ...optimizationResult, _routeFacilityIds: routeFacilityIds }
        : optimizationResult;

      const routeAssignments: RouteAssignment[] = optimizationResult.routes.flatMap(route =>
        route.facilities.map(routeFacility => {
          const facilityRecord = routeFacility.id
            ? facilities.find(facility => facility.id === routeFacility.id)
            : facilities.find(facility => facility.name === routeFacility.name);
          if (!facilityRecord) {
            throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
          }
          return {
            facility_id: facilityRecord.id,
            day_assignment: route.day,
            team_assignment: facilityRecord.team_assignment || 1,
          };
        }),
      );
      const uploadBatchId = facilities.find(facility => facility.upload_batch_id)?.upload_batch_id;
      if (effectiveMode === 'new' && !uploadBatchId) {
        throw new Error('The route cannot be saved because its upload batch is missing.');
      }

      const { data: savedRoute, error: saveError } = await supabase.rpc(
        'save_named_route_plan_with_assignments',
        {
          target_account_id: currentAccount.id,
          target_route_plan_id: effectiveMode === 'update' ? currentRouteId : null,
          target_user_id: DEMO_USER_ID,
          target_upload_batch_id: uploadBatchId ?? null,
          target_plan_data: stampRoutePlanAssignments(planDataToSave, routeAssignments),
          target_total_days: optimizationResult.totalDays,
          target_total_miles: optimizationResult.totalMiles,
          target_total_facilities: optimizationResult.totalFacilities,
          target_name: name,
          target_settings: lastUsedSettings,
          target_home_base_data: homeBase,
          target_assignments: routeAssignments,
          target_mark_last_viewed: true,
          target_replace_route_plan_id: replacementRouteId,
        },
      );
      if (saveError) throw saveError;
      if (!savedRoute?.id) throw new Error('The route save did not return a route ID.');
      if (!isRenderScopeCurrent()) return false;
      // The server now holds exactly this plan under this id.
      verifiedRouteIdRef.current = savedRoute.id;

      applyRouteAssignmentsLocally(routeAssignments);
      setCurrentRouteId(savedRoute.id);
      setCurrentRouteName(savedRoute.name ?? name);

      return true;
    } catch (err: any) {
      console.error('Error saving route:', err);
      if (isRenderScopeCurrent()) setError(err?.message || 'Failed to save the route.');
      return false;
    }
  };

  const handleRemoveDeletedFacilities = async () => {
    await runRouteEdit(removeDeletedFacilitiesUnlocked);
  };

  const removeDeletedFacilitiesUnlocked = async () => {
    const optimizationResult = optimizationResultRef.current;
    const facilities = facilitiesStateRef.current;
    if (!optimizationResult || !currentRouteId || !currentAccount || !lastUsedSettings || !homeBase) {
      setError('The current saved route is not ready to update. Reload it and try again.');
      return;
    }

    setIsGenerating(true);
    setError(null);
    try {
      const currentById = new Map(facilities.map(facility => [facility.id, facility]));
      const currentByName = new Map(facilities.map(facility => [facility.name, facility]));
      const rebuiltRoutes: DailyRoute[] = [];

      for (const route of optimizationResult.routes) {
        const retainedFacilities = route.facilities.filter(routeFacility => {
          const currentFacility = routeFacility.id
            ? currentById.get(routeFacility.id)
            : currentByName.get(routeFacility.name);
          if (!currentFacility) {
            console.log(`[RemoveDeleted] Removing ${routeFacility.name} from Day ${route.day}`);
          }
          return Boolean(currentFacility);
        });
        if (retainedFacilities.length === route.facilities.length) {
          // Untouched days (including empty team placeholder days) stay as is.
          rebuiltRoutes.push(route);
          continue;
        }
        if (retainedFacilities.length === 0) continue;

        const routeTeamAssignment = inferRouteTeamAssignment(
          { ...route, facilities: retainedFacilities },
          effectiveUserTeam ?? 1,
        );
        // Remove the deleted stops by identity; stop indexes are not unique.
        let retainedRoute: DailyRoute = route;
        for (const stop of route.facilities) {
          if (!retainedFacilities.includes(stop)) retainedRoute = withoutRouteStop(retainedRoute, stop);
        }
        rebuiltRoutes.push(await rebuildRouteDayForTeam(
          retainedRoute,
          routeTeamAssignment,
          lastUsedSettings,
        ));
      }

      const updatedRoutes = rebuiltRoutes
        .sort((a, b) => a.day - b.day)
        .map((route, index) => ({ ...route, day: index + 1 }));
      const newResult: OptimizationResult = {
        routes: updatedRoutes,
        totalDays: updatedRoutes.length,
        totalMiles: updatedRoutes.reduce((sum, route) => sum + route.totalMiles, 0),
        totalFacilities: updatedRoutes.reduce((sum, route) => sum + route.facilities.length, 0),
        totalDriveTime: updatedRoutes.reduce((sum, route) => sum + route.totalDriveTime, 0),
        totalVisitTime: updatedRoutes.reduce((sum, route) => sum + route.totalVisitTime, 0),
        totalTime: updatedRoutes.reduce((sum, route) => sum + route.totalTime, 0),
      };

      const routeAssignments: RouteAssignment[] = newResult.routes.flatMap(route =>
        route.facilities.map(routeFacility => {
          const record = routeFacility.id
            ? currentById.get(routeFacility.id)
            : currentByName.get(routeFacility.name);
          if (!record) {
            throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
          }
          return {
            facility_id: record.id,
            day_assignment: route.day,
            team_assignment: record.team_assignment || 1,
          };
        })
      );
      const remainingFacilityIds = new Set(
        routeAssignments.map(assignment => assignment.facility_id),
      );
      const currentStopList = routeFacilityIdsRef.current;
      const nextRouteFacilityIds = currentStopList !== null
        ? currentStopList.filter(id => remainingFacilityIds.has(id))
        : null;
      const planData = nextRouteFacilityIds !== null
        ? { ...newResult, _routeFacilityIds: nextRouteFacilityIds }
        : newResult;

      await persistRoutePlanWithAssignments({
        result: newResult,
        planData,
        settings: lastUsedSettings,
        assignments: routeAssignments,
        routePlanId: currentRouteId,
        routeName: currentRouteName || 'Route',
      });
      if (!isRenderScopeCurrent()) return;

      applyRouteAssignmentsLocally(routeAssignments);
      commitRoutePlan(newResult);
      commitRouteFacilityIds(nextRouteFacilityIds);
      setShowDeletedAlert(false);
      setDeletedFacilities([]);
    } catch (err: any) {
      console.error('[RemoveDeleted] Route update failed:', err);
      if (isRenderScopeCurrent()) setError(err?.message || 'Failed to remove deleted facilities from the route.');
    } finally {
      setIsGenerating(false);
    }
  };

  // Not locked itself: RouteResults calls it inside runRouteEdit.
  const persistRouteListResult = async (editedResult: OptimizationResult): Promise<boolean> => {
    // Read the latest plan: the list may call this after an earlier save
    // (or a realtime refresh) has replaced the plan it rendered from.
    const optimizationResult = optimizationResultRef.current;
    const facilities = facilitiesStateRef.current;
    const routeFacilityIds = routeFacilityIdsRef.current;
    if (!optimizationResult || !currentRouteId || !currentAccount || !lastUsedSettings || !homeBase) {
      setError('The current saved route is not ready to update. Reload it and try again.');
      return false;
    }

    try {
      // RouteResults receives the current team's view. Merge those globally
      // numbered days back into the full account plan so a Team 2 edit never
      // drops Team 1's routes from plan_data.
      let nextRoutes = editedResult.routes;
      const visibleTeamPlan = effectiveUserTeam !== null
        ? filterOptimizationResultByTeam(optimizationResult, facilities, effectiveUserTeam)
        : null;
      if (visibleTeamPlan) {
        const previouslyVisibleDays = new Set(
          visibleTeamPlan.routes.map(route => route.day),
        );
        nextRoutes = [
          ...optimizationResult.routes.filter(route => !previouslyVisibleDays.has(route.day)),
          ...editedResult.routes,
        ].sort((a, b) => a.day - b.day);
      }
      // Day numbers are account-wide assignment keys. Compact them only after
      // the edited team view has been merged with every other team, then save
      // every affected facility in the same transaction.
      // Stop indexes are renumbered here as well (account position + 1, the
      // scheme day rebuilds use), with each day's sequence rewritten to match,
      // so the saved plan never mixes the list's numbering with the map's.
      nextRoutes = [...nextRoutes]
        .sort((a, b) => a.day - b.day)
        .map((route, index) => normalizeRouteDayIndexes(
          { ...route, day: index + 1 },
          stop => {
            const recordIndex = facilities.findIndex(facility =>
              (stop.id && facility.id === stop.id)
              || (!stop.id && facility.name === stop.name)
            );
            return recordIndex >= 0 ? recordIndex + 1 : stop.index;
          },
        ));

      const nextResult: OptimizationResult = {
        routes: nextRoutes,
        totalDays: nextRoutes.length,
        totalMiles: nextRoutes.reduce((sum, route) => sum + route.totalMiles, 0),
        totalFacilities: nextRoutes.reduce((sum, route) => sum + route.facilities.length, 0),
        totalDriveTime: nextRoutes.reduce((sum, route) => sum + route.totalDriveTime, 0),
        totalVisitTime: nextRoutes.reduce((sum, route) => sum + route.totalVisitTime, 0),
        totalTime: nextRoutes.reduce((sum, route) => sum + route.totalTime, 0),
      };
      const routeAssignments: RouteAssignment[] = nextRoutes.flatMap(route =>
        route.facilities.map(routeFacility => {
          const record = facilities.find(facility =>
            (routeFacility.id && facility.id === routeFacility.id)
            || (!routeFacility.id && facility.name === routeFacility.name)
          );
          if (!record) {
            throw new Error(`Could not match ${routeFacility.name} to its facility record.`);
          }
          return {
            facility_id: record.id,
            day_assignment: route.day,
            team_assignment: record.team_assignment || effectiveUserTeam || 1,
          };
        })
      );
      const planData = routeFacilityIds !== null
        ? { ...nextResult, _routeFacilityIds: routeFacilityIds }
        : nextResult;

      await persistRoutePlanWithAssignments({
        result: nextResult,
        planData,
        settings: lastUsedSettings,
        assignments: routeAssignments,
        routePlanId: currentRouteId,
        routeName: currentRouteName || 'Route',
      });
      if (!isRenderScopeCurrent()) return false;
      applyRouteAssignmentsLocally(routeAssignments);
      commitRoutePlan(nextResult);
      return true;
    } catch (err: any) {
      console.error('[RouteList] Atomic route update failed:', err);
      if (isRenderScopeCurrent()) setError(err?.message || 'Failed to update the route.');
      return false;
    }
  };

  // Close profile dropdown on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (profileDropdownRef.current && !profileDropdownRef.current.contains(event.target as Node)) {
        setShowProfileDropdown(false);
      }
    }
    if (showProfileDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [showProfileDropdown]);

  // Get user initials for avatar
  const userInitials = useMemo(() => {
    if (user?.fullName) {
      return user.fullName
        .split(' ')
        .map(n => n[0])
        .join('')
        .toUpperCase()
        .slice(0, 2);
    }
    if (user?.email) {
      return user.email.charAt(0).toUpperCase();
    }
    return '?';
  }, [user?.fullName, user?.email]);

  async function handleSignOut() {
    await signOut();
    navigate('/login');
  }

  if (accountLoading || isLoadingFacilities) {
    const message = accountLoading ? 'Loading account...' : 'Loading your workspace...';
    return <LoadingScreen message={message} />;
  }

  if (!currentAccount) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-white to-green-50 flex items-center justify-center">
        <div className="max-w-md w-full bg-white rounded-lg shadow-xl p-8 text-center">
          <Building2 className="w-16 h-16 text-gray-300 mx-auto mb-4" />
          <h2 className="text-2xl font-bold text-gray-900 mb-2">No Account Access</h2>
          <p className="text-gray-600 mb-6">
            You don't have access to any accounts yet. Please contact your administrator.
          </p>
          <button
            onClick={handleSignOut}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  const showSignatureBanner = user && !user.signatureCompleted && accountRole === 'user' && !signatureBannerDismissed;

  return (
    <div className="min-h-screen flex flex-col bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-900 dark:to-gray-800 transition-colors duration-200">
      <RouteStatusCompletionNotice
        pending={routeStatusRuns.pendingInspectionCompletion}
        pendingCount={routeStatusRuns.pendingInspectionCompletionCount}
        retrying={Boolean(routeStatusRuns.savingFacilityIdByScope.spcc_inspection)}
        onRetry={routeStatusRuns.retryInspectionCompletion}
        onDismiss={routeStatusRuns.dismissInspectionCompletionError}
      />
      {showSignatureBanner && (
        <SignaturePromptBar onDismiss={() => setSignatureBannerDismissed(true)} />
      )}
      {!isFullScreenMap && (
        <header className="bg-white dark:bg-gray-800 shadow-sm border-b border-gray-200 dark:border-gray-700 transition-colors duration-200" style={{ marginTop: showSignatureBanner ? '60px' : '0' }}>
          <div className="mx-auto max-w-screen-2xl px-3 py-2 sm:px-6 sm:py-4 lg:px-8">
            <div className="flex items-center justify-between">
              <div className="flex min-w-0 items-center gap-2 sm:gap-3">
                <Route className="w-6 h-6 sm:w-8 sm:h-8 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-baseline gap-1.5">
                    <h1 className="text-base sm:text-2xl leading-tight font-bold text-gray-900 dark:text-white whitespace-nowrap">Survey-Route</h1>
                    <span className="hidden sm:inline text-xs text-gray-500 dark:text-gray-400">by BEAR DATA</span>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <AccountSwitcher
                      accounts={accounts.map((account) => ({ id: account.id, name: getAccountDisplayName(account) }))}
                      currentAccountId={currentAccount.id}
                      onSelect={async (accountId) => {
                        setShowProfileDropdown(false);
                        if (await selectAccount(accountId)) setCurrentView('facilities');
                      }}
                    />
                    {teamCount > 1 && effectiveUserTeam && (
                      <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800 border border-blue-200 dark:bg-blue-900/40 dark:text-blue-200 dark:border-blue-800 whitespace-nowrap">
                        Team {effectiveUserTeam}
                      </span>
                    )}
                    {teamCount > 1 && !effectiveUserTeam && (
                      <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800 border border-gray-200 dark:bg-gray-700 dark:text-gray-200 dark:border-gray-600 whitespace-nowrap">
                        All Teams
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-shrink-0 items-center gap-1 sm:gap-2">
                {user?.id && currentAccount?.id && (
                  <NotificationsPanel
                    userId={user.authUserId || user.id}
                    accountId={currentAccount.id}
                    onOpenSettings={() => {
                      setActiveSettingsTab('notifications');
                      localStorage.setItem('currentView', 'settings');
                      setCurrentView('settings');
                    }}
                    onNotificationClick={(facilityId, notification) => {
                      const ldarAlertType = notification?.metadata?.ldar_alert_type as string | undefined;
                      if (ldarAlertType === 'ldar_cert_expiring' && canAccessLdarMode) {
                        setAiOpenedHub({ hub: 'ldar_overview', tab: 'certifications' });
                        return;
                      }
                      if (ldarAlertType === 'ldar_annual_report_due' && canAccessLdarMode) {
                        setAiOpenedHub({ hub: 'ldar_reports' });
                        return;
                      }
                      const fac = facilities.find(f => f.id === facilityId);
                      if (!fac) return;
                      if (notification?.metadata?.category === 'ldar' && canAccessLdarMode) {
                        const targetTab =
                          ldarAlertType?.includes('leak') || ldarAlertType === 'ldar_dor_pending'
                            ? 'leaks'
                            : ldarAlertType === 'ldar_site_plan_needed'
                              ? 'site_plan'
                              : ldarAlertType === 'ldar_daily_qa_missing'
                                ? 'surveys'
                                : 'schedule';
                        setAiOpenedLdarFacility({
                          facility: fac,
                          tab: targetTab,
                        });
                      } else if (notification?.notification_type?.startsWith('spcc_')) {
                        setAiOpenedSpccPlanFacility(fac);
                      } else {
                        setAiOpenedFacility(fac);
                      }
                    }}
                  />
                )}
                <button
                  onClick={toggleDarkMode}
                  className="flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                  title={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                >
                  {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                  <span className="hidden sm:inline">{darkMode ? 'Light' : 'Dark'}</span>
                </button>
                {user?.isAgencyOwner && (
                  <button
                    onClick={() => navigate('/agency')}
                    className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-700 dark:text-gray-200 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
                  >
                    <Building2 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Back to Agency</span>
                  </button>
                )}

                {/* Profile Avatar + Dropdown */}
                <div className="relative" ref={profileDropdownRef}>
                  <button
                    onClick={() => setShowProfileDropdown(!showProfileDropdown)}
                    className="w-9 h-9 rounded-full bg-blue-600 flex items-center justify-center text-white font-semibold text-sm hover:bg-blue-700 transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
                    title={user?.fullName || user?.email || 'Profile'}
                  >
                    {userInitials}
                  </button>

                  {showProfileDropdown && (
                    <div className="absolute right-0 mt-2 w-64 bg-white dark:bg-gray-800 rounded-lg shadow-xl border border-gray-200 dark:border-gray-700 py-1 z-[80]">
                      {/* User info header */}
                      <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-700">
                        <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                          {user?.fullName || 'User'}
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                          {user?.email}
                        </p>
                      </div>

                      {accounts.length > 1 && (
                        <>
                          <div className="px-4 pt-3 pb-1">
                            <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                              Switch Account
                            </p>
                          </div>
                          <div className="max-h-56 overflow-y-auto py-1">
                            {accounts.map((acc) => {
                              const isCurrent = currentAccount?.id === acc.id;
                              return (
                                <button
                                  key={acc.id}
                                  onClick={async () => {
                                    setShowProfileDropdown(false);
                                    if (isCurrent) return;
                                    await selectAccount(acc.id);
                                    setCurrentView('facilities');
                                  }}
                                  className={`w-full flex items-center justify-between gap-2 px-4 py-2 text-sm transition-colors ${
                                    isCurrent
                                      ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 font-medium cursor-default'
                                      : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700'
                                  }`}
                                  title={isCurrent ? 'Currently active' : `Switch to ${getAccountDisplayName(acc)}`}
                                >
                                  <span className="flex items-center gap-2.5 min-w-0">
                                    <Building2 className="w-4 h-4 flex-shrink-0" />
                                    <span className="truncate">{getAccountDisplayName(acc)}</span>
                                  </span>
                                  {isCurrent && <CheckCircle className="w-4 h-4 flex-shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                          <div className="border-t border-gray-100 dark:border-gray-700 my-1" />
                        </>
                      )}

                      <button
                        onClick={() => {
                          setShowProfileDropdown(false);
                          setShowProfileModal(true);
                        }}
                        className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                      >
                        <User className="w-4 h-4" />
                        Profile Settings
                      </button>

                      {user?.isAgencyOwner && (
                        <button
                          onClick={() => {
                            setShowProfileDropdown(false);
                            navigate('/agency');
                          }}
                          className="flex sm:hidden w-full items-center gap-2.5 px-4 py-2.5 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                        >
                          <Building2 className="w-4 h-4" />
                          Back to Agency
                        </button>
                      )}

                      <div className="border-t border-gray-100 dark:border-gray-700 my-1" />

                      <button
                        onClick={() => {
                          setShowProfileDropdown(false);
                          handleSignOut();
                        }}
                        className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                      >
                        <LogOut className="w-4 h-4" />
                        Sign Out
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </header>
      )}

      {(!isFullScreenMap || (currentView !== 'route-planning' && currentView !== 'survey')) && (() => {
        const modeOptions = globalModeOptions;
        const resolvedActiveModeId = (() => {
          if (activeSurveyTypeId && modeOptions.some((o) => o.id === activeSurveyTypeId)) {
            return activeSurveyTypeId;
          }
          if (modeOptions.some((o) => o.id === surveyType)) return surveyType;
          const byKind = dbSurveyTypes.find((t) => t.system_kind != null && t.system_kind === surveyType);
          if (byKind && modeOptions.some((o) => o.id === byKind.id)) return byKind.id;
          return modeOptions[0]?.id ?? 'all';
        })();

        const handleSelectGlobalMode = (nextId: string) => {
          const picked = modeOptions.find((o) => o.id === nextId);
          setSurveyType(nextId);
          if (picked && !picked.isSystem) {
            setActiveSurveyTypeId(nextId);
          } else {
            setActiveSurveyTypeId(null);
          }
        };

        return (
        <nav ref={modeSwitcherNavRef} className="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 sticky top-0 z-[70] transition-colors duration-200">
          <div className="mx-auto max-w-screen-2xl px-3 sm:px-6 lg:px-8">
            <div className="flex justify-between items-center gap-3 py-1.5 sm:py-2">
              {/* Desktop navigation - hidden on mobile */}
              <div className="hidden md:flex gap-1 overflow-x-auto scrollbar-hide shrink-0">
                {canAccessTab('facilities') && (
                  <button
                    onClick={() => {
                      setIsFullScreenMap(false);
                      setCurrentView('facilities');
                    }}
                    className={`flex items-center gap-2 px-3.5 py-2 rounded-md transition-colors whitespace-nowrap text-sm ${currentView === 'facilities'
                      ? 'bg-blue-100 dark:bg-gray-900/80 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                      }`}
                  >
                    <Building2 className="w-4 h-4" />
                    <span>Facilities</span>
                  </button>
                )}
                {canAccessTab('route-planning') && (
                  <button
                    onClick={() => {
                      const isMobile = window.innerWidth < 768;
                      if (isMobile && currentView !== 'route-planning' && optimizationResult) {
                        setIsFullScreenMap(true);
                      }
                      setCurrentView('route-planning');
                    }}
                    disabled={facilities.length === 0}
                    className={`flex items-center gap-2 px-3.5 py-2 rounded-md transition-colors whitespace-nowrap text-sm ${currentView === 'route-planning'
                      ? 'bg-blue-100 dark:bg-gray-900/80 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                      } disabled:opacity-50 disabled:cursor-not-allowed`}
                  >
                    <MapPin className="w-4 h-4" />
                    <span>Route Planning</span>
                  </button>
                )}
                {canAccessTab('survey') && (
                  <button
                    onClick={() => setCurrentView('survey')}
                    disabled={!optimizationResult}
                    title={optimizationResult ? undefined : 'Generate a route first — Survey Mode follows your planned route'}
                    className={`flex items-center gap-2 px-3.5 py-2 rounded-md transition-colors whitespace-nowrap text-sm ${currentView === 'survey'
                      ? 'bg-blue-100 dark:bg-gray-900/80 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                      } disabled:opacity-50 disabled:cursor-not-allowed`}
                  >
                    <Navigation2 className="w-4 h-4" />
                    <span>Survey Mode</span>
                  </button>
                )}
                {canAccessTab('settings') && (
                  <button
                    onClick={() => {
                      setIsFullScreenMap(false);
                      setCurrentView('settings');
                    }}
                    className={`flex items-center gap-2 px-3.5 py-2 rounded-md transition-colors whitespace-nowrap text-sm ${currentView === 'settings'
                      ? 'bg-blue-100 dark:bg-gray-900/80 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                      }`}
                  >
                    <UserCog className="w-4 h-4" />
                    <span>Settings</span>
                  </button>
                )}
              </div>

              {/* Wide desktop (lg+): smooth inline Liquid Glass mode switcher on right of nav bar */}
              <div className="hidden lg:flex items-center justify-end min-w-0">
                <GlobalModeSwitcher
                  options={modeOptions}
                  activeId={resolvedActiveModeId}
                  onSelect={handleSelectGlobalMode}
                  expanded={modeBarExpanded}
                  onExpandedChange={setModeBarExpanded}
                  variant="desktop-inline"
                />
              </div>

              {/* Medium tablet (md..lg): compact toggle chip on right; expanded bar drops cleanly underneath */}
              <div className="hidden md:flex lg:hidden items-center justify-end shrink-0">
                <GlobalModeSwitcher
                  options={modeOptions}
                  activeId={resolvedActiveModeId}
                  onSelect={handleSelectGlobalMode}
                  expanded={modeBarExpanded}
                  onExpandedChange={setModeBarExpanded}
                  variant="chip-only"
                />
              </div>

              {/* Mobile - Current view name on left, compact mode chip + hamburger on right */}
              <div className="flex md:hidden items-center justify-between w-full gap-2">
                <span className="text-base font-semibold text-gray-900 dark:text-white truncate">
                  {currentView === 'facilities' && 'Facilities'}
                  {currentView === 'route-planning' && 'Route Planning'}
                  {currentView === 'survey' && 'Survey Mode'}
                  {currentView === 'settings' && 'Settings'}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <GlobalModeSwitcher
                    options={modeOptions}
                    activeId={resolvedActiveModeId}
                    onSelect={handleSelectGlobalMode}
                    expanded={modeBarExpanded}
                    onExpandedChange={setModeBarExpanded}
                    variant="chip-only"
                  />
                  <button
                    onClick={() => setShowMobileMenu(!showMobileMenu)}
                    className="p-2 rounded-md text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                  >
                    {showMobileMenu ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
                  </button>
                </div>
              </div>
            </div>

            {/* Responsive smooth drop-underneath mode bar for mobile & medium tablet */}
            {!showMobileMenu && (
              <div className="lg:hidden">
                <GlobalModeSwitcher
                  options={modeOptions}
                  activeId={resolvedActiveModeId}
                  onSelect={handleSelectGlobalMode}
                  expanded={modeBarExpanded}
                  onExpandedChange={setModeBarExpanded}
                  variant="sub-bar"
                />
              </div>
            )}

            {/* Mobile menu dropdown */}
            {showMobileMenu && (
              <div className="md:hidden py-2 border-t border-gray-200 dark:border-gray-700">
                <div className="flex flex-col gap-1">
                  {canAccessTab('facilities') && (
                    <button
                      onClick={() => {
                        setIsFullScreenMap(false);
                        setCurrentView('facilities');
                        setShowMobileMenu(false);
                      }}
                      className={`flex items-center gap-2 px-4 py-3 rounded-md transition-colors ${currentView === 'facilities'
                        ? 'bg-blue-100 dark:bg-gray-800 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                        }`}
                    >
                      <Building2 className="w-5 h-5" />
                      <span>Facilities</span>
                    </button>
                  )}
                  {canAccessTab('route-planning') && (
                    <button
                      onClick={() => {
                        const isMobile = window.innerWidth < 768;
                        if (isMobile && currentView !== 'route-planning' && optimizationResult) {
                          setIsFullScreenMap(true);
                        }
                        setCurrentView('route-planning');
                        setShowMobileMenu(false);
                      }}
                      disabled={facilities.length === 0}
                      className={`flex items-center gap-2 px-4 py-3 rounded-md transition-colors ${currentView === 'route-planning'
                        ? 'bg-blue-100 dark:bg-gray-800 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                        } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                      <MapPin className="w-5 h-5" />
                      <span>Route Planning</span>
                    </button>
                  )}
                  {canAccessTab('survey') && (
                    <button
                      onClick={() => {
                        setCurrentView('survey');
                        setShowMobileMenu(false);
                      }}
                      disabled={!optimizationResult}
                      className={`flex items-center gap-2 px-4 py-3 rounded-md transition-colors ${currentView === 'survey'
                        ? 'bg-blue-100 dark:bg-gray-800 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                        } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                      <Navigation2 className="w-5 h-5" />
                      <span className="flex flex-col items-start leading-tight">
                        <span>Survey Mode</span>
                        {/* A greyed-out item with no reason reads as broken.
                            Survey Mode follows a planned route, so it only
                            unlocks once one exists. */}
                        {!optimizationResult && (
                          <span className="text-[11px] font-normal text-gray-400 dark:text-gray-500">
                            Generate a route first
                          </span>
                        )}
                      </span>
                    </button>
                  )}
                  {canAccessTab('settings') && (
                    <button
                      onClick={() => {
                        setIsFullScreenMap(false);
                        setCurrentView('settings');
                        setShowMobileMenu(false);
                      }}
                      className={`flex items-center gap-2 px-4 py-3 rounded-md transition-colors ${currentView === 'settings'
                        ? 'bg-blue-100 dark:bg-gray-800 dark:shadow-[inset_0_2px_4px_0_rgba(0,0,0,0.3)] text-blue-700 dark:text-blue-200 font-medium'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                        }`}
                    >
                      <UserCog className="w-5 h-5" />
                      <span>Settings</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </nav>
        );
      })()}

      <main className={
        currentView === 'survey'
          ? 'flex-1'
          : currentView === 'route-planning'
            ? 'flex-1 w-full'
            : currentView === 'facilities'
              ? 'flex-1 min-h-0 w-full max-w-7xl mx-auto px-2 sm:px-6 lg:px-8 py-2 sm:py-8'
              : 'flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8'
      }>
        {error && (
          <div className={`mb-6 p-4 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-200 ${currentView === 'survey' ? 'mx-4 mt-4' : ''}`}>
            <p className="whitespace-pre-line">{error}</p>
            <button
              onClick={() => setError(null)}
              className="mt-2 text-sm text-red-600 dark:text-red-300 hover:text-red-800 dark:hover:text-red-100 underline"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className={currentView === 'facilities' && canAccessTab('facilities') ? '' : 'hidden'}>
          <FacilitiesManager
            // Remount on account switch so every per-account state
            // initializer (filters, columns, sort, search) re-hydrates
            // from the new account's prefs instead of carrying over the
            // previous account's snapshot. Belt-and-braces alongside
            // the accountId reset in useFacilitiesPreferences.
            key={currentAccount.id}
            facilities={facilities}
            accountId={currentAccount.id}
            userId={user?.authUserId || ''}
            onFacilitiesChange={loadData}
            onLdarRouteStopCompleted={routeStatusRuns.completeLdarStop}
            onManualInspectionCompletion={routeStatusRuns.recordManualInspectionCompletion}
            isLoading={isLoadingFacilities}
            initialFacilityToEdit={facilityToEdit}
            onFacilityEditHandled={() => setFacilityToEdit(null)}
            onShowOnMap={showFacilityOnMap}
            onCoordinatesUpdated={(_facilityId, latitude, longitude) => {
              // Only auto-center the map on the saved coordinates when the
              // user is ALREADY in route-planning context. Saving lat/long
              // from the Facilities tab (or anywhere else) was previously
              // yanking the user out of their current view and dropping
              // them into the fullscreen map — surprising and wrong per
              // Israel: 'This should only happen if I'm on the route
              // planning page and I edit something from there.'
              if (currentView !== 'route-planning') {
                return;
              }
              console.log('[Coordinates Updated] Showing updated facility on map');
              setCompletedVisibility({
                hideAllCompleted: false,
                hideInternallyCompleted: false,
                hideExternallyCompleted: false,
                hideValidPlans: false,
                hideExpiringPlans: false,
              });
              viewingFacilityRef.current = true;
              setIsFullScreenMap(true);
              setMapTargetCoords({ latitude, longitude });
              // Don't clear targetCoords - let the map handle it naturally
            }}
            onCreateRoute={handleCreateRouteFromSelection}
            // Only available when a route is already loaded — adds the selected
            // facilities to that route instead of replacing it with a new one.
            onAddToCurrentRoute={
              optimizationResult ? handleAddFacilitiesToCurrentRoute : undefined
            }
            currentRouteFacilityIds={currentRouteFacilityIds}
            surveyTypes={dbSurveyTypes}
            activeSurveyTypeId={activeSurveyTypeId}
            onSurveyTypeSelect={setActiveSurveyTypeId}
            surveyTypesLoading={surveyTypesLoading}
            getFieldsForType={getFieldsForType}
            getSurveyData={getSurveyData}
            getCompletionStatus={getCompletionStatus}
            onSurveyDataSaved={refreshSurveyData}
            globalSurveyType={surveyType}
            onGlobalSurveyTypeChange={setSurveyType}
          />
        </div>

        {/* Legacy configure view handled by useEffect redirect */}

        {currentView === 'route-planning' && canAccessTab('route-planning') && (
          <div className="mx-auto max-w-screen-2xl px-3 py-3 sm:px-6 md:py-5 lg:px-8">
            <div className="space-y-3 md:space-y-5">
              {!optimizationResult && !isLoadingRoutes && homeBase && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <RoutePlanningControls
                    userId={currentAccount.id}
                    accountId={currentAccount.id}
                    authUserId={user?.authUserId || ''}
                    onGenerate={handleGenerateRoutes}
                    isGenerating={isGenerating}
                    disabled={!homeBase || facilities.length === 0}
                    lastUsedSettings={lastUsedSettings}
                  />
                  <div className="bg-white dark:bg-gray-800 rounded-lg shadow-md p-6 transition-colors">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <div className="w-8 h-8 rounded-lg bg-green-100 dark:bg-green-900/40 flex items-center justify-center">
                          <Home className="w-4 h-4 text-green-600 dark:text-green-400" />
                        </div>
                        <h2 className="text-lg font-semibold text-gray-800 dark:text-white">Home Base</h2>
                      </div>
                      <button
                        onClick={() => setShowHomeBaseModal(true)}
                        className="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 font-medium transition-colors"
                      >
                        Change
                      </button>
                    </div>
                    <p className="text-gray-700 dark:text-gray-300 text-sm">{homeBase.address}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                      {Number(homeBase.latitude).toFixed(5)}, {Number(homeBase.longitude).toFixed(5)}
                    </p>
                  </div>
                </div>
              )}

              {isLoadingRoutes && (
                <div className="flex flex-col items-center justify-center py-16 px-4">
                  <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg border border-gray-200 dark:border-gray-700 p-8 max-w-md w-full text-center">
                    <div className="mb-6 flex justify-center">
                      <div className="animate-spin rounded-full h-16 w-16 border-b-4 border-blue-600 dark:border-blue-400"></div>
                    </div>
                    <h3 className="text-xl font-semibold text-gray-800 dark:text-white mb-2">Loading Routes...</h3>
                    <p className="text-gray-600 dark:text-gray-300">Please wait while we load your route data.</p>
                  </div>
                </div>
              )}

              {!homeBase && !isLoadingRoutes && !optimizationResult && hasLoadedFromNetwork && (
                <div className="bg-white dark:bg-gray-800 rounded-xl shadow-md p-8 text-center transition-colors">
                  <div className="w-14 h-14 rounded-2xl bg-blue-100 dark:bg-blue-900/40 flex items-center justify-center mx-auto mb-4">
                    <Home className="w-7 h-7 text-blue-600 dark:text-blue-400" />
                  </div>
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">
                    Set Your Home Base
                  </h3>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mb-5">
                    Routes start and end at your home base. Set it up to get started.
                  </p>
                  <button
                    onClick={() => setShowHomeBaseModal(true)}
                    className="px-6 py-2.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium text-sm"
                  >
                    Configure Home Base
                  </button>
                </div>
              )}

              {isGenerating && optimizationResult && (
                <div className="flex flex-col items-center justify-center py-16 px-4">
                  <div className="bg-white/60 dark:bg-white/10 backdrop-blur-xl rounded-2xl shadow-lg ring-1 ring-black/5 dark:ring-white/15 p-8 max-w-md w-full text-center transition-colors">
                    <div className="mb-6 flex justify-center">
                      <div className="animate-spin rounded-full h-16 w-16 border-b-4 border-blue-600 dark:border-blue-400"></div>
                    </div>
                    <h3 className="text-xl font-semibold text-gray-800 dark:text-white mb-2">Updating Routes...</h3>
                    <p className="text-gray-500 dark:text-gray-300">Please wait while we apply your new settings.</p>
                  </div>
                </div>
              )}

              {optimizationResult && !isLoadingRoutes && !isGenerating && (
                <>
                  {!isFullScreenMap && (
                    <StickyStatsBar
                      totalDays={filteredOptimizationResult?.totalDays ?? optimizationResult.totalDays}
                      totalFacilities={filteredOptimizationResult?.totalFacilities ?? optimizationResult.totalFacilities}
                      totalMiles={filteredOptimizationResult?.totalMiles ?? optimizationResult.totalMiles}
                      totalDriveTime={filteredOptimizationResult?.totalDriveTime ?? optimizationResult.totalDriveTime}
                      totalVisitTime={filteredOptimizationResult?.totalVisitTime ?? optimizationResult.totalVisitTime}
                      totalTime={filteredOptimizationResult?.totalTime ?? optimizationResult.totalTime}
                      triggerElementId="main-stats-cards"
                    />
                  )}

                  <section
                    id="main-stats-cards"
                    className="relative z-50 grid grid-cols-1 overflow-visible rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800 lg:grid-cols-12"
                  >

                  {/* Route membership and marker visibility stay separate. The
                      map control can reveal markers without changing this stop list. */}
                  <div className="order-1 flex items-center border-b border-gray-200 px-3 py-2.5 dark:border-gray-700 sm:px-5 sm:py-3.5 lg:col-span-6">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-gray-900 dark:text-white text-sm font-semibold">
                        <CheckCircle className="w-4 h-4 shrink-0 text-blue-600 dark:text-blue-400" />
                        <span className="truncate">{currentRouteName || 'Current route'}</span>
                        <span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-700/80 dark:text-gray-300">
                          {filteredOptimizationResult?.totalFacilities ?? optimizationResult.totalFacilities} stops
                        </span>
                      </div>
                      {/* The scope line is reference detail, not something to
                          act on — on a phone it only costs a line of the map. */}
                      <p className="mt-0.5 hidden text-xs text-gray-500 dark:text-gray-400 sm:block">
                        {routeFacilityIds !== null ? 'Selected stop list' : 'All eligible facilities'}
                      </p>
                    </div>
                  </div>

                  {surveyTypeKind === 'spcc_plan' && (
                    // Until an outing actually starts this band is pure
                    // explainer, so a phone skips it and keeps the pixels for
                    // the map. Once there is a run (or an error) to report it
                    // comes back as a single compact line.
                    <div className={`order-4 border-b border-gray-200 px-3 py-2 dark:border-gray-700 sm:px-5 sm:py-3 lg:order-5 lg:col-span-5 lg:border-b-0 ${
                      planRouteRun.run || planRouteRun.error ? '' : 'hidden sm:block'
                    }`}>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="min-w-0">
                          <div className="flex min-w-0 items-center gap-2">
                            <Image className="w-4 h-4 shrink-0 text-blue-600 dark:text-blue-400" />
                            <h2 className="truncate text-sm font-semibold text-gray-900 dark:text-white">
                              <span className="sm:hidden">Outing photos</span>
                              <span className="hidden sm:inline">Outing Photo Progress</span>
                            </h2>
                            {planRouteRun.run && (
                              <span className="shrink-0 text-xs font-medium text-gray-500 dark:text-gray-400 sm:hidden">
                                {planRouteRun.completedCount}/{planRouteRun.totalCount}
                              </span>
                            )}
                          </div>
                          {planRouteRun.run ? (
                            <p className="mt-0.5 hidden text-xs text-gray-600 dark:text-gray-300 sm:block">
                              {planRouteRun.completedCount} of {planRouteRun.totalCount} stops completed on this outing.
                            </p>
                          ) : (
                            <p className="mt-0.5 hidden text-xs text-gray-600 dark:text-gray-300 sm:block">
                              {currentRouteId
                                ? 'Starts automatically when the first stop is marked done'
                                : 'Save this route to track outing progress'}
                            </p>
                          )}
                          {planRouteRun.error && (
                            <p className="mt-1 text-xs text-red-600 dark:text-red-400">{planRouteRun.error}</p>
                          )}
                        </div>

                        {planRouteRun.run && planRouteRun.totalCount > 0 && (
                          <div className="w-full shrink-0 sm:w-40">
                            <div
                              className="h-2 w-full rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden"
                              role="progressbar"
                              aria-label="Outing photo progress"
                              aria-valuemin={0}
                              aria-valuemax={planRouteRun.totalCount}
                              aria-valuenow={planRouteRun.completedCount}
                            >
                              <div
                                className="h-full bg-green-600 text-white transition-all"
                                style={{
                                  width: `${Math.round((planRouteRun.completedCount / planRouteRun.totalCount) * 100)}%`,
                                }}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {(!isFullScreenMap || showRefreshOptions) && (
                    <div className={isFullScreenMap
                      ? 'fixed inset-0 z-[9999]'
                      : 'order-5 flex items-center border-b border-gray-200 px-3 py-2.5 dark:border-gray-700 sm:px-5 sm:py-3.5 lg:order-2 lg:col-span-6 lg:justify-end'}>
                    <RouteResults
                      result={optimizationResult}
                      settings={lastUsedSettings}
                      facilities={facilities}
                      userId={user?.authUserId || currentAccount.id}
                      teamNumber={effectiveUserTeam ?? 1}
                      accountId={currentAccount.id}
                      onSaveCurrentRoute={handleSaveCurrentRoute}
                      onLoadRoute={handleLoadRoute}
                      onRouteRenamed={handleRouteRenamed}
                      currentRouteId={currentRouteId || undefined}
                      currentRouteName={currentRouteName || undefined}
                      nextRouteDayNumber={nextRouteDayNumber}
                      routeStopCount={filteredOptimizationResult?.totalFacilities ?? optimizationResult.totalFacilities}
                      routeScopeIsSubset={routeFacilityIds !== null}
                      onUseAllEligible={routeFacilityIds !== null
                        ? async (updatedSettings, facilitiesOverride) => {
                            return handleGenerateRoutes(updatedSettings, 'update-current', facilitiesOverride);
                          }
                        : undefined}
                      onRegenerateAllEligible={async (updatedSettings, facilitiesOverride) => {
                        return handleGenerateRoutes(updatedSettings, 'update-current', facilitiesOverride);
                      }}
                      planRouteProgress={planRouteProgressProps}
                      onConfigureHomeBase={() => setShowHomeBaseModal(true)}
                      showRefreshOptions={showRefreshOptions}
                      onShowRefreshOptions={setShowRefreshOptions}
                      homeBase={visibleHomeBase || undefined}
                      onPersistRouteResult={persistRouteListResult}
                      onMoveFacility={handleRouteListMoveFacility}
                      onMoveFacilities={handleBulkReassignFacilities}
                      onAddFacilitiesToRoute={handleAddFacilitiesToCurrentRoute}
                      onUpdateResult={commitRoutePlan}
                      isRouteEditing={isRouteEditing}
                      runRouteEdit={runRouteEdit}
                      visitDurationFor={visitDurationFor}
                      onRefresh={async () => {
                        console.log('RouteResults onRefresh called (settings panel)');
                        setTriggerFitBounds(prev => prev + 1);
                        // Reload latest settings from database
                        const { data: latestSettings, error } = await supabase
                          .from('user_settings')
                          .select('*')
                          .eq('account_id', currentAccount.id)
                          .maybeSingle();
                        if (!isRenderScopeCurrent()) return;

                        if (error) {
                          console.error('Error loading settings for refresh:', error);
                          alert(`Failed to load settings: ${error.message}`);
                          return;
                        }

                        // CRITICAL: when the user originally created a route from a
                        // hand-picked selection (routeFacilityIds set), Apply & Re-optimize
                        // from the settings drawer must stay scoped to that selection.
                        // Falling through to handleGenerateRoutes here was the bug behind
                        // "I had 17 selected, re-optimized, suddenly 27 on the map" — that
                        // path generates over EVERY facility for the current survey type.
                        const settingsToUse = latestSettings ?? lastUsedSettings;
                        if (!settingsToUse) {
                          alert('Settings not found. Please configure settings first.');
                          return;
                        }
                        await regenerateCurrentRouteScope(settingsToUse);
                      }}
                      onFacilitiesUpdated={loadData}
                      isRefreshing={isGenerating}
                      showOnlySettings={true}
                      onApplyWithTimeRefresh={handleApplyWithTimeRefresh}
                      surveyType={surveyType}
                      surveyTypeKind={surveyTypeKind}
                    />
                    </div>
                  )}

                  {/* Compact metrics share the command-center surface instead
                      of pushing the map down with four separate cards. */}
                  <div className={`${surveyTypeKind === 'spcc_plan' ? 'lg:col-span-7 lg:border-r' : 'lg:col-span-12'} order-3 grid grid-cols-4 divide-x divide-gray-200 border-b border-gray-200 dark:divide-gray-700 dark:border-gray-700 lg:order-4 lg:border-b-0`}>
                    {(() => {
                      const totalTime = filteredOptimizationResult?.totalTime || 0;
                      const driveTime = filteredOptimizationResult?.totalDriveTime || 0;
                      const visitTime = filteredOptimizationResult?.totalVisitTime || 0;
                      const fmtHM = formatHoursAndMinutes;

                      const cards: Array<{
                        key: string;
                        label: string;
                        value: string;
                        sub?: string;
                        iconColor: string;
                        Icon: typeof Calendar;
                      }> = [
                        {
                          key: 'days',
                          label: 'Days',
                          value: `${filteredOptimizationResult?.totalDays || 0}`,
                          sub: `${fmtHM(totalTime)} • ${fmtHM(driveTime)} drive + ${fmtHM(visitTime)} onsite`,
                          iconColor: 'text-blue-600 dark:text-blue-400',
                          Icon: Calendar,
                        },
                        {
                          key: 'facilities',
                          label: 'Stops',
                          value: `${filteredOptimizationResult?.totalFacilities ?? optimizationResult.totalFacilities}`,
                          iconColor: 'text-emerald-600 dark:text-emerald-400',
                          Icon: MapPin,
                        },
                        {
                          key: 'miles',
                          label: 'Miles',
                          value: (filteredOptimizationResult?.totalMiles || 0).toFixed(1),
                          iconColor: 'text-orange-600 dark:text-orange-400',
                          Icon: TrendingUp,
                        },
                        {
                          key: 'drive',
                          label: 'Drive',
                          value: fmtHM(driveTime),
                          iconColor: 'text-purple-600 dark:text-purple-400',
                          Icon: Clock,
                        },
                      ];

                      return cards.map(({ key, label, value, sub, iconColor, Icon }) => (
                        <div
                          key={key}
                          className="min-w-0 px-2 py-2.5 sm:px-3"
                          title={sub || `${label}: ${value}`}
                          aria-label={`${label}: ${value}${sub ? `. ${sub}` : ''}`}
                        >
                          <div className="flex items-center gap-1.5">
                            <Icon className={`w-3.5 h-3.5 shrink-0 ${iconColor}`} />
                            <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                              {label}
                            </span>
                          </div>
                          <p className="mt-1 text-lg font-bold text-gray-900 dark:text-white leading-none">{value}</p>
                        </div>
                      ));
                    })()}
                  </div>

                  {/* Global Survey Mode switcher now lives in the sticky top nav bar
                      (auto-expanded on Facilities, auto-collapsed & expandable on other tabs). */}
                  </section>

                  {!isFullScreenMap && (
                    <div className="relative">
                      <RouteMap
                        onShowOnMap={showFacilityOnMap}
                        key={`route-map-${routeVersion}`}
                        result={filteredOptimizationResult}
                        homeBase={visibleHomeBase}
                        nextRouteDayNumber={nextRouteDayNumber}
                        onReassignFacility={handleReassignFacility}
                        onBulkReassignFacilities={handleBulkReassignFacilities}
                        onRemoveFacilityFromRoute={handleRemoveFacilityFromRoute}
                        isRouteEditing={isRouteEditing}
                        domainRefreshToken={mapDomainRefreshToken}
                        onUpdateRoute={() => setShowRefreshOptions(true)}
                        accountId={currentAccount?.id}
                        settings={lastUsedSettings}
                        inspections={inspections}
                        completedVisibility={completedVisibility}
                        facilities={unsoldFilteredFacilities}
                        userId={user?.authUserId || DEMO_USER_ID}
                        teamNumber={effectiveUserTeam ?? 1}
                        onFacilitiesChange={loadData}
                        onFacilityPatch={handleFacilityPatch}
                        onAddFacilityToRoute={handleAddFacilityToRoute}
                        onAddFacilitiesToRoute={handleAddFacilitiesToCurrentRoute}
                        targetCoords={mapTargetCoords}
                        onClearTargetCoords={() => {
                          viewingFacilityRef.current = false;
                          setMapTargetCoords(null);
                        }}
                        onInspectionFormActiveChange={setIsInspectionFormActive}
                        onInspectionRouteStopCompleted={routeStatusRuns.completeInspectionStop}
                        onLdarRouteStopCompleted={routeStatusRuns.completeLdarStop}
                        onManualInspectionCompletion={routeStatusRuns.recordManualInspectionCompletion}
                        triggerFitBounds={triggerFitBounds}
                        onEditFacility={handleEditFacility}
                        surveyType={surveyType}
                        surveyTypeKind={surveyTypeKind}
                        onToggleHideCompleted={() => setShowVisibilityModal(true)}
                        showOnlyRouteFacilities={showOnlyRouteFacilities}
                        onToggleMarkerScope={() => setShowOnlyRouteFacilities(current => !current)}
                        onEnterFullscreen={() => setIsFullScreenMap(true)}
                        planRouteStopsByFacilityId={planRouteRun.stopsByFacilityId}
                        routeStatusStopsByScope={routeStatusRuns.stopsMapByScope}
                        routeStatusRunInitialized={routeStatusRunInitialized}
                        onPlanRouteStopChange={planRouteRun.setFacilityCompleted}
                        planRouteSavingFacilityId={planRouteRun.savingFacilityId}
                      />
                    </div>
                  )}
                  {!isFullScreenMap && (
                    <RouteResults
                      result={filteredOptimizationResult || optimizationResult}
                      settings={lastUsedSettings}
                      facilities={unsoldFilteredFacilities}
                      userId={user?.authUserId || currentAccount.id}
                      teamNumber={effectiveUserTeam ?? 1}
                      accountId={currentAccount.id}
                      onSaveCurrentRoute={handleSaveCurrentRoute}
                      onLoadRoute={handleLoadRoute}
                      onRouteRenamed={handleRouteRenamed}
                      currentRouteId={currentRouteId || undefined}
                      currentRouteName={currentRouteName || undefined}
                      nextRouteDayNumber={nextRouteDayNumber}
                      planRouteProgress={planRouteProgressProps}
                      onRegenerateAllEligible={async (updatedSettings, facilitiesOverride) => {
                        return handleGenerateRoutes(updatedSettings, 'update-current', facilitiesOverride);
                      }}
                      onConfigureHomeBase={() => setShowHomeBaseModal(true)}
                      homeBase={visibleHomeBase || undefined}
                      onPersistRouteResult={persistRouteListResult}
                      onMoveFacility={handleRouteListMoveFacility}
                      onMoveFacilities={handleBulkReassignFacilities}
                      onAddFacilitiesToRoute={handleAddFacilitiesToCurrentRoute}
                      onUpdateResult={commitRoutePlan}
                      isRouteEditing={isRouteEditing}
                      runRouteEdit={runRouteEdit}
                      visitDurationFor={visitDurationFor}
                      completedVisibility={completedVisibility}
                      onRefresh={async () => {
                        console.log('RouteResults onRefresh called');
                        setTriggerFitBounds(prev => prev + 1);
                        // Reload latest settings from database
                        const { data: latestSettings, error } = await supabase
                          .from('user_settings')
                          .select('*')
                          .eq('account_id', currentAccount.id)
                          .maybeSingle();
                        if (!isRenderScopeCurrent()) return;

                        if (error) {
                          console.error('Error loading settings for refresh:', error);
                          alert(`Failed to load settings: ${error.message}`);
                          return;
                        }

                        if (latestSettings) {
                          console.log('Loaded latest settings, calling route generation');
                          await regenerateCurrentRouteScope(latestSettings);
                        } else {
                          console.warn('No settings found in database, using current settings');
                          if (lastUsedSettings) {
                            await regenerateCurrentRouteScope(lastUsedSettings);
                          } else {
                            alert('Settings not found. Please configure settings first.');
                          }
                        }
                      }}
                      onFacilitiesUpdated={loadData}
                      isRefreshing={isGenerating}
                      showOnlyRouteList={true}
                      onShowOnMap={showFacilityOnMap}
                      onApplyWithTimeRefresh={handleApplyWithTimeRefresh}
                      surveyType={surveyType}
                      surveyTypeKind={surveyTypeKind}
                      onSurveyTypeChange={(newType) => {
                        setSurveyType(newType);
                      }}
                    />
                  )}
                </>
              )}
                  {isFullScreenMap && (
                    <>
                      <div className="fixed inset-0 z-[90] overflow-hidden overscroll-none bg-white dark:bg-gray-900 pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
                        {filteredOptimizationResult && (
                          <div className="absolute bottom-0 left-0 right-0 z-[60] pb-[env(safe-area-inset-bottom)]">
                            <div className="bg-white/95 dark:bg-gray-800/95 backdrop-blur-sm border-t border-gray-200 dark:border-gray-700 shadow-lg transition-colors duration-200">
                              <div className="px-3 py-3 sm:px-4 sm:py-3">
                                <div className="flex items-center justify-around gap-2 sm:gap-4 text-xs sm:text-sm overflow-x-auto">
                                  <div className="flex items-center gap-1.5 flex-shrink-0">
                                    <Calendar className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                                    <div className="flex flex-col">
                                      <span className="font-semibold text-gray-900 dark:text-white">{filteredOptimizationResult.totalDays} days</span>
                                      <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                                        {formatHoursAndMinutes(filteredOptimizationResult.totalTime)} total
                                      </span>
                                    </div>
                                  </div>
                                  <div className="w-px h-6 bg-gray-300 dark:bg-gray-600 hidden sm:block"></div>
                                  <div className="flex items-center gap-1.5 flex-shrink-0">
                                    <MapPin className="w-4 h-4 text-green-600 dark:text-green-400" />
                                    <span className="font-semibold text-gray-900 dark:text-white">{filteredOptimizationResult.totalFacilities}</span>
                                    <span className="text-gray-600 dark:text-gray-300 hidden sm:inline">stops</span>
                                  </div>
                                  <div className="w-px h-6 bg-gray-300 dark:bg-gray-600 hidden sm:block"></div>
                                  <div className="flex items-center gap-1.5 flex-shrink-0">
                                    <TrendingUp className="w-4 h-4 text-orange-600 dark:text-orange-400" />
                                    <span className="font-semibold text-gray-900 dark:text-white">{filteredOptimizationResult.totalMiles.toFixed(1)}</span>
                                    <span className="text-gray-600 dark:text-gray-300 hidden sm:inline">mi</span>
                                  </div>
                                  <div className="w-px h-6 bg-gray-300 dark:bg-gray-600 hidden sm:block"></div>
                                  <div className="flex items-center gap-1.5 flex-shrink-0">
                                    <Clock className="w-4 h-4 text-purple-600 dark:text-purple-400" />
                                    <div className="flex flex-col">
                                      <span className="font-semibold text-gray-900 dark:text-white whitespace-nowrap">{formatHoursAndMinutes(filteredOptimizationResult.totalDriveTime)}</span>
                                      <span className="text-xs text-gray-500 dark:text-gray-400">drive time</span>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}

                        <div className="h-full w-full">
                          <RouteMap
                            onShowOnMap={showFacilityOnMap}
                            key={`route-map-fullscreen-${routeVersion}`}
                            result={filteredOptimizationResult}
                            homeBase={visibleHomeBase}
                            nextRouteDayNumber={nextRouteDayNumber}
                            isFullScreen={true}
                            onReassignFacility={handleReassignFacility}
                            onBulkReassignFacilities={handleBulkReassignFacilities}
                            onRemoveFacilityFromRoute={handleRemoveFacilityFromRoute}
                            isRouteEditing={isRouteEditing}
                            domainRefreshToken={mapDomainRefreshToken}
                            onUpdateRoute={() => {
                              exitFullScreenMap();
                              setShowRefreshOptions(true);
                              setTriggerFitBounds(prev => prev + 1);
                            }}
                            accountId={currentAccount?.id}
                            settings={lastUsedSettings}
                            inspections={inspections}
                            completedVisibility={completedVisibility}
                            facilities={unsoldFilteredFacilities}
                            userId={user?.authUserId || DEMO_USER_ID}
                            teamNumber={effectiveUserTeam ?? 1}
                            onFacilitiesChange={loadData}
                            onFacilityPatch={handleFacilityPatch}
                            onAddFacilityToRoute={handleAddFacilityToRoute}
                            onAddFacilitiesToRoute={handleAddFacilitiesToCurrentRoute}
                            targetCoords={mapTargetCoords}
                            onNavigateToView={(view) => {
                              setCurrentView(view);
                              exitFullScreenMap();
                            }}
                            onExitFullscreen={exitFullScreenMap}
                            onClearTargetCoords={() => {
                              viewingFacilityRef.current = false;
                              setMapTargetCoords(null);
                            }}
                            onInspectionFormActiveChange={setIsInspectionFormActive}
                            onInspectionRouteStopCompleted={routeStatusRuns.completeInspectionStop}
                            onLdarRouteStopCompleted={routeStatusRuns.completeLdarStop}
                            onManualInspectionCompletion={routeStatusRuns.recordManualInspectionCompletion}
                            onToggleHideCompleted={() => setShowVisibilityModal(true)}
                            navigationMode={navigationMode}
                            onNavigationModeChange={setNavigationMode}
                            locationTracking={locationTracking}
                            onLocationTrackingChange={setLocationTracking}
                            triggerFitBounds={triggerFitBounds}
                            onEditFacility={handleEditFacility}
                            surveyType={surveyType}
                            surveyTypeKind={surveyTypeKind}
                            showOnlyRouteFacilities={showOnlyRouteFacilities}
                            onToggleMarkerScope={() => setShowOnlyRouteFacilities(current => !current)}
                            planRouteStopsByFacilityId={planRouteRun.stopsByFacilityId}
                            routeStatusStopsByScope={routeStatusRuns.stopsMapByScope}
                            routeStatusRunInitialized={routeStatusRunInitialized}
                            onPlanRouteStopChange={planRouteRun.setFacilityCompleted}
                            planRouteSavingFacilityId={planRouteRun.savingFacilityId}
                          />
                        </div>
                      </div>
                    </>
                  )}
            </div>
          </div>
        )}

        {currentView === 'survey' && canAccessTab('survey') && filteredOptimizationResult && (
          <div className="min-h-screen w-full">
            <SurveyMode
              key={`survey-${currentAccount.id}`}
              result={filteredOptimizationResult}
              /* We pass the FULL eligible facility list (account-wide, minus
                 sold) so SurveyMode can render off-route facilities when the
                 user toggles "Show off-route". The component itself decides
                 whether to filter to routeFacilityIds based on its toggle. */
              facilities={unsoldFilteredFacilities}
              routeFacilityIds={
                routeFacilityIds !== null
                  ? routeFacilityIds
                  : currentRouteFacilityIds.size > 0
                  ? Array.from(currentRouteFacilityIds)
                  : null
              }
              userId={user?.authUserId || currentAccount.id}
              teamNumber={effectiveUserTeam ?? 1}
              accountId={currentAccount.id}
              userRole={accountRole === 'account_admin' ? 'admin' : 'user'}
              surveyType={surveyType}
              onSurveyTypeChange={setSurveyType}
              dbSurveyTypes={dbSurveyTypes}
              getFieldsForType={getFieldsForType}
              getSurveyData={getSurveyData}
              getCompletionStatus={getCompletionStatus}
              onSurveyDataSaved={refreshSurveyData}
              planRouteStopsByFacilityId={planRouteRun.stopsByFacilityId}
              onPlanRouteStopChange={planRouteRun.setFacilityCompleted}
              planRouteSavingFacilityId={planRouteRun.savingFacilityId}
              onInspectionRouteStopCompleted={routeStatusRuns.completeInspectionStop}
              onLdarRouteStopCompleted={routeStatusRuns.completeLdarStop}
              routeStatusStopsByScope={routeStatusRuns.stopsMapByScope}
              routeStatusRunInitialized={routeStatusRunInitialized}
              onFacilitiesChange={async () => {
                if (!isRenderScopeCurrent()) return;
                const { data: rawFacilities } = await supabase
                  .from('facilities')
                  .select('*')
                  .eq('account_id', currentAccount.id)
                  .order('created_at', { ascending: true });
                if (!isRenderScopeCurrent()) return;

                if (rawFacilities) {
                  const updatedFacilities = await mergeFacilitiesWithOfflineQueue(currentAccount.id, rawFacilities);
                  if (!isRenderScopeCurrent()) return;
                  setFacilities(updatedFacilities);
                  cacheOfflineFacilitiesForAccount(currentAccount.id, updatedFacilities).catch(() => {});
                }
              }}
              onShowOnMap={showFacilityOnMap}
            />
          </div>
        )}

        {currentView === 'survey' && canAccessTab('survey') && !filteredOptimizationResult && !isGenerating && (
          <div className="flex min-h-[60vh] w-full items-center justify-center px-6 py-12">
            <div className="max-w-sm text-center">
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">No route loaded</h2>
              <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                Survey Mode follows a route. Generate one or load a saved route in Route Planning.
              </p>
              <button
                type="button"
                onClick={() => {
                  localStorage.setItem('currentView', 'route-planning');
                  setCurrentView('route-planning');
                }}
                className="mt-5 inline-flex items-center justify-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
              >
                Go to Route Planning
              </button>
            </div>
          </div>
        )}

        {currentView === 'settings' && canAccessTab('settings') && (
          <div className="mx-auto max-w-7xl px-0 py-0 sm:px-6 sm:py-8 lg:px-8">
            <div className="max-w-5xl mx-auto">
              <div className="mb-2 px-4 py-4 sm:mb-6 sm:px-0 sm:py-0">
                <div className="flex items-center justify-between mb-2">
                  <h2 className="text-2xl font-bold text-gray-900 dark:text-white sm:text-3xl">Settings</h2>
                  {optimizationResult && (
                    <button
                      onClick={() => setCurrentView('route-planning')}
                      className="px-4 py-2 text-sm bg-gray-600 dark:bg-gray-700 text-white rounded-lg hover:bg-gray-700 dark:hover:bg-gray-600 transition-colors"
                    >
                      Close Settings
                    </button>
                  )}
                </div>
                <p className="text-gray-600 dark:text-gray-300">Configure your account settings, route planning, and team management</p>
              </div>

              <div className="bg-white p-0 transition-colors duration-200 dark:bg-gray-800 sm:rounded-lg sm:p-6 sm:shadow-md">
                <SettingsTabs
                  tabs={[
                    // — Operations —
                    {
                      id: 'route-planning',
                      label: 'Route Planning',
                      section: 'operations',
                      icon: getSettingsIcon('route-planning'),
                      content: (
                        <RoutePlanningSettings
                          key={currentAccount.id}
                          accountId={currentAccount.id}
                          authUserId={user?.authUserId || user?.id || ''}
                          onVisitDurationChange={handleUpdateVisitDuration}
                          onApplyWithTimeRefresh={handleApplyWithTimeRefresh}
                          onApplyWithFullOptimization={handleApplyWithFullOptimization}
                        />
                      ),
                    },
                    {
                      id: 'navigation',
                      label: 'Navigation & Maps',
                      section: 'operations',
                      icon: getSettingsIcon('navigation'),
                      content: (
                        <NavigationSettings
                          accountId={currentAccount.id}
                          authUserId={user?.authUserId || user?.id || ''}
                        />
                      ),
                    },
                    // — Compliance —
                    ...(accountRole === 'account_admin' ? [{
                      id: 'survey-types',
                      label: 'Survey Types',
                      section: 'compliance',
                      icon: <ClipboardList className="w-5 h-5" />,
                      content: (
                        <SurveyTypesSettings accountId={currentAccount.id} />
                      ),
                    }] : []),
                    ...(accountRole === 'account_admin' ? [{
                      id: 'spcc-extraction',
                      label: 'SPCC Extraction',
                      section: 'compliance',
                      icon: getSettingsIcon('spcc-extraction'),
                      content: (
                        <SPCCExtractionSettings
                          accountId={currentAccount.id}
                          authUserId={user?.authUserId || user?.id || ''}
                        />
                      ),
                    }] : []),
                    ...(accountRole === 'account_admin' ? [{
                      id: 'report-display',
                      label: 'Report Display',
                      section: 'compliance',
                      icon: getSettingsIcon('report-display'),
                      content: (
                        <ReportDisplaySettings
                          userId={user?.authUserId || user?.id || ''}
                          accountId={currentAccount.id}
                        />
                      ),
                    }] : []),
                    // The site-visit checklist drives what techs confirm in the
                    // field, so it sits with the other compliance settings.
                    // Admin-only: it is an account-wide default.
                    ...(accountRole === 'account_admin' ? [{
                      id: 'site-visit-checklist',
                      label: 'Site Visit Checklist',
                      section: 'compliance' as const,
                      icon: getSettingsIcon('site-visit-checklist'),
                      content: <SiteVisitChecklistSettings accountId={currentAccount.id} />,
                    }] : []),
                    // Management signature is visible to everyone (so non-admins know what's set)
                    // but the upload/remove buttons inside are gated to admins.
                    {
                      id: 'management-signature',
                      label: 'Management Signature',
                      section: 'compliance' as const,
                      icon: getSettingsIcon('management-signature'),
                      content: <ManagementSignatureSettings />,
                    },
                    {
                      id: 'notifications',
                      label: 'Notifications',
                      section: 'compliance' as const,
                      icon: getSettingsIcon('notifications'),
                      content: (
                        <NotificationSettings
                          userId={user?.authUserId || user?.id || ''}
                          accountId={currentAccount.id}
                          facilities={facilities}
                          onOpenLdarFacility={(fac, tab) => setAiOpenedLdarFacility({ facility: fac, tab })}
                          onOpenLdarHub={(hub, tab) => setAiOpenedHub({ hub, tab })}
                        />
                      ),
                    },
                    // — Administration —
                    ...(accountRole === 'account_admin' ? [{
                      id: 'account',
                      label: 'Account & Branding',
                      section: 'admin',
                      icon: getSettingsIcon('account'),
                      content: (
                        <div className="space-y-8">
                          <AccountBrandingSettings accountId={currentAccount.id} />
                          <div className="border-t pt-8">
                            <DataBackup
                              accountId={currentAccount.id}
                              facilities={facilities}
                              onFacilitiesChange={loadData}
                            />
                          </div>
                        </div>
                      ),
                    }] : []),
                    {
                      id: 'team',
                      label: 'Team Management',
                      section: 'admin',
                      icon: getSettingsIcon('team'),
                      content: accountRole === 'account_admin' ? (
                        <div className="space-y-8">
                          <InspectionIdentitySettings />
                          <div>
                            <UserSignatureManagement />
                          </div>
                          <div className="border-t pt-8">
                            <TeamManagement />
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-8">
                          <InspectionIdentitySettings />
                          <div>
                            <UserSignatureManagement />
                          </div>
                          <div className="border-t pt-8">
                            <h3 className="text-xl font-semibold text-gray-800 dark:text-white mb-4">Team Assignment</h3>
                            <p className="text-gray-600 dark:text-gray-300 mb-4">
                              Select which team you belong to. You will only see facilities and routes assigned to your team in Route Planning and Survey Mode.
                            </p>
                            <div className="space-y-4">
                              <div>
                                <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
                                  My Team
                                </label>
                                <select
                                  value={userTeamAssignment || ''}
                                  onChange={async (e) => {
                                    const newTeam = e.target.value ? parseInt(e.target.value) : null;
                                    try {
                                      const { data, error: assignmentError } = await supabase.rpc(
                                        'update_my_team_assignment',
                                        {
                                          target_account_id: currentAccount.id,
                                          target_team_assignment: newTeam,
                                        },
                                      );

                                      if (assignmentError) throw assignmentError;
                                      if (!data?.success) throw new Error('Failed to update team assignment');

                                      setUserTeamAssignment(newTeam);
                                      alert('Team assignment updated successfully!');
                                    } catch (err) {
                                      console.error('Error updating team assignment:', err);
                                      alert('Failed to update team assignment');
                                    }
                                  }}
                                  className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-white transition-colors duration-200"
                                >
                                  <option value="">Default (Team 1)</option>
                                  {Array.from({ length: teamCount }, (_, i) => i + 1).map(num => (
                                    <option key={num} value={num}>Team {num}</option>
                                  ))}
                                </select>
                                <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                                  {userTeamAssignment
                                    ? `Currently assigned to Team ${userTeamAssignment}`
                                    : 'Currently viewing Team 1 (default)'}
                                </p>
                              </div>
                            </div>
                          </div>
                        </div>
                      ),
                    },
                    {
                      id: 'security',
                      label: 'Security',
                      section: 'admin',
                      icon: getSettingsIcon('security'),
                      content: (
                        <SecuritySettings userId={user?.id || ''} />
                      ),
                    },
                  ]}
                  activeTab={activeSettingsTab}
                  onTabChange={setActiveSettingsTab}
                />
              </div>
            </div>
          </div>
        )}
      </main>

      <footer className={`${currentView === 'facilities' ? 'hidden sm:block ' : ''}bg-white dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 mt-auto pb-[env(safe-area-inset-bottom)] transition-colors duration-200`}>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <p className="text-sm text-gray-600 dark:text-gray-300 text-center">
            Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">OpenStreetMap</a> contributors | Routing by <a href="http://project-osrm.org/" target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">OSRM</a>
          </p>
        </div>
      </footer>

      {showDeletedAlert && deletedFacilities.length > 0 && (
        <DeletedFacilitiesAlert
          deletedFacilities={deletedFacilities}
          onRemoveDeleted={handleRemoveDeletedFacilities}
          onKeepAll={() => {
            setShowDeletedAlert(false);
            setDeletedFacilities([]);
          }}
          onClose={() => {
            setShowDeletedAlert(false);
            setDeletedFacilities([]);
          }}
        />
      )}

      {showVisibilityModal && (
        <CompletedFacilitiesVisibilityModal
          visibility={completedVisibility}
          surveyType={surveyType}
          surveyTypeKind={surveyTypeKind}
          onClose={() => setShowVisibilityModal(false)}
          onApply={(newVisibility) => {
            setCompletedVisibility(newVisibility);
            localStorage.setItem(`facilityVisibility_${surveyType}`, JSON.stringify(newVisibility));
          }}
        />
      )}

      {showHomeBaseModal && currentAccount && (
        <HomeBaseModal
          userId={user?.authUserId || ''}
          accountId={currentAccount.id}
          teamCount={teamCount}
          onTeamCountChange={(nextCount) => {
            setTeamCount(nextCount);
            void supabase
              .from('user_settings')
              .update({ team_count: nextCount })
              .eq('account_id', currentAccount.id);
          }}
          onSaved={() => {
            homeBaseJustSavedRef.current = true;
            loadData({ mode: 'background-revalidate' });
          }}
          contextMessage={homeBaseModalContext || undefined}
          onClose={() => {
            setShowHomeBaseModal(false);
            // Dismissed without saving — drop the queued action rather than
            // firing it later out of nowhere.
            if (!homeBaseJustSavedRef.current) {
              setPendingRouteAction(null);
              setHomeBaseModalContext(null);
            }
            homeBaseJustSavedRef.current = false;
          }}
        />
      )}

      <ProfileModal
        isOpen={showProfileModal}
        onClose={() => setShowProfileModal(false)}
        userEmail={user?.email || ''}
        userFullName={user?.fullName || null}
      />

      <OfflineIndicator accountId={currentAccount?.id} />

      {/* Floating AI Account Manager bubble, bottom-right corner.
          Gated per account (agency owners always on; account admins on by default;
          regular users off by default unless enabled in Settings -> Account).
          The `ai-assistant` Edge Function enforces the exact same gate + Postgres RLS
          server-side via the caller's JWT. */}
      {canUseAIAssistant && (
        <AIAssistantBubble
          hidden={isFullScreenMap || (currentView === 'route-planning' && isMobileViewport)}
          facilities={facilities}
          currentView={currentView}
          currentMode={surveyTypeKind}
          onOpenFacility={setAiOpenedFacility}
          onExecuteUIAction={(action: AIUIAction) => {
            if (action.kind === 'refresh_data') {
              void loadData();
              return;
            }
            if (action.kind === 'navigate_view') {
              if (action.mode) {
                if (action.mode === 'all') {
                  setSurveyType('all');
                } else {
                  const row = dbSurveyTypes.find(t => t.system_kind === action.mode);
                  setSurveyType(row?.id ?? action.mode);
                }
              }
              if (action.settingsTab) {
                setActiveSettingsTab(action.settingsTab);
              }
              localStorage.setItem('currentView', action.view);
              setCurrentView(action.view);
              return;
            }
            if (action.kind === 'filter_facilities_table') {
              if (action.mode) {
                if (action.mode === 'all') {
                  setSurveyType('all');
                } else {
                  const row = dbSurveyTypes.find(t => t.system_kind === action.mode);
                  setSurveyType(row?.id ?? action.mode);
                }
              }
              localStorage.setItem('currentView', 'facilities');
              setCurrentView('facilities');
              setTimeout(() => {
                window.dispatchEvent(
                  new CustomEvent('sr:ai-facilities-command', { detail: action }),
                );
              }, 60);
              return;
            }
            if (action.kind === 'load_saved_route') {
              void (async () => {
                const { data: routeRow } = await supabase
                  .from('route_plans')
                  .select('*')
                  .eq('id', action.routeId)
                  .maybeSingle();
                if (routeRow) {
                  await handleLoadRoute(routeRow as RoutePlan);
                }
              })();
              return;
            }
            if (action.kind === 'modify_current_route') {
              localStorage.setItem('currentView', 'route-planning');
              setCurrentView('route-planning');
              if (action.operation === 'add_stops') {
                void handleAddFacilitiesToCurrentRoute(action.facilityIds);
              } else if (action.operation === 'move_stops_to_day') {
                void handleBulkReassignFacilities(
                  action.facilityIds.map(id => `id:${id}`),
                  action.toDay ?? 1,
                );
              }
              return;
            }
            if (action.kind === 'reset_route_status') {
              void routeStatusRuns.resetRouteStatus(action.scope, crypto.randomUUID());
              return;
            }
            if (action.kind === 'switch_account') {
              selectAccount(action.accountId);
              return;
            }
            if (action.kind === 'open_hub') {
              if ((action.hub === 'ldar_overview' || action.hub === 'ldar_reports') && !canAccessLdarMode) {
                return;
              }
              setAiOpenedHub({ hub: action.hub, tab: action.tab });
              return;
            }
            if (action.kind === 'open_facility') {
              const fac =
                facilities.find(f => f.id === action.facilityId) ||
                facilities.find(f => f.name.toLowerCase() === action.facilityName.toLowerCase());
              if (!fac) return;
              if (action.modal === 'ldar' && canAccessLdarMode) {
                setAiOpenedLdarFacility({
                  facility: fac,
                  tab: (action.tab as any) || 'schedule',
                });
              } else if (action.modal === 'spcc_plan') {
                setAiOpenedSpccPlanFacility(fac);
              } else if (action.modal === 'inspection_findings') {
                void (async () => {
                  const latest = inspections
                    .filter(ins => ins.facility_id === fac.id && ins.status === 'completed')
                    .sort((a, b) => (b.conducted_at || '').localeCompare(a.conducted_at || ''))[0];
                  if (!latest) {
                    setAiOpenedFacility(fac);
                    return;
                  }
                  const { data: rows } = await supabase
                    .from('inspection_item_followups')
                    .select('question_id')
                    .eq('inspection_id', latest.id);
                  setAiOpenedFindings({
                    inspection: latest,
                    facility: fac,
                    doneIds: new Set((rows ?? []).map((r: any) => String(r.question_id))),
                  });
                })();
              } else {
                setAiOpenedFacility(fac);
              }
              return;
            }
            if (action.kind === 'build_route') {
              let targetType = 'all';
              if (action.mode !== 'all') {
                const row = dbSurveyTypes.find(t => t.system_kind === action.mode);
                targetType = row?.id ?? action.mode;
              }
              void handleCreateRouteFromSelection(action.facilityIds, targetType);
              return;
            }
            if (action.kind === 'show_on_map') {
              localStorage.setItem('currentView', 'route-planning');
              setCurrentView('route-planning');
              setMapTargetCoords({ latitude: action.latitude, longitude: action.longitude });
            }
          }}
          // When any AI-opened modal is in front, Esc should close
          // the modal (which has its own handler), not the bubble behind it.
          escapeDisabled={
            !!aiOpenedFacility ||
            !!aiOpenedSpccPlanFacility ||
            !!aiOpenedLdarFacility ||
            !!aiOpenedFindings ||
            !!aiOpenedHub
          }
        />
      )}

      {aiOpenedFindings && (
        <InspectionFindingsModal
          inspection={aiOpenedFindings.inspection}
          facilityName={aiOpenedFindings.facility.name}
          doneQuestionIds={aiOpenedFindings.doneIds}
          onDoneChange={(_inspectionId, next) => {
            setAiOpenedFindings(prev => (prev ? { ...prev, doneIds: next } : null));
            void loadData();
          }}
          onViewFullReport={() => {
            const fac = aiOpenedFindings.facility;
            setAiOpenedFindings(null);
            setAiOpenedFacility(fac);
          }}
          onClose={() => setAiOpenedFindings(null)}
        />
      )}

      {/* Top-level FacilityDetailModal triggered by the AI bubble's linkified
          facility mentions or open_facility command. */}
      {aiOpenedFacility && currentAccount && user && (
        <FacilityDetailModal
          facility={facilities.find(f => f.id === aiOpenedFacility.id) || aiOpenedFacility}
          userId={user.authUserId || user.id}
          teamNumber={effectiveUserTeam ?? 1}
          accountId={currentAccount.id}
          facilities={facilities}
          allInspections={inspections}
          onInspectionCompleted={() => void loadData()}
          onLdarRouteStopCompleted={routeStatusRuns.completeLdarStop}
          onManualInspectionCompletion={routeStatusRuns.recordManualInspectionCompletion}
          onClose={() => setAiOpenedFacility(null)}
        />
      )}

      {aiOpenedSpccPlanFacility && (
        <SPCCPlanDetailModal
          facility={facilities.find(f => f.id === aiOpenedSpccPlanFacility.id) || aiOpenedSpccPlanFacility}
          onClose={() => setAiOpenedSpccPlanFacility(null)}
          onFacilitiesChange={() => void loadData()}
        />
      )}

      {canAccessLdarMode && aiOpenedLdarFacility && currentAccount && user && (
        <LDARFacilityDetailModal
          facility={facilities.find(f => f.id === aiOpenedLdarFacility.facility.id) || aiOpenedLdarFacility.facility}
          accountId={currentAccount.id}
          userId={user.authUserId || user.id}
          defaultInspectorName={user.fullName || user.email}
          initialTab={aiOpenedLdarFacility.tab || 'schedule'}
          onClose={() => setAiOpenedLdarFacility(null)}
          onFacilityUpdated={() => void loadData()}
          onLdarSurveyCompleted={(facId, survId) => {
            void routeStatusRuns.completeLdarStop(facId, survId);
          }}
        />
      )}

      {canAccessLdarMode && aiOpenedHub?.hub === 'ldar_overview' && currentAccount && user && (
        <LDAROverviewModal
          isOpen={true}
          onClose={() => setAiOpenedHub(null)}
          facilities={facilities}
          accountId={currentAccount.id}
          userId={user.authUserId || user.id}
          defaultInspectorName={user.fullName || user.email}
          initialTab={aiOpenedHub.tab || 'insights'}
          onOpenFacilityLdar={(fac) => {
            setAiOpenedHub(null);
            setAiOpenedLdarFacility({ facility: fac, tab: 'schedule' });
          }}
          onCreateLdarRoute={(ids) => {
            setAiOpenedHub(null);
            const row = dbSurveyTypes.find(t => t.system_kind === 'ldar');
            void handleCreateRouteFromSelection(ids, row?.id ?? 'ldar');
          }}
          onFacilitiesChanged={() => void loadData()}
        />
      )}

      {canAccessLdarMode && aiOpenedHub?.hub === 'ldar_reports' && currentAccount && (
        <LDARReportsModal
          isOpen={true}
          onClose={() => setAiOpenedHub(null)}
          scopedFacilities={facilities.filter(f => f.status !== 'sold')}
          allFacilities={facilities}
          usingSelection={false}
          accountId={currentAccount.id}
        />
      )}

      {aiOpenedHub?.hub === 'spcc_overview' && currentAccount && (
        <SPCCPlansOverviewModal
          isOpen={true}
          onClose={() => setAiOpenedHub(null)}
          facilities={facilities}
          accountId={currentAccount.id}
        />
      )}

      {aiOpenedHub?.hub === 'inspections_overview' && currentAccount && (
        <InspectionsOverviewModal
          isOpen={true}
          onClose={() => setAiOpenedHub(null)}
          facilities={facilities}
          accountId={currentAccount.id}
        />
      )}

      {ldarWalkthroughRunning && currentAccount && user && (
        <LdarWalkthrough
          accountId={currentAccount.id}
          userId={user.authUserId || user.id}
          inspectorName={user.fullName || user.email}
          facilities={facilities}
          onSceneChange={handleLdarWalkthroughScene}
          onExit={handleLdarWalkthroughExit}
        />
      )}
    </div>
  );
}

export default App;
