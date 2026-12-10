import { useState, useEffect, useRef, useReducer, useCallback } from 'react';
import ScrollableTabStrip from './ScrollableTabStrip';
import LDARFacilityDetailModal from './LDARFacilityDetailModal';
import { GateCodeField, type GateCodeValue } from './GateCodeField';
import { useFacilityIdLabel } from '../hooks/useFacilityIdLabel';
import { createPortal } from 'react-dom';
import {
  cacheFacilitySpccPlans,
  enqueueFacilityPatch,
  enqueueInspectionDelete,
  enqueueSpccPlanPatch,
  getCachedAccountInspections,
  getCachedFacilitySpccPlans,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeInspectionsWithOfflineQueue,
  mergeSpccPlansWithOfflineQueue,
} from '../lib/offlineSyncEngine';
import {
  X,
  FileText,
  Plus,
  Check,
  CheckCircle,
  AlertTriangle,
  Clock,
  Navigation,
  Trash2,
  ChevronDown,
  ChevronUp,
  MapPin,
  Edit2,
  DollarSign,
  Building2,
  Shield,
  Files,
  CalendarDays,
  Link as LinkIcon,
  LocateFixed,
  ShieldCheck,
  ExternalLink,
  Calendar,
  Droplets,
  Gauge,
  Camera,
  RotateCw,
  MessageSquare,
  GripVertical,
  Copy,
} from 'lucide-react';
import { supabase, Facility, FacilityComment, FacilityStatus, Inspection, UserSettings, SPCCPlan } from '../lib/supabase';
import {
  FACILITY_STATUS_OPTIONS,
  normalizeFacilityStatus,
  buildFacilityStatusPatch,
} from '../utils/facilityStatus';
import BermPlanCard from './BermPlanCard';
import { useDarkMode } from '../contexts/DarkModeContext';
import InspectionForm from './InspectionForm';
import InspectionViewer from './InspectionViewer';
import NavigationPopup from './NavigationPopup';
import SPCCStatusBadge from './SPCCStatusBadge';
import LDARSitePlanSection from './LDARSitePlanSection';
import LDARObservationPathSection from './LDARObservationPathSection';
import PhotosTakenStatusBadge from './PhotosTakenStatusBadge';
import { formatTimeTo12Hour } from '../utils/timeFormat';
import { parseVisitTimeInput, formatVisitTimeDisplay, saveFieldVisitTime } from '../utils/spccPlans';
import { nowInAccountTimeZone, zonedPartsToInstant } from '../utils/dateUtils';
import { formatDate, parseLocalDate } from '../utils/dateUtils';
import NearbyFacilityAlert from './NearbyFacilityAlert';
import { findNearbyFacilities, NearbyFacilityWithDistance } from '../utils/distanceCalculator';
import { getCurrentCompletionSource, getFacilityInspectionExpiry, getNewestCompletedInspection, isExternalCompletionCurrent } from '../utils/inspectionUtils';
import { formatDayCount, getAutoWorkflowStatus, getSPCCPlanStatus, getSPCCWorkflowBadgeConfig, isRecertificationActive, type SPCCWorkflowStatus } from '../utils/spccStatus';
import RecertificationStatusField from './RecertificationStatusField';
import { US_STATES } from '../utils/usStates';
import { getCoords } from '../utils/coordinates';
import SPCCInspectionBadge from './SPCCInspectionBadge';
import SPCCExternalCompletionBadge from './SPCCExternalCompletionBadge';
import InlineEditField from './InlineEditField';
import { useAuth } from '../contexts/AuthContext';
import SiteVisitChecklist from './SiteVisitChecklist';
import { useAccount } from '../contexts/AccountContext';
import { prefetchInspectionTemplate } from '../utils/inspectionTemplateCache';
import { draftStarterName, formatDraftTimestamp } from '../utils/inspectionDraft';

interface FacilityDetailModalProps {
  facility: Facility;
  userId: string;
  teamNumber: number;
  onClose: () => void;
  accountId?: string;
  onShowOnMap?: (latitude: number, longitude: number) => void;
  onInspectionCompleted?: () => void;
  onInspectionRouteStopCompleted?: (
    facilityId: string,
    source: 'inspection' | 'manual_internal' | 'manual_external',
    sourceRecordId: string,
  ) => Promise<boolean>;
  onLdarRouteStopCompleted?: (facilityId: string, surveyId: string) => Promise<boolean>;
  onManualInspectionCompletion?: (
    facilityId: string,
    completionType: 'internal' | 'external',
  ) => Promise<boolean>;
  onInspectionFormActiveChange?: (active: boolean) => void;
  onEdit?: () => void;
  facilities?: Facility[];
  allInspections?: Inspection[];
  onViewNearbyFacility?: (facility: Facility) => void;
  onViewSPCCPlan?: () => void;
  initialTab?: FacilityTab;
  /** When true, after opening on the General tab the modal scrolls the
   *  Comments section into view (used by the row comment popover's
   *  "View comments" action). */
  scrollToComments?: boolean;
}

type FacilityTab = 'general' | 'inspections' | 'documents' | 'spcc' | 'ldar';

type DerivedRegulation = {
  name: string;
  type: 'plan' | 'inspection' | 'monitoring';
  effectiveDate?: string | null;
  status: string;
  notes: string;
};

type DerivedDocument = {
  name: string;
  type: string;
  url: string;
  uploadedAt?: string | null;
};

const WELL_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

function createFallbackSettings(userId: string, accountId?: string): UserSettings {
  return {
    id: '',
    user_id: userId,
    account_id: accountId || userId,
    max_facilities_per_day: 0,
    max_hours_per_day: 0,
    default_visit_duration_minutes: 0,
    use_facilities_constraint: false,
    use_hours_constraint: false,
    map_preference: 'google',
    include_google_earth: false,
    location_permission_granted: false,
    show_road_routes: false,
    start_time: undefined,
    sunset_offset_minutes: 0,
    auto_refresh_route: false,
    exclude_completed_facilities: false,
    navigation_mode_enabled: false,
    updated_at: new Date().toISOString(),
  };
}

export default function FacilityDetailModal({
  facility,
  userId,
  teamNumber,
  onClose,
  accountId,
  onShowOnMap,
  onInspectionCompleted,
  onInspectionRouteStopCompleted,
  onLdarRouteStopCompleted,
  onManualInspectionCompletion,
  onInspectionFormActiveChange,
  onEdit,
  facilities = [],
  allInspections = [],
  onViewNearbyFacility,
  onViewSPCCPlan,
  initialTab = 'general',
  scrollToComments = false,
}: FacilityDetailModalProps) {
  const { user } = useAuth();
  const { isAgencyAdmin, canAccessMode } = useAccount();
  const canAccessLdarMode = canAccessMode('ldar');
  const canAccessSpccPlan = canAccessMode('spcc_plan');
  const canAccessSpccInspection = canAccessMode('spcc_inspection');
  // Brand-aware facility-id label (e.g. "Camino Facility ID" /
  // "Validus Facility ID" / generic "Facility ID"). See hook src.
  const facilityIdLabel = useFacilityIdLabel();
  const [inspections, setInspections] = useState<Inspection[]>([]);
  // Which facility the `inspections` list belongs to. Until it matches the
  // open facility, we don't know whether a newer inspection supersedes an old
  // internal/external mark — so the tab and header badge must not guess.
  // Guessing flashed last year's "External Completion" card and an
  // "Inspection Expiring" badge until the fetch landed (long on cell data).
  const [inspectionsFacilityId, setInspectionsFacilityId] = useState<string | null>(null);
  const currentFacilityIdRef = useRef(facility.id);
  currentFacilityIdRef.current = facility.id;
  const inspectionsLoaded = inspectionsFacilityId === facility.id;
  const [facilityComments, setFacilityComments] = useState<FacilityComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [newComment, setNewComment] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [showFullLdarCommand, setShowFullLdarCommand] = useState(false);
  // When the user clicks "+ Add Well", we reveal the next empty slot. After
  // they fill it (the slot now has data) the value is reset to null so the
  // slot once again has to be explicitly revealed via the button.
  const [revealedExtraWell, setRevealedExtraWell] = useState<number | null>(null);
  // Drag-to-reorder state for the General-tab Well Numbers card. `draggedWellSlot`
  // is the slot the user grabbed; `dragOverWellSlot` is the row currently under
  // the cursor (used for the drop-target ring). `reorderingWells` blocks the UI
  // while we persist the swap to facilities + spcc_plans.
  const [draggedWellSlot, setDraggedWellSlot] = useState<number | null>(null);
  const [dragOverWellSlot, setDragOverWellSlot] = useState<number | null>(null);
  const [reorderingWells, setReorderingWells] = useState(false);
  // Click-to-copy state for the facility name in the modal header. Pulses a
  // brief "Copied" pill so the user gets visible feedback that the click did
  // something (vs. silently writing to the OS clipboard). Mirrors the same
  // pattern in SPCCPlanDetailModal.
  const [nameCopied, setNameCopied] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState('');
  const [togglingCommentId, setTogglingCommentId] = useState<string | null>(null);
  const [showInspectionForm, setShowInspectionForm] = useState(false);
  const [selectedInspection, setSelectedInspection] = useState<Inspection | null>(null);
  const [showNavigationPopup, setShowNavigationPopup] = useState(false);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [showExtendedDetails, setShowExtendedDetails] = useState(false);
  const [showNearbyAlert, setShowNearbyAlert] = useState(false);
  const [nearbyFacilitiesData, setNearbyFacilitiesData] = useState<NearbyFacilityWithDistance[]>([]);
  const [viewingInspection, setViewingInspection] = useState<Inspection | null>(null);
  const [showCompletionMenu, setShowCompletionMenu] = useState(false);
  const resolveAllowedTab = (tab: FacilityTab): FacilityTab => {
    if (tab === 'spcc' && !canAccessSpccPlan) return 'general';
    if (tab === 'ldar' && !canAccessLdarMode) return 'general';
    if (tab === 'inspections' && !canAccessSpccInspection) return 'general';
    return tab;
  };
  const [activeTab, setActiveTab] = useState<FacilityTab>(() => resolveAllowedTab(initialTab));

  const [editingIpDate, setEditingIpDate] = useState(false);
  const [ipDateValue, setIpDateValue] = useState(facility.first_prod_date ? formatDate(facility.first_prod_date) : '');
  const [editingPeDate, setEditingPeDate] = useState(false);
  const [peDateValue, setPeDateValue] = useState(facility.spcc_pe_stamp_date ? formatDate(facility.spcc_pe_stamp_date) : '');
  const [workflowStatus, setWorkflowStatus] = useState<SPCCWorkflowStatus | ''>(facility.spcc_workflow_status || '');
  const [workflowOverridden, setWorkflowOverridden] = useState<boolean>(!!facility.spcc_workflow_status_overridden);
  const [savingWorkflow, setSavingWorkflow] = useState(false);
  const [savingFacilityStatus, setSavingFacilityStatus] = useState(false);
  const [facilityStatusError, setFacilityStatusError] = useState<string | null>(null);
  const [editingOil, setEditingOil] = useState(false);
  const [oilValue, setOilValue] = useState(facility.estimated_oil_per_day?.toString() || '');
  const [editingVisitDate, setEditingVisitDate] = useState(false);
  const [visitDateValue, setVisitDateValue] = useState(facility.field_visit_date ? formatDate(facility.field_visit_date) : '');
  const [editingVisitTime, setEditingVisitTime] = useState(false);
  const [visitTimeValue, setVisitTimeValue] = useState(formatVisitTimeDisplay(facility.field_visit_time));
  const [latestVisitAt, setLatestVisitAt] = useState<string | null>(null);
  const [savingDate, setSavingDate] = useState(false);
  // Coordinates inline editor on the General tab. Kept local because there
  // are two fields (lat, lng) so InlineEditField (single-input) doesn't fit.
  const [editingCoords, setEditingCoords] = useState(false);
  const [coordsLatDraft, setCoordsLatDraft] = useState('');
  const [coordsLngDraft, setCoordsLngDraft] = useState('');
  const [savingCoords, setSavingCoords] = useState(false);
  const [coordsError, setCoordsError] = useState<string | null>(null);
  const facilityCoords = getCoords(facility);
  const hasCoordinates = facilityCoords !== null;
  const coordsLat = facilityCoords?.lat ?? 0;
  const coordsLng = facilityCoords?.lng ?? 0;
  const menuRef = useRef<HTMLDivElement>(null);
  const commentsSectionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setActiveTab(initialTab);
    setFacilityStatusError(null);
  }, [initialTab, facility.id]);

  // When opened via the row "View comments" action, land on the General tab
  // and scroll the Comments section into view once it's rendered + loaded.
  // Guarded so it only fires once per open (not on every comments refetch).
  const didScrollToCommentsRef = useRef(false);
  useEffect(() => {
    didScrollToCommentsRef.current = false;
  }, [facility.id]);

  useEffect(() => {
    setVisitDateValue(facility.field_visit_date ? formatDate(facility.field_visit_date) : '');
    setVisitTimeValue(formatVisitTimeDisplay(facility.field_visit_time));
    setLatestVisitAt(null);
    void supabase
      .from('route_visit_events')
      .select('visited_at')
      .eq('facility_id', facility.id)
      .order('visited_at', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!error && data?.visited_at) {
          setLatestVisitAt(data.visited_at);
          setVisitTimeValue(new Date(data.visited_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }));
        }
      });
  }, [facility.id, facility.field_visit_date, facility.field_visit_time]);
  useEffect(() => {
    if (!scrollToComments || didScrollToCommentsRef.current) return;
    if (activeTab !== 'general' || commentsLoading) return;
    const id = requestAnimationFrame(() => {
      commentsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      didScrollToCommentsRef.current = true;
    });
    return () => cancelAnimationFrame(id);
  }, [scrollToComments, activeTab, commentsLoading, facility.id]);

  // Escape closes the modal — but only when no nested overlay is on top.
  // Sub-flows (inspection form/viewer, nav popup, nearby alert) own Escape
  // while they're showing so a single key press doesn't blow past them.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showInspectionForm || viewingInspection || showNavigationPopup || showNearbyAlert) return;
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, showInspectionForm, viewingInspection, showNavigationPopup, showNearbyAlert]);

  useEffect(() => {
    if (onInspectionFormActiveChange) {
      onInspectionFormActiveChange(showInspectionForm);
    }
  }, [showInspectionForm, onInspectionFormActiveChange]);

  useEffect(() => {
    prefetchInspectionTemplate(accountId || userId);
    loadInspections();
    loadSettings();
    loadComments();
    setNewComment('');
    setEditingCommentId(null);
    setEditingCommentBody('');
  }, [facility.id]);

  // Sync workflow status from facility prop; auto-apply computed status when not overridden
  useEffect(() => {
    const autoStatus = getAutoWorkflowStatus(facility);
    const isOverridden = !!facility.spcc_workflow_status_overridden;
    setWorkflowOverridden(isOverridden);

    if (!isOverridden && autoStatus && autoStatus !== facility.spcc_workflow_status) {
      // Auto-apply: silently persist the computed status
      const next = autoStatus as SPCCWorkflowStatus;
      setWorkflowStatus(next);
      supabase
        .from('facilities')
        .update({ spcc_workflow_status: next, spcc_workflow_status_overridden: false })
        .eq('id', facility.id)
        .then(({ error }) => {
          if (!error) facility.spcc_workflow_status = next;
        });
    } else {
      setWorkflowStatus(facility.spcc_workflow_status || '');
    }
  }, [facility.spcc_workflow_status, facility.spcc_workflow_status_overridden, facility.spcc_plan_url, facility.spcc_pe_stamp_date, facility.field_visit_date, facility.photos_taken]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowCompletionMenu(false);
      }
    }

    if (showCompletionMenu) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showCompletionMenu]);

  const loadSettings = async () => {
    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('*')
        .eq('account_id', accountId || userId)
        .maybeSingle();

      if (error) throw error;
      if (data) {
        setSettings(data);
      } else {
        setSettings(createFallbackSettings(userId, accountId));
      }
    } catch (err) {
      console.error('Error loading settings:', err);
      setSettings(createFallbackSettings(userId, accountId));
    }
  };

  const loadInspections = async () => {
    const facilityId = facility.id;
    const effectiveAccountId = facility.account_id || accountId;
    try {
      if (effectiveAccountId) {
        const cached = await getCachedAccountInspections(effectiveAccountId);
        const mergedLocal = await mergeInspectionsWithOfflineQueue(effectiveAccountId, cached);
        const forFac = mergedLocal.filter(i => i.facility_id === facilityId);
        if (currentFacilityIdRef.current !== facilityId) return;
        if (forFac.length > 0 || isOfflineNow()) {
          setInspections(forFac);
          setInspectionsFacilityId(facilityId);
        }
      }
      if (isOfflineNow()) return;

      const { data, error } = await supabase
        .from('inspections')
        .select('*')
        .eq('facility_id', facilityId)
        .order('conducted_at', { ascending: false });

      if (error) throw error;
      // Ignore a slow response for a facility the user already moved off of.
      if (currentFacilityIdRef.current !== facilityId) return;
      const serverRows = (data || []) as Inspection[];
      if (effectiveAccountId) {
        const merged = await mergeInspectionsWithOfflineQueue(effectiveAccountId, serverRows);
        if (currentFacilityIdRef.current !== facilityId) return;
        setInspections(merged.filter(i => i.facility_id === facilityId));
      } else {
        setInspections(serverRows);
      }
    } catch (err) {
      console.error('Error loading inspections:', err);
      if (currentFacilityIdRef.current !== facilityId) return;
      if (effectiveAccountId) {
        const cached = await getCachedAccountInspections(effectiveAccountId);
        const merged = await mergeInspectionsWithOfflineQueue(effectiveAccountId, cached);
        if (currentFacilityIdRef.current !== facilityId) return;
        setInspections(merged.filter(i => i.facility_id === facilityId));
      } else {
        setInspections([]);
      }
    }
    setInspectionsFacilityId(facilityId);
  };

  const loadComments = async () => {
    try {
      setCommentsLoading(true);
      const { data, error } = await supabase
        .from('facility_comments')
        .select('*')
        .eq('facility_id', facility.id)
        .order('created_at', { ascending: false });

      if (error) throw error;
      setFacilityComments(data || []);
    } catch (err) {
      console.error('Error loading facility comments:', err);
      setFacilityComments([]);
    } finally {
      setCommentsLoading(false);
    }
  };

  const currentAuthorName = user?.fullName || user?.email || 'User';
  // Comments are stored with the public.users.id (user?.id), but the `userId`
  // prop is auth.uid() — so "am I the author?" and the edit/delete row filters
  // must key off user?.id, falling back to the prop only if the context user
  // is somehow absent. Without this, isOwner was always false (no edit button)
  // and edit/delete matched zero rows.
  const myUserId = user?.id ?? userId;
  const commentCount = facilityComments.length;

  const formatCommentTimestamp = (value: string) => {
    const date = new Date(value);
    return date.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  };

  const handleAddComment = async () => {
    const body = newComment.trim();
    if (!body || submittingComment) return;

    try {
      setSubmittingComment(true);
      setCommentError(null);
      // Use the public.users.id from auth context, NOT the userId prop —
      // the prop carries auth.uid() (different convention across the app)
      // but RLS for facility_comments expects user_id to be a public.users.id
      // whose auth_user_id matches auth.uid(). Without this we get a 403.
      const commentUserId = user?.id ?? userId;
      const { data, error } = await supabase
        .from('facility_comments')
        .insert({
          facility_id: facility.id,
          user_id: commentUserId,
          author_name: currentAuthorName,
          body,
        })
        .select('*')
        .single();

      if (error) throw error;

      setFacilityComments((prev) => (data ? [data, ...prev] : prev));
      setNewComment('');
    } catch (err: any) {
      console.error('Error adding facility comment:', err);
      // Surface the actual Postgres / RLS error inline rather than a generic
      // alert — the previous "Failed to save comment. Please try again."
      // alert hid useful info like RLS-rejection messages.
      const msg = err?.message || err?.error_description || 'Could not save comment.';
      setCommentError(msg);
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleSaveCommentEdit = async (commentId: string) => {
    const body = editingCommentBody.trim();
    if (!body || submittingComment) return;

    try {
      setSubmittingComment(true);
      const { data, error } = await supabase
        .from('facility_comments')
        .update({ body })
        .eq('id', commentId)
        .eq('user_id', myUserId)
        .select('*')
        .single();

      if (error) throw error;

      setFacilityComments((prev) => prev.map((comment) => comment.id === commentId ? data : comment));
      setEditingCommentId(null);
      setEditingCommentBody('');
    } catch (err) {
      console.error('Error updating facility comment:', err);
      alert('Failed to update comment. Please try again.');
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!window.confirm('Delete this comment?')) return;

    try {
      const { error } = await supabase
        .from('facility_comments')
        .delete()
        .eq('id', commentId)
        .eq('user_id', myUserId);

      if (error) throw error;

      setFacilityComments((prev) => prev.filter((comment) => comment.id !== commentId));
      if (editingCommentId === commentId) {
        setEditingCommentId(null);
        setEditingCommentBody('');
      }
    } catch (err) {
      console.error('Error deleting facility comment:', err);
      alert('Failed to delete comment. Please try again.');
    }
  };

  // Check a comment off (or un-check it). Resolving is allowed for the
  // comment's author or any agency owner (RLS enforces the same); we don't
  // scope by user_id here so an owner can clear a teammate's item. The DB
  // trigger only bumps updated_at on body changes, so this won't mark the
  // comment "(edited)".
  const handleToggleCommentResolved = async (comment: FacilityComment) => {
    if (togglingCommentId) return;
    const willResolve = !comment.resolved_at;
    try {
      setTogglingCommentId(comment.id);
      const patch = willResolve
        ? { resolved_at: new Date().toISOString(), resolved_by_name: currentAuthorName }
        : { resolved_at: null, resolved_by_name: null };
      const { data, error } = await supabase
        .from('facility_comments')
        .update(patch)
        .eq('id', comment.id)
        .select('*')
        .single();

      if (error) throw error;

      setFacilityComments((prev) => prev.map((c) => (c.id === comment.id ? data : c)));
    } catch (err) {
      console.error('Error updating facility comment resolved state:', err);
      alert('Failed to update comment. Please try again.');
    } finally {
      setTogglingCommentId(null);
    }
  };

  const handleNewInspection = () => {
    // Before the list loads we can't see an existing draft, and starting a
    // fresh one here would fork the team's shared draft.
    if (!inspectionsLoaded) return;
    const existingDraft = inspections.find((inspection) => inspection.status === 'draft');
    if (existingDraft) {
      setSelectedInspection(existingDraft);
    } else {
      setSelectedInspection(null);
    }

    setShowInspectionForm(true);
  };

  const handleInspectionClick = (inspection: Inspection) => {
    if (inspection.status === 'draft') {
      setSelectedInspection(inspection);
      setShowInspectionForm(true);
    } else {
      setViewingInspection(inspection);
    }
  };

  const handleCloneInspection = () => {
    if (viewingInspection) {
      setSelectedInspection(viewingInspection);
      setViewingInspection(null);
      setShowInspectionForm(true);
    }
  };

  const handleInspectionSaved = () => {
    loadInspections();
    setShowInspectionForm(false);
    if (onInspectionCompleted) {
      onInspectionCompleted();
    }
  };

  const handleInspectionCompletedWithFacility = async (completedFacility: Facility, inspectionId: string) => {
    await onInspectionRouteStopCompleted?.(completedFacility.id, 'inspection', inspectionId);
    if (facilities.length > 0) {
      const nearby = findNearbyFacilities(completedFacility, facilities, 200, allInspections);

      if (nearby.length > 0) {
        setNearbyFacilitiesData(nearby);
        setShowNearbyAlert(true);
      }
    }
  };

  const handleSelectNearbyFacility = (selectedFacility: Facility) => {
    setShowNearbyAlert(false);
    setNearbyFacilitiesData([]);
    if (onViewNearbyFacility) {
      onViewNearbyFacility(selectedFacility);
    }
  };

  const handleMarkComplete = async (completionType: 'internal' | 'external' | null) => {
    try {
      const completedAt = completionType ? new Date().toISOString().slice(0, 10) : null;
      if (completionType && onManualInspectionCompletion) {
        const saved = await onManualInspectionCompletion(facility.id, completionType);
        if (!saved) return;
      } else {
        const { error } = await supabase
          .from('facilities')
          .update({ spcc_completion_type: completionType, spcc_inspection_date: completedAt })
          .eq('id', facility.id);
        if (error) throw error;
      }

      facility.spcc_completion_type = completionType;
      facility.spcc_inspection_date = completedAt;

      onClose();
    } catch (err) {
      console.error('Error updating completion status:', err);
      alert('Failed to update completion status');
    }
  };

  const handleDeleteInspection = async (inspectionId: string, event: React.MouseEvent) => {
    event.stopPropagation();

    if (!confirm('Are you sure you want to delete this inspection? This action cannot be undone.')) {
      return;
    }

    try {
      if (isOfflineNow()) {
        await enqueueInspectionDelete({
          accountId: facility.account_id || '',
          facilityName: facility.name,
          inspectionId,
        });
        await loadInspections();
        return;
      }
      const { error } = await supabase.from('inspections').delete().eq('id', inspectionId);

      if (error) throw error;
      await loadInspections();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueInspectionDelete({
          accountId: facility.account_id || '',
          facilityName: facility.name,
          inspectionId,
        });
        await loadInspections();
        return;
      }
      console.error('Error deleting inspection:', err);
      alert('Failed to delete inspection');
    }
  };

  function parseDateInput(input: string): string | null {
    const trimmed = input.trim();
    const match = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
    if (!match) return null;
    const month = parseInt(match[1], 10);
    const day = parseInt(match[2], 10);
    let year = parseInt(match[3], 10);
    if (year < 100) year += 2000;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Force re-render after we mutate the facility prop in place — matches the
  // existing handleSaveIpDate / handleSaveOil pattern of mutating
  // `facility.<field> = …` rather than threading state through the parent.
  // Lets the InlineEditField cards re-render with the new value after save.
  const [, bumpFacilityRender] = useReducer((n: number) => n + 1, 0);
  const { darkMode } = useDarkMode();

  // SPCC berm plans for the Plan Document section. Mirrors the load+realtime
  // pattern in SPCCPlanDetailModal so the UX is the same: every berm row gets
  // its own BermPlanCard (View / Share / Replace / Add Mgmt Signature). Add /
  // remove berms + reassign wells stays in the SPCC Plan Detail modal — this
  // section focuses on the plan-document affordances Israel asked for.
  const [bermPlans, setBermPlans] = useState<SPCCPlan[]>([]);
  const [bermPlansLoading, setBermPlansLoading] = useState(true);
  const [bermPlansError, setBermPlansError] = useState<string | null>(null);
  const [creatingFirstBerm, setCreatingFirstBerm] = useState(false);

  const refetchBermPlans = useCallback(async () => {
    try {
      const cached = await getCachedFacilitySpccPlans(facility.id);
      if (cached.length > 0 || isOfflineNow()) {
        setBermPlans(await mergeSpccPlansWithOfflineQueue(facility.account_id || '', cached));
        setBermPlansError(null);
      }
      if (isOfflineNow()) return;

      const { data, error } = await supabase
        .from('spcc_plans')
        .select('*')
        .eq('facility_id', facility.id)
        .order('berm_index', { ascending: true });
      if (error) throw error;
      const merged = await mergeSpccPlansWithOfflineQueue(
        facility.account_id || '',
        (data || []) as SPCCPlan[],
      );
      setBermPlans(merged);
      void cacheFacilitySpccPlans(facility.id, merged);
      setBermPlansError(null);
    } catch (err: any) {
      console.error('[FacilityDetailModal] Error loading berm plans:', err);
      const cached = await getCachedFacilitySpccPlans(facility.id);
      if (cached.length > 0) {
        setBermPlans(await mergeSpccPlansWithOfflineQueue(facility.account_id || '', cached));
        setBermPlansError(null);
      } else {
        setBermPlansError(err?.message || 'Could not load SPCC plans for this facility.');
      }
    } finally {
      setBermPlansLoading(false);
    }
  }, [facility.account_id, facility.id]);

  useEffect(() => {
    setBermPlansLoading(true);
    refetchBermPlans();
    // Realtime: pick up changes from another tab / the SPCC Plan Detail modal.
    const channel = supabase
      .channel(`fdm_spcc_plans_${facility.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'spcc_plans',
          filter: `facility_id=eq.${facility.id}`,
        },
        () => {
          refetchBermPlans();
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [facility.id, refetchBermPlans]);

  // For facilities created after the per-berm backfill (no auto-create trigger
  // exists), the spcc_plans table may have zero rows. This creates a default
  // berm 1 covering every well currently on the facility.
  const handleCreateFirstBerm = async () => {
    if (creatingFirstBerm) return;
    setCreatingFirstBerm(true);
    try {
      const wellIndices: number[] = [];
      for (let i = 1; i <= 10; i++) {
        if ((facility as any)[`well_name_${i}`]) wellIndices.push(i);
      }
      const { error } = await supabase.from('spcc_plans').insert({
        facility_id: facility.id,
        berm_index: 1,
        berm_label: null,
        plan_url: null,
        pe_stamp_date: null,
        workflow_status: null,
        workflow_status_overridden: false,
        assigned_well_indices: wellIndices,
      });
      if (error) throw error;
      await refetchBermPlans();
      bumpFacilityRender();
    } catch (err: any) {
      console.error('[FacilityDetailModal] Error creating berm 1:', err);
      alert(err?.message || 'Could not create berm 1. Please try again.');
    } finally {
      setCreatingFirstBerm(false);
    }
  };

  const handleFacilityStatusChange = async (newStatus: FacilityStatus) => {
    const currentStatus = normalizeFacilityStatus(facility.status);
    if (newStatus === currentStatus || savingFacilityStatus) return;

    setSavingFacilityStatus(true);
    setFacilityStatusError(null);
    const patch = buildFacilityStatusPatch(newStatus);

    const applyLocal = () => {
      facility.status = patch.status;
      facility.sold_at = patch.sold_at;
      bumpFacilityRender();
      onInspectionCompleted?.();
    };

    try {
      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Update status · ${facility.name}`,
        });
        applyLocal();
        return;
      }

      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (error) throw error;
      applyLocal();
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Update status · ${facility.name}`,
        });
        applyLocal();
        return;
      }
      console.error('[FacilityDetailModal] Error updating facility status:', err);
      setFacilityStatusError(err?.message || 'Failed to update facility status');
    } finally {
      setSavingFacilityStatus(false);
    }
  };

  /**
   * Generic per-field save used by all the General-tab InlineEditField cards.
   * Writes one column to `public.facilities`, mutates the local facility in
   * place, and bumps a render counter so display values refresh. Errors are
   * thrown so InlineEditField can surface them without dismissing edit mode.
   */
  const updateFacilityField = async <K extends keyof Facility>(
    field: K,
    value: Facility[K] | null
  ) => {
    const patch = { [field]: value as Facility[K] | null } as Partial<Facility>;
    if (isOfflineNow()) {
      await enqueueFacilityPatch({
        accountId: facility.account_id || '',
        facilityId: facility.id,
        facilityName: facility.name,
        patch,
        label: `Update ${String(field)} · ${facility.name}`,
      });
      (facility as any)[field] = value;
      bumpFacilityRender();
      return;
    }
    try {
      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (error) throw error;
      (facility as any)[field] = value;
      bumpFacilityRender();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Update ${String(field)} · ${facility.name}`,
        });
        (facility as any)[field] = value;
        bumpFacilityRender();
        return;
      }
      throw err;
    }
  };

  /**
   * Persist multiple facility columns in a single update (offline-safe),
   * mutate `facility` in place, and re-render.
   */
  const updateFacilityFields = async (patch: Partial<Facility>, label: string) => {
    if (isOfflineNow()) {
      await enqueueFacilityPatch({
        accountId: facility.account_id || '',
        facilityId: facility.id,
        facilityName: facility.name,
        patch,
        label: `${label} · ${facility.name}`,
      });
      Object.assign(facility, patch);
      bumpFacilityRender();
      return;
    }
    try {
      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (error) throw error;
      Object.assign(facility, patch);
      bumpFacilityRender();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `${label} · ${facility.name}`,
        });
        Object.assign(facility, patch);
        bumpFacilityRender();
        return;
      }
      throw err;
    }
  };

  const handleGateCodeChange = async (next: GateCodeValue) => {
    await updateFacilityFields(
      { has_gate_lock: next.has_gate_lock, gate_code: next.gate_code },
      'Update gate code'
    );
  };

  /**
   * Drag-to-reorder for the Well Numbers card.
   *
   * Wells are stored as wide columns (well_name_1..6 / well_api_1..6). The user
   * sees the *filled* slots in numeric order; dragging a row repositions that
   * well's data within the filled range. Empty slots are untouched.
   *
   * Two writes happen:
   *  1) `facilities`: every filled slot gets its new (name, api) pair.
   *  2) `spcc_plans.assigned_well_indices`: each plan's well list is remapped
   *     so the SAME WELL stays on the SAME BERM. Without this, dragging well
   *     1 below well 2 would silently move whatever well is now at slot 1 onto
   *     whatever berm slot-1 was assigned to.
   */
  const reorderWells = async (sourceSlot: number, targetSlot: number) => {
    if (sourceSlot === targetSlot) return;

    // 1) Filled slots in display order.
    const filledNums: number[] = [];
    for (const n of WELL_NUMBERS) {
      const name = facility[`well_name_${n}` as keyof Facility];
      const api = facility[`well_api_${n}` as keyof Facility];
      if (name || api) filledNums.push(n);
    }
    if (!filledNums.includes(sourceSlot) || !filledNums.includes(targetSlot)) return;

    // 2) Snapshot the (name, api) pair for each filled slot so we can rewrite
    //    the slots in any order without losing values.
    const snapshot = new Map<number, { name: string | null; api: string | null }>();
    for (const n of filledNums) {
      snapshot.set(n, {
        name: (facility[`well_name_${n}` as keyof Facility] as string | null | undefined) ?? null,
        api: (facility[`well_api_${n}` as keyof Facility] as string | null | undefined) ?? null,
      });
    }

    // 3) Compute the new ordering: take source out, splice into target's index.
    //    This is a list reorder (shift), not a pairwise swap — matches what
    //    users expect from drag-and-drop.
    const reordered = [...filledNums];
    const sourceIdx = reordered.indexOf(sourceSlot);
    const targetIdx = reordered.indexOf(targetSlot);
    reordered.splice(sourceIdx, 1);
    reordered.splice(targetIdx, 0, sourceSlot);

    // 4) Build remap: oldSlot → newSlot. The Nth item in `reordered` lands in
    //    the Nth filled slot (we keep the slot-number set stable so empty
    //    slots above N stay empty).
    const remap = new Map<number, number>();
    reordered.forEach((oldSlot, i) => {
      remap.set(oldSlot, filledNums[i]);
    });
    // No-op if the reorder didn't actually change anything.
    let changed = false;
    for (const [oldSlot, newSlot] of remap) {
      if (oldSlot !== newSlot) { changed = true; break; }
    }
    if (!changed) return;

    // 5) Build the facilities update payload. Touch only the filled slots.
    const update: Record<string, string | null> = {};
    for (const [oldSlot, newSlot] of remap.entries()) {
      const data = snapshot.get(oldSlot)!;
      update[`well_name_${newSlot}`] = data.name;
      update[`well_api_${newSlot}`] = data.api;
    }

    setReorderingWells(true);
    try {
      const { error } = await supabase
        .from('facilities')
        .update(update)
        .eq('id', facility.id);
      if (error) throw error;

      // Mirror to local facility prop so the UI re-renders without a refetch.
      for (const [k, v] of Object.entries(update)) {
        (facility as any)[k] = v;
      }

      // 6) Remap spcc_plans.assigned_well_indices so berm coverage follows
      //    the well, not the slot. Skip plans whose indices are unchanged.
      const { data: plans, error: plansErr } = await supabase
        .from('spcc_plans')
        .select('id, assigned_well_indices')
        .eq('facility_id', facility.id);
      if (plansErr) throw plansErr;

      if (plans) {
        for (const p of plans) {
          const oldIndices: number[] = p.assigned_well_indices ?? [];
          const newIndices = oldIndices
            .map((i) => remap.get(i) ?? i)
            .sort((a, b) => a - b);
          const same =
            oldIndices.length === newIndices.length &&
            oldIndices.every((v, idx) => v === newIndices[idx]);
          if (same) continue;
          const { error: planUpdateErr } = await supabase
            .from('spcc_plans')
            .update({ assigned_well_indices: newIndices })
            .eq('id', p.id);
          if (planUpdateErr) throw planUpdateErr;
        }
      }

      bumpFacilityRender();
    } catch (err) {
      console.error('Error reordering wells:', err);
      alert('Failed to reorder wells. Please refresh and try again.');
    } finally {
      setReorderingWells(false);
      setDraggedWellSlot(null);
      setDragOverWellSlot(null);
    }
  };

  const handleSaveIpDate = async () => {
    const isoDate = ipDateValue ? parseDateInput(ipDateValue) : null;
    if (ipDateValue && !isoDate) return;
    setSavingDate(true);
    try {
      // Auto-calculate SPCC due date (first_prod_date + 6 months)
      // Only auto-set if there's no existing manual spcc_due_date override
      let spccDueDate: string | null | undefined = undefined;
      if (isoDate && !facility.spcc_due_date) {
        const d = parseLocalDate(isoDate);
        d.setMonth(d.getMonth() + 6);
        spccDueDate = d.toISOString().split('T')[0];
      } else if (!isoDate) {
        // Clearing the IP date - also clear auto-calculated due date
        spccDueDate = null;
      }

      const updateData: Record<string, unknown> = { first_prod_date: isoDate };
      if (spccDueDate !== undefined) {
        updateData.spcc_due_date = spccDueDate;
      }

      const applyIpSaved = () => {
        facility.first_prod_date = isoDate;
        if (spccDueDate !== undefined) {
          facility.spcc_due_date = spccDueDate;
        }
        bumpFacilityRender();
        setEditingIpDate(false);
      };

      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: updateData as Partial<Facility>,
          label: `IP date · ${facility.name}`,
        });
        applyIpSaved();
        return;
      }

      const { error } = await supabase
        .from('facilities')
        .update(updateData)
        .eq('id', facility.id);
      if (error) throw error;
      applyIpSaved();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        const updateData: Partial<Facility> = { first_prod_date: isoDate };
        if (isoDate && !facility.spcc_due_date) {
          const d = parseLocalDate(isoDate);
          d.setMonth(d.getMonth() + 6);
          updateData.spcc_due_date = d.toISOString().split('T')[0];
        } else if (!isoDate) {
          updateData.spcc_due_date = null;
        }
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: updateData,
          label: `IP date · ${facility.name}`,
        });
        Object.assign(facility, updateData);
        bumpFacilityRender();
        setEditingIpDate(false);
        return;
      }
      console.error('Error saving IP date:', err);
    } finally {
      setSavingDate(false);
    }
  };

  /**
   * Save handler used by the General-tab InlineEditField for first_prod_date.
   * Mirrors the SPCC-due-date auto-calc from handleSaveIpDate so editing from
   * either surface (General tab or SPCC Plan tab) produces identical writes:
   *   - When setting an IP date, derive spcc_due_date = IP + 6 months IFF
   *     spcc_due_date is currently empty (don't clobber a manual override).
   *   - When clearing the IP date, also clear the auto-calc'd due date.
   * Accepts the ISO date directly so it can plug into InlineEditField's
   * onSave signature. Throws on failure so InlineEditField surfaces the
   * error without dismissing edit mode.
   */
  const saveFirstProdDate = async (isoDate: string | null) => {
    let spccDueDate: string | null | undefined = undefined;
    if (isoDate && !facility.spcc_due_date) {
      const d = parseLocalDate(isoDate);
      d.setMonth(d.getMonth() + 6);
      spccDueDate = d.toISOString().split('T')[0];
    } else if (!isoDate) {
      spccDueDate = null;
    }
    const updateData: Partial<Facility> = { first_prod_date: isoDate };
    if (spccDueDate !== undefined) updateData.spcc_due_date = spccDueDate;

    const applySaved = () => {
      (facility as any).first_prod_date = isoDate;
      if (spccDueDate !== undefined) {
        (facility as any).spcc_due_date = spccDueDate;
      }
      bumpFacilityRender();
    };

    if (isOfflineNow()) {
      await enqueueFacilityPatch({
        accountId: facility.account_id || accountId || '',
        facilityId: facility.id,
        facilityName: facility.name,
        patch: updateData,
        label: `First prod date · ${facility.name}`,
      });
      applySaved();
      return;
    }

    try {
      const { error } = await supabase
        .from('facilities')
        .update(updateData)
        .eq('id', facility.id);
      if (error) throw error;
      applySaved();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: updateData,
          label: `First prod date · ${facility.name}`,
        });
        applySaved();
        return;
      }
      throw err;
    }
  };

  // Writes both coordinate columns in one update and mutates the prop in place
  // (same convention as updateFacilityField) so the modal reflects the new
  // value immediately. Passing null for both clears the coordinates.
  const writeCoordinates = async (lat: number | null, lng: number | null) => {
    setSavingCoords(true);
    setCoordsError(null);
    const applyCoords = () => {
      (facility as any).latitude = lat;
      (facility as any).longitude = lng;
      bumpFacilityRender();
      setEditingCoords(false);
    };
    try {
      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: { latitude: lat, longitude: lng },
          label: `Coordinates · ${facility.name}`,
        });
        applyCoords();
        return;
      }
      const { error } = await supabase
        .from('facilities')
        .update({ latitude: lat, longitude: lng })
        .eq('id', facility.id);
      if (error) throw error;
      applyCoords();
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || accountId || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: { latitude: lat, longitude: lng },
          label: `Coordinates · ${facility.name}`,
        });
        applyCoords();
        return;
      }
      console.error('[FacilityDetailModal] Error saving coordinates:', err);
      // 23502 = not_null_violation. Until the drop-not-null migration is run,
      // clearing fails at the DB; say so instead of leaking raw Postgres text.
      setCoordsError(
        err?.code === '23502'
          ? 'The database still requires coordinates on every facility. Run the pending migration to allow clearing them.'
          : (err?.message || 'Could not save coordinates.')
      );
    } finally {
      setSavingCoords(false);
    }
  };

  // Coordinates inline-edit save. Blanking both fields clears the coordinates;
  // otherwise both must be present and in range.
  const saveCoordinates = async () => {
    const latStr = coordsLatDraft.trim();
    const lngStr = coordsLngDraft.trim();
    if (!latStr && !lngStr) {
      await writeCoordinates(null, null);
      return;
    }
    const lat = parseFloat(latStr);
    const lng = parseFloat(lngStr);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      setCoordsError('Latitude must be a number between -90 and 90.');
      return;
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      setCoordsError('Longitude must be a number between -180 and 180.');
      return;
    }
    await writeCoordinates(lat, lng);
  };

  const clearCoordinates = async () => {
    if (!window.confirm(`Clear the coordinates for "${facility.name}"? Navigation and route planning won't work for this facility until they're set again.`)) return;
    await writeCoordinates(null, null);
  };

  const enterCoordsEdit = () => {
    setCoordsLatDraft(hasCoordinates ? String(facility.latitude) : '');
    setCoordsLngDraft(hasCoordinates ? String(facility.longitude) : '');
    setCoordsError(null);
    setEditingCoords(true);
  };

  const handleSavePeDate = async () => {
    const isoDate = peDateValue ? parseDateInput(peDateValue) : null;
    if (peDateValue && !isoDate) return;
    setSavingDate(true);
    try {
      const nextWorkflowStatus = isoDate
        ? (facility.spcc_workflow_status === 'completed_uploaded' ? 'completed_uploaded' : 'pe_stamped')
        : (facility.spcc_workflow_status === 'pe_stamped' ? null : facility.spcc_workflow_status ?? null);

      const { error } = await supabase
        .from('facilities')
        .update({
          spcc_pe_stamp_date: isoDate,
          spcc_workflow_status: nextWorkflowStatus,
        })
        .eq('id', facility.id);
      if (error) throw error;
      facility.spcc_pe_stamp_date = isoDate;
      facility.spcc_workflow_status = nextWorkflowStatus;
      setWorkflowStatus(nextWorkflowStatus || '');
      setEditingPeDate(false);
    } catch (err) {
      console.error('Error saving PE stamp date:', err);
    } finally {
      setSavingDate(false);
    }
  };

  const handleSaveWorkflowStatus = async (nextStatus: string, forceOverride = true) => {
    const normalizedStatus = (nextStatus || null) as SPCCWorkflowStatus | null;
    const autoStatus = getAutoWorkflowStatus(facility);
    // It's an override only when the user explicitly chose something different from auto
    const isOverride = forceOverride && normalizedStatus !== autoStatus;
    setWorkflowStatus((nextStatus as SPCCWorkflowStatus) || '');
    setWorkflowOverridden(isOverride);
    setSavingWorkflow(true);
    try {
      const { error } = await supabase
        .from('facilities')
        .update({ spcc_workflow_status: normalizedStatus, spcc_workflow_status_overridden: isOverride })
        .eq('id', facility.id);
      if (error) throw error;
      facility.spcc_workflow_status = normalizedStatus;
      facility.spcc_workflow_status_overridden = isOverride;
    } catch (err) {
      console.error('Error saving SPCC workflow status:', err);
      setWorkflowStatus(facility.spcc_workflow_status || '');
      setWorkflowOverridden(!!facility.spcc_workflow_status_overridden);
    } finally {
      setSavingWorkflow(false);
    }
  };

  const handleResetWorkflowStatus = async () => {
    const autoStatus = getAutoWorkflowStatus(facility);
    await handleSaveWorkflowStatus(autoStatus || '', false);
  };

  const handleSaveOil = async () => {
    const val = oilValue.trim();
    const numericOil = val === '' ? null : parseInt(val, 10);
    if (val !== '' && isNaN(numericOil!)) return;
    setSavingDate(true);
    try {
      const { error } = await supabase
        .from('facilities')
        .update({ estimated_oil_per_day: numericOil })
        .eq('id', facility.id);
      if (error) throw error;
      facility.estimated_oil_per_day = numericOil;
      setEditingOil(false);
    } catch (err) {
      console.error('Error saving oil:', err);
    } finally {
      setSavingDate(false);
    }
  };

  const handleSaveVisitDate = async () => {
    const isoDate = visitDateValue ? parseDateInput(visitDateValue) : null;
    if (visitDateValue && !isoDate) return;
    setSavingDate(true);
    try {
      const single = (facility.berms_total_count ?? 0) === 1;
      const queueVisitDateOffline = async () => {
        const update: Record<string, any> = { field_visit_date: isoDate };
        if (isoDate) update.photos_taken = true;
        if (single && bermPlans[0]?.id) {
          await enqueueSpccPlanPatch({
            accountId: facility.account_id || accountId || '',
            facilityId: facility.id,
            facilityName: facility.name,
            planId: bermPlans[0].id,
            patch: update,
            label: `Visit date · ${facility.name}`,
          });
        } else {
          await enqueueFacilityPatch({
            accountId: facility.account_id || accountId || '',
            facilityId: facility.id,
            facilityName: facility.name,
            patch: single ? update : { field_visit_date: isoDate },
            label: `Visit date · ${facility.name}`,
          });
        }
        facility.field_visit_date = isoDate;
        if (isoDate) facility.photos_taken = true;
        setEditingVisitDate(false);
      };

      if (isOfflineNow()) {
        await queueVisitDateOffline();
        return;
      }

      let writeError: any = null;
      if (single) {
        const { data: planRow, error: fetchErr } = await supabase
          .from('spcc_plans')
          .select('id')
          .eq('facility_id', facility.id)
          .order('berm_index', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (fetchErr) throw fetchErr;
        if (planRow?.id) {
          const update: Record<string, any> = { field_visit_date: isoDate };
          if (isoDate) update.photos_taken = true;
          const { error } = await supabase
            .from('spcc_plans')
            .update(update)
            .eq('id', planRow.id);
          writeError = error;
        } else {
          // No plan row yet — fall back to facilities directly.
          const update: Record<string, any> = { field_visit_date: isoDate };
          if (isoDate) update.photos_taken = true;
          const { error } = await supabase
            .from('facilities')
            .update(update)
            .eq('id', facility.id);
          writeError = error;
        }
      } else {
        // Multi-berm: writing field_visit_date at facility level is
        // ambiguous (which berm?). Keep the old direct-to-facilities
        // behavior; the user has the per-berm editors for fine control.
        const { error } = await supabase
          .from('facilities')
          .update({ field_visit_date: isoDate })
          .eq('id', facility.id);
        writeError = error;
      }
      if (writeError) throw writeError;
      facility.field_visit_date = isoDate;
      if (isoDate) facility.photos_taken = true;
      setEditingVisitDate(false);
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        const single = (facility.berms_total_count ?? 0) === 1;
        const update: Record<string, any> = { field_visit_date: isoDate };
        if (isoDate) update.photos_taken = true;
        if (single && bermPlans[0]?.id) {
          await enqueueSpccPlanPatch({
            accountId: facility.account_id || accountId || '',
            facilityId: facility.id,
            facilityName: facility.name,
            planId: bermPlans[0].id,
            patch: update,
            label: `Visit date · ${facility.name}`,
          });
        } else {
          await enqueueFacilityPatch({
            accountId: facility.account_id || accountId || '',
            facilityId: facility.id,
            facilityName: facility.name,
            patch: single ? update : { field_visit_date: isoDate },
            label: `Visit date · ${facility.name}`,
          });
        }
        facility.field_visit_date = isoDate;
        if (isoDate) facility.photos_taken = true;
        setEditingVisitDate(false);
        return;
      }
      console.error('Error saving visit date:', err);
    } finally {
      setSavingDate(false);
    }
  };

  // Account timezone, not the browser's — a visit is stamped where the work
  // happened. See setAccountTimeZone.
  const getRoundedLocalTime = () => nowInAccountTimeZone().time;

  const handleSaveVisitTime = async () => {
    // Typed free-text ("2:15 pm", "215p", "1415") rather than a dropdown, so
    // parse before saving; unparseable input is left alone for the user to
    // fix, flagged by the red border on the field.
    const parsed = parseVisitTimeInput(visitTimeValue);
    if (!parsed) return;
    setSavingDate(true);
    try {
      // Shared with the SPCC plan modal's Field Operations panel, which
      // edits the same field — see saveFieldVisitTime.
      const visitedAt = await saveFieldVisitTime(
        facility.id,
        facility.field_visit_date || parseDateInput(visitDateValue),
        parsed,
        accountId || facility.account_id || '',
      );
      if (visitedAt) setLatestVisitAt(visitedAt);
      facility.field_visit_time = parsed;
      setVisitTimeValue(formatVisitTimeDisplay(parsed));
      setEditingVisitTime(false);
    } catch (err) {
      console.error('Error saving visit time:', err);
    } finally {
      setSavingDate(false);
    }
  };

  const togglePhotosTaken = async () => {
    const newVal = !facility.photos_taken;
    setSavingDate(true);
    try {
      const roundedTime = newVal ? (facility.field_visit_time?.slice(0, 5) || getRoundedLocalTime()) : null;
      const roundedDate = newVal
        ? (facility.field_visit_date || nowInAccountTimeZone().date)
        : null;
      const patch = { photos_taken: newVal, field_visit_date: roundedDate, field_visit_time: roundedTime };
      const applyToggle = () => {
        facility.photos_taken = newVal;
        facility.field_visit_date = roundedDate;
        facility.field_visit_time = roundedTime;
        setLatestVisitAt(
          roundedDate && roundedTime
            ? zonedPartsToInstant(roundedDate, roundedTime).toISOString()
            : null
        );
        setVisitDateValue(roundedDate ? formatDate(roundedDate) : '');
        setVisitTimeValue(roundedTime || '');
      };

      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
        });
        applyToggle();
        return;
      }

      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (error) throw error;
      applyToggle();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        const roundedTime = newVal ? (facility.field_visit_time?.slice(0, 5) || getRoundedLocalTime()) : null;
        const roundedDate = newVal
          ? (facility.field_visit_date || nowInAccountTimeZone().date)
          : null;
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: { photos_taken: newVal, field_visit_date: roundedDate, field_visit_time: roundedTime },
          label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
        });
        facility.photos_taken = newVal;
        facility.field_visit_date = roundedDate;
        facility.field_visit_time = roundedTime;
        setVisitDateValue(roundedDate ? formatDate(roundedDate) : '');
        setVisitTimeValue(roundedTime || '');
        return;
      }
      console.error('Error toggling photos taken:', err);
    } finally {
      setSavingDate(false);
    }
  };

  const spccStatus = getSPCCPlanStatus(facility);

  const wells = WELL_NUMBERS.flatMap((num) => {
    const wellName = facility[`well_name_${num}` as keyof Facility] as string | null | undefined;
    const wellApi = facility[`well_api_${num}` as keyof Facility] as string | null | undefined;

    if (!wellName && !wellApi) {
      return [];
    }

    return [
      {
        index: num,
        name: wellName ?? `Well ${num}`,
        api: wellApi ?? null,
      },
    ];
  });

  const facilityDocuments: DerivedDocument[] = facility.spcc_plan_url
    ? [
        {
          name: 'SPCC Plan',
          type: 'spcc_plan',
          url: facility.spcc_plan_url,
          uploadedAt: facility.spcc_pe_stamp_date ?? facility.spcc_due_date ?? null,
        },
      ]
    : [];

  const latestInspection = inspections[0];
  const derivedRegulations: DerivedRegulation[] = [
    ...(facility.spcc_due_date || facility.spcc_plan_url
      ? [
          {
            name: 'SPCC Plan',
            type: 'plan' as const,
            effectiveDate: facility.spcc_pe_stamp_date ?? facility.spcc_due_date ?? null,
            status: facility.spcc_plan_url ? 'Available' : 'Due',
            notes: facility.spcc_plan_url
              ? 'Plan document is attached for this facility.'
              : 'SPCC plan is tracked from facility compliance dates.',
          },
        ]
      : []),
    ...(facility.spcc_inspection_date || facility.spcc_completion_type
      ? [
          {
            name: 'SPCC Inspection',
            type: 'inspection' as const,
            effectiveDate: facility.spcc_inspection_date ?? null,
            status:
              facility.spcc_completion_type === 'external'
                ? 'Externally completed'
                : facility.spcc_completion_type === 'internal'
                  ? 'Internally completed'
                  : 'Tracked',
            notes:
              facility.spcc_completion_type === 'external'
                ? 'Inspection completion was recorded outside this app.'
                : facility.spcc_completion_type === 'internal'
                  ? 'Inspection completion was recorded by your team.'
                  : 'Inspection activity exists for this facility.',
          },
        ]
      : []),
    {
      name: 'AVO',
      type: 'monitoring',
      effectiveDate: latestInspection?.conducted_at ?? null,
      status: inspections.length > 0 ? 'Observed' : 'Standard requirement',
      notes:
        inspections.length > 0
          ? 'Audio, visual, and olfactory monitoring has inspection history on record.'
          : 'Audio, visual, and olfactory monitoring applies to all facilities.',
    },
    // LDAR (Leak Detection And Repair) site plan — only listed in the
    // Regulations panel once it's actually been marked completed. Mirrors
    // the SPCC pattern of gating on real data rather than always-showing.
    ...(facility.ldar_site_plan_completed
      ? [
          {
            name: 'LDAR Site Plan',
            type: 'plan' as const,
            effectiveDate: facility.ldar_site_plan_completed_at ?? null,
            status: facility.ldar_site_plan_url ? 'Completed — file on record' : 'Completed',
            notes: facility.ldar_site_plan_url
              ? 'LDAR site plan has been completed and a file is attached.'
              : 'LDAR site plan has been marked completed (no file attached — upload is optional).',
          },
        ]
      : []),
  ];

  const tabItems: Array<{ id: FacilityTab; label: string; icon: typeof Building2 }> = [
    { id: 'general', label: 'General', icon: Building2 },
    ...(canAccessSpccPlan ? [{ id: 'spcc' as const, label: 'SPCC Plan', icon: ShieldCheck }] : []),
    ...(canAccessLdarMode ? [{ id: 'ldar' as const, label: 'LDAR', icon: Gauge }] : []),
    ...(canAccessSpccInspection ? [{ id: 'inspections' as const, label: 'Inspections', icon: Shield }] : []),
    { id: 'documents', label: 'Documents', icon: Files },
  ];

  // A manual internal/external mark only drives the top card while it's the
  // newest evidence. Once a newer signed inspection exists it drops to a
  // muted history row under the inspection list.
  const manualCompletionIsCurrent =
    getCurrentCompletionSource(facility, getNewestCompletedInspection(inspections)) === 'manual';

  const renderSupersededCompletionRow = () => {
    if (manualCompletionIsCurrent || !facility.spcc_completion_type || !facility.spcc_inspection_date) return null;
    const isExternal = facility.spcc_completion_type === 'external';
    return (
      <div className="border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 rounded-lg p-4">
        <div className="flex items-center gap-2 mb-2 flex-wrap">
          <span className="px-2 py-1 rounded text-xs font-semibold bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300">
            {isExternal ? 'External Completion' : 'Internal Completion'}
          </span>
          <span className="text-xs text-gray-500 dark:text-gray-400">Superseded by newer inspection</span>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          <Clock className="w-4 h-4 inline mr-1" />
          Completed on {formatDate(facility.spcc_inspection_date)}
        </p>
        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
          {isExternal ? 'Marked as completed by an external company.' : 'Marked as completed internally.'}
        </p>
      </div>
    );
  };

  const renderCompletionCard = () => {
    if (!inspectionsLoaded || !manualCompletionIsCurrent) return null;

    if (facility.spcc_completion_type === 'internal' && facility.spcc_inspection_date && inspections.length === 0) {
      const completedDate = parseLocalDate(facility.spcc_inspection_date);
      const expirationDate = new Date(completedDate);
      expirationDate.setFullYear(expirationDate.getFullYear() + 1);
      const now = new Date();
      const isExpired = now > expirationDate;
      const daysUntilExpiration = Math.ceil((expirationDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

      return (
        <div className="border-2 border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 rounded-lg p-4 transition-colors">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-blue-600 rounded-lg flex items-center justify-center flex-shrink-0">
              <CheckCircle className="w-6 h-6 text-white" />
            </div>
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-2">
                <span className="px-2 py-1 bg-blue-100 text-blue-800 rounded text-xs font-semibold">
                  Internal Completion
                </span>
              </div>
              <p className="text-sm font-medium text-gray-900 dark:text-white mb-1">
                Marked as Completed Internally
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                <Clock className="w-4 h-4 inline mr-1" />
                Completed on {formatDate(facility.spcc_inspection_date)}
              </p>
              <p className={`text-sm mt-2 ${isExpired ? 'text-red-600 dark:text-red-400 font-medium' : 'text-gray-600 dark:text-gray-300'}`}>
                {isExpired ? (
                  <>
                    <AlertTriangle className="w-4 h-4 inline mr-1" />
                    Expired on {expirationDate.toLocaleDateString('en-US')}
                  </>
                ) : (
                  <>Expires on {expirationDate.toLocaleDateString('en-US')} ({daysUntilExpiration} days remaining)</>
                )}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2 italic">
                This facility was marked as completed internally without a formal inspection record.
              </p>
            </div>
          </div>
        </div>
      );
    }

    if (facility.spcc_completion_type === 'external' && facility.spcc_inspection_date) {
      const completedDate = parseLocalDate(facility.spcc_inspection_date);
      const expirationDate = new Date(completedDate);
      expirationDate.setFullYear(expirationDate.getFullYear() + 1);
      const now = new Date();
      const isExpired = now > expirationDate;
      const daysUntilExpiration = Math.ceil((expirationDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

      return (
        <div className="border-2 border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/20 rounded-lg p-4 transition-colors">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-yellow-600 rounded-lg flex items-center justify-center flex-shrink-0">
              <CheckCircle className="w-6 h-6 text-white" />
            </div>
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-2">
                <span className="px-2 py-1 bg-yellow-100 text-yellow-800 rounded text-xs font-semibold">
                  External Completion
                </span>
              </div>
              <p className="text-sm font-medium text-gray-900 dark:text-white mb-1">
                Marked as Completed by External Company
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                <Clock className="w-4 h-4 inline mr-1" />
                Completed on {formatDate(facility.spcc_inspection_date)}
              </p>
              <p className={`text-sm mt-2 ${isExpired ? 'text-red-600 dark:text-red-400 font-medium' : 'text-gray-600 dark:text-gray-300'}`}>
                {isExpired ? (
                  <>
                    <AlertTriangle className="w-4 h-4 inline mr-1" />
                    Expired on {expirationDate.toLocaleDateString('en-US')}
                  </>
                ) : (
                  <>Expires on {expirationDate.toLocaleDateString('en-US')} ({daysUntilExpiration} days remaining)</>
                )}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2 italic">
                This facility was marked as completed by an external company. No inspection details are available.
              </p>
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  const renderInspectionsTab = () => (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Inspection History</h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Review completed inspections, continue drafts, or update facility completion status.
          </p>
        </div>
        <div className="flex flex-col items-stretch gap-2 lg:min-w-[240px]">
          <button
            onClick={handleNewInspection}
            disabled={!inspectionsLoaded}
            className="flex items-center justify-center gap-2 px-4 py-2.5 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors font-medium min-h-[44px] w-full disabled:opacity-60 disabled:cursor-wait"
          >
            <Plus className="w-5 h-5" />
            <span>{inspections.some((inspection) => inspection.status === 'draft') ? 'Continue Draft' : 'New Inspection'}</span>
          </button>
          {facility.spcc_completion_type ? (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <button
                onClick={() => handleMarkComplete(null)}
                className="flex items-center justify-center gap-2 px-4 py-2 text-gray-600 hover:text-gray-800 dark:text-gray-200 dark:hover:text-white hover:underline transition-colors text-sm"
                title="Clear completion status"
              >
                <X className="w-4 h-4" />
                <span>Clear Status</span>
              </button>
              <div className="flex items-center justify-center px-4 py-2.5 bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm text-gray-700 dark:text-gray-200 min-h-[44px]">
                {facility.spcc_completion_type === 'internal' ? (
                  <span className="flex items-center gap-1.5">
                    <CheckCircle className="w-4 h-4 text-blue-600" />
                    Marked Internal
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5">
                    <CheckCircle className="w-4 h-4 text-yellow-600" />
                    Marked External
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div className="relative" ref={menuRef}>
              <button
                onClick={() => setShowCompletionMenu(!showCompletionMenu)}
                className="flex items-center justify-center gap-2 px-4 py-2 text-gray-600 hover:text-gray-800 dark:text-gray-200 dark:hover:text-white hover:underline transition-colors text-sm w-full"
                title="Mark as completed"
              >
                <CheckCircle className="w-4 h-4" />
                <span>Mark Completed</span>
                <ChevronDown className="w-4 h-4" />
              </button>
              {showCompletionMenu && (
                <div className="absolute right-0 mt-2 w-full sm:w-56 bg-white dark:bg-gray-800 rounded-lg shadow-xl border border-gray-200 dark:border-gray-700 py-2 z-50">
                  <button
                    onClick={() => {
                      handleMarkComplete('internal');
                      setShowCompletionMenu(false);
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors text-left"
                  >
                    <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center flex-shrink-0">
                      <CheckCircle className="w-5 h-5 text-white" />
                    </div>
                    <div className="flex-1">
                      <div className="font-medium text-gray-900 dark:text-white">Mark Internal</div>
                      <div className="text-xs text-gray-500 dark:text-gray-400">Completed by your team outside of this app</div>
                    </div>
                  </button>
                  <button
                    onClick={() => {
                      handleMarkComplete('external');
                      setShowCompletionMenu(false);
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 hover:bg-yellow-50 dark:hover:bg-yellow-900/20 transition-colors text-left"
                  >
                    <div className="w-8 h-8 bg-yellow-600 rounded-lg flex items-center justify-center flex-shrink-0">
                      <CheckCircle className="w-5 h-5 text-white" />
                    </div>
                    <div className="flex-1">
                      <div className="font-medium text-gray-900 dark:text-white">Mark External</div>
                      <div className="text-xs text-gray-500 dark:text-gray-400">Completed by another company outside of this app</div>
                    </div>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {renderCompletionCard()}

      {!inspectionsLoaded ? (
        <div className="flex items-center justify-center gap-3 py-12 text-sm text-gray-500 dark:text-gray-400">
          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
          <span>Loading inspections…</span>
        </div>
      ) : inspections.length === 0 && !facility.spcc_completion_type ? (
        <div className="text-center py-12 bg-gray-50 dark:bg-gray-700 rounded-lg transition-colors">
          <FileText className="w-12 h-12 text-gray-400 dark:text-gray-500 mx-auto mb-3" />
          <p className="text-gray-600 dark:text-gray-300 mb-4">No inspections yet</p>
          <button
            onClick={handleNewInspection}
            className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700"
          >
            <Plus className="w-5 h-5" />
            Start First Inspection
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {inspections.map((inspection) => (
            <div
              key={inspection.id}
              className="border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 rounded-lg p-4 transition-shadow cursor-pointer hover:shadow-md hover:border-blue-400 dark:hover:border-blue-500"
              onClick={() => handleInspectionClick(inspection)}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-2 flex-wrap">
                    <span
                      className={`px-2 py-1 rounded text-xs font-semibold ${
                        inspection.status === 'completed'
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
                          : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300'
                      }`}
                    >
                      {inspection.status === 'completed' ? 'Completed' : 'Draft'}
                    </span>
                    {inspection.flagged_items_count > 0 && (
                      <span className="flex items-center gap-1 text-xs text-red-600 dark:text-red-400">
                        <AlertTriangle className="w-3 h-3" />
                        {inspection.flagged_items_count} flagged
                      </span>
                    )}
                    {inspection.actions_count > 0 && (
                      <span className="flex items-center gap-1 text-xs text-orange-600 dark:text-orange-400">
                        <FileText className="w-3 h-3" />
                        {inspection.actions_count} actions
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-gray-600 dark:text-gray-300">
                    <Clock className="w-4 h-4 inline mr-1" />
                    {new Date(inspection.conducted_at).toLocaleDateString()} at{' '}
                    {formatTimeTo12Hour(new Date(inspection.conducted_at).toTimeString().slice(0, 5))}
                  </p>
                  {inspection.status === 'draft' ? (
                    // Drafts are shared; whoever submits signs as the inspector.
                    <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                      Started by {draftStarterName(inspection) ?? 'a teammate'} · {formatDraftTimestamp(inspection.created_at)}
                      {' · '}Last saved {formatDraftTimestamp(inspection.updated_at)}
                    </p>
                  ) : (
                    <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                      Inspector: {inspection.inspector_name}
                    </p>
                  )}
                </div>
                <div className="flex flex-col sm:flex-row items-end gap-2">
                  {inspection.signature_data && (
                    <div className="bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded p-2">
                      <img
                        src={inspection.signature_data}
                        alt="Signature"
                        className="h-10 w-auto"
                      />
                    </div>
                  )}
                  <button
                    onClick={(e) => handleDeleteInspection(inspection.id, e)}
                    className="w-10 h-10 flex items-center justify-center text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20 rounded transition-colors flex-shrink-0"
                    title="Delete inspection"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          ))}
          {renderSupersededCompletionRow()}
        </div>
      )}
    </div>
  );

  const renderGeneralTab = () => (
    <div className="space-y-6">
      {isRecertificationActive(facility) && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-700/40 bg-amber-50/40 dark:bg-amber-900/10 p-5 shadow-sm">
          <div className="flex items-start justify-between gap-4 mb-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white">SPCC Recertification Review</h3>
              <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                Roll-up across all berms on this facility. Record per-berm decisions inside the SPCC Plan modal.
              </p>
            </div>
          </div>
          <RecertificationStatusField kind="facility" facility={facility} mode="full" onSaved={bumpFacilityRender} />
        </div>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-[1.25fr_0.75fr] gap-6">
        <div className="space-y-6">

          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-5">
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Facility Details</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                  Structured facility information and production metadata.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Coordinates</p>
                {editingCoords ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
                        <span>Lat</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={coordsLatDraft}
                          onChange={(e) => setCoordsLatDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') { e.preventDefault(); saveCoordinates(); }
                            else if (e.key === 'Escape') { e.preventDefault(); setEditingCoords(false); }
                          }}
                          disabled={savingCoords}
                          placeholder="35.306529"
                          className={`text-sm px-2 py-1 rounded border w-32 bg-white dark:bg-gray-600 dark:border-gray-500 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none ${coordsError ? 'border-red-400' : 'border-gray-300'}`}
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
                        <span>Lng</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={coordsLngDraft}
                          onChange={(e) => setCoordsLngDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') { e.preventDefault(); saveCoordinates(); }
                            else if (e.key === 'Escape') { e.preventDefault(); setEditingCoords(false); }
                          }}
                          disabled={savingCoords}
                          placeholder="-97.925779"
                          className={`text-sm px-2 py-1 rounded border w-32 bg-white dark:bg-gray-600 dark:border-gray-500 dark:text-white focus:ring-2 focus:ring-blue-500 outline-none ${coordsError ? 'border-red-400' : 'border-gray-300'}`}
                        />
                      </label>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={saveCoordinates}
                          disabled={savingCoords}
                          className="px-2 py-1 text-xs font-medium bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1"
                        >
                          <Check className="w-3 h-3" />
                          {savingCoords ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          type="button"
                          onClick={() => { setEditingCoords(false); setCoordsError(null); }}
                          disabled={savingCoords}
                          className="px-2 py-1 text-xs rounded text-gray-600 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50 inline-flex items-center gap-1"
                        >
                          <X className="w-3 h-3" />
                          Cancel
                        </button>
                      </div>
                    </div>
                    {coordsError ? (
                      <p className="text-xs text-red-600 dark:text-red-400">{coordsError}</p>
                    ) : (
                      <p className="text-xs text-gray-500 dark:text-gray-400">Leave both blank to clear the coordinates.</p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-medium text-gray-900 dark:text-white">
                        {hasCoordinates
                          ? `${coordsLat.toFixed(6)}, ${coordsLng.toFixed(6)}`
                          : 'No Coordinates'}
                      </p>
                      <button
                        type="button"
                        onClick={enterCoordsEdit}
                        disabled={savingCoords}
                        className="flex-shrink-0 w-6 h-6 flex items-center justify-center rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 dark:hover:text-gray-200 dark:hover:bg-gray-700/50 transition-colors disabled:opacity-50"
                        title="Edit coordinates"
                        aria-label="Edit coordinates"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                      {hasCoordinates && (
                        <button
                          type="button"
                          onClick={clearCoordinates}
                          disabled={savingCoords}
                          className="flex-shrink-0 w-6 h-6 flex items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-400 dark:hover:bg-red-900/30 transition-colors disabled:opacity-50"
                          title="Clear coordinates"
                          aria-label="Clear coordinates"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    {coordsError && (
                      <p className="text-xs text-red-600 dark:text-red-400">{coordsError}</p>
                    )}
                  </div>
                )}
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Region / County</p>
                <InlineEditField
                  value={facility.county ?? null}
                  type="text"
                  emptyPlaceholder="Not available"
                  ariaLabel="county"
                  displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                  onSave={(next) => updateFacilityField('county', (next as string | null) || null)}
                />
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">State</p>
                <select
                  value={facility.state_code ?? ''}
                  onChange={(e) => updateFacilityField('state_code', e.target.value || null)}
                  className="w-full text-sm font-medium text-gray-900 dark:text-white bg-white dark:bg-gray-600 border border-gray-300 dark:border-gray-500 rounded px-2 py-2 sm:py-1 min-h-[44px] sm:min-h-0 focus:ring-2 focus:ring-blue-500 outline-none"
                  aria-label="State"
                >
                  <option value="">— None —</option>
                  {US_STATES.map((s) => (
                    <option key={s.code} value={s.code}>{s.code} — {s.name}</option>
                  ))}
                </select>
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">{facilityIdLabel.long}</p>
                <InlineEditField
                  value={facility.camino_facility_id ?? null}
                  type="text"
                  emptyPlaceholder="Not available"
                  ariaLabel={facilityIdLabel.long}
                  displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                  onSave={(next) => updateFacilityField('camino_facility_id', (next as string | null) || null)}
                />
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Startup / First Production Date</p>
                {/* Editing here used to be disabled because it skipped the
                    spcc_due_date auto-calc that handleSaveIpDate runs. Now
                    the onSave hooks into saveFirstProdDate, which is the
                    same logic factored out — both surfaces stay in sync. */}
                <InlineEditField
                  value={facility.first_prod_date ?? null}
                  type="date"
                  emptyPlaceholder="Not available"
                  ariaLabel="first production date"
                  displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                  onSave={(next) => saveFirstProdDate(typeof next === 'string' && next ? next : null)}
                />
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Permitted Oil</p>
                <InlineEditField
                  value={facility.estimated_oil_per_day ?? null}
                  type="number"
                  suffix="bbl/day"
                  emptyPlaceholder="Not available"
                  ariaLabel="permitted oil"
                  displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                  onSave={(next) =>
                    updateFacilityField(
                      'estimated_oil_per_day',
                      next === null || next === '' ? null : Number(next)
                    )
                  }
                />
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Well Count</p>
                <p className="mt-1 text-sm font-medium text-gray-900 dark:text-white">{wells.length}</p>
              </div>
              <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4 md:col-span-2">
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Address</p>
                <InlineEditField
                  value={facility.address ?? null}
                  type="text"
                  emptyPlaceholder="No address available"
                  ariaLabel="address"
                  displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                  onSave={(next) => updateFacilityField('address', (next as string | null) || null)}
                />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <div className="flex items-center justify-between gap-4 mb-4">
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Well Numbers</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                  Wells and API identifiers associated with this facility. Drag a row by its handle to renumber.
                </p>
              </div>
              <span className="px-2.5 py-1 rounded-full bg-blue-50 dark:bg-blue-900/20 text-xs font-medium text-blue-700 dark:text-blue-300 whitespace-nowrap flex-shrink-0">
                {wells.length} listed
              </span>
            </div>

            <div className="space-y-3">
              {(() => {
                // Filled slots only by default. The "+ Add Well" button below
                // reveals the next empty slot when the user explicitly asks
                // for it (revealedExtraWell), so a freshly-loaded facility
                // doesn't show empty placeholders.
                const filledNums: number[] = [];
                for (const n of WELL_NUMBERS) {
                  const name = facility[`well_name_${n}` as keyof Facility];
                  const api = facility[`well_api_${n}` as keyof Facility];
                  if (name || api) filledNums.push(n);
                }
                const slots = [...filledNums];
                if (
                  revealedExtraWell !== null &&
                  !filledNums.includes(revealedExtraWell)
                ) {
                  slots.push(revealedExtraWell);
                  slots.sort((a, b) => a - b);
                }
                return slots;
              })().map((num) => {
                const wellName = facility[`well_name_${num}` as keyof Facility] as string | null | undefined;
                const wellApi = facility[`well_api_${num}` as keyof Facility] as string | null | undefined;
                const hasAny = !!wellName || !!wellApi;
                const isDragging = draggedWellSlot === num;
                const isDropTarget = dragOverWellSlot === num && draggedWellSlot !== null && draggedWellSlot !== num;
                return (
                  <div
                    key={num}
                    draggable={hasAny && !reorderingWells}
                    onDragStart={(e) => {
                      if (!hasAny) return;
                      setDraggedWellSlot(num);
                      // dataTransfer is required for Firefox to start a drag.
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', String(num));
                    }}
                    onDragOver={(e) => {
                      if (draggedWellSlot === null || !hasAny) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverWellSlot !== num) setDragOverWellSlot(num);
                    }}
                    onDragLeave={() => {
                      if (dragOverWellSlot === num) setDragOverWellSlot(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggedWellSlot !== null && draggedWellSlot !== num) {
                        void reorderWells(draggedWellSlot, num);
                      } else {
                        setDraggedWellSlot(null);
                        setDragOverWellSlot(null);
                      }
                    }}
                    onDragEnd={() => {
                      setDraggedWellSlot(null);
                      setDragOverWellSlot(null);
                    }}
                    className={`rounded-lg border p-4 transition-all ${
                      hasAny
                        ? 'border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/40'
                        : 'border-dashed border-gray-300 dark:border-gray-600 bg-gray-50/50 dark:bg-gray-700/20'
                    } ${isDragging ? 'opacity-40' : ''} ${
                      isDropTarget ? 'ring-2 ring-blue-400 dark:ring-blue-500 border-blue-400 dark:border-blue-500' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Well {num}</p>
                      {hasAny && (
                        <span
                          title="Drag to reorder wells"
                          className={`flex items-center text-gray-400 dark:text-gray-500 ${
                            reorderingWells ? 'cursor-wait opacity-50' : 'cursor-grab active:cursor-grabbing'
                          }`}
                        >
                          <GripVertical className="w-4 h-4" />
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <p className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-0.5">Name</p>
                        <InlineEditField
                          value={wellName ?? null}
                          type="text"
                          emptyPlaceholder="Not set"
                          ariaLabel={`Well ${num} name`}
                          displayClassName="text-sm font-semibold text-gray-900 dark:text-white"
                          onSave={async (next) => {
                            await updateFacilityField(
                              `well_name_${num}` as keyof Facility,
                              ((next as string | null) || null) as any
                            );
                            // Once the slot has any data, it's now "filled" —
                            // collapse the reveal flag so the next "Add Well"
                            // click goes to the next empty slot rather than
                            // the one we just filled.
                            if (revealedExtraWell === num) setRevealedExtraWell(null);
                          }}
                        />
                      </div>
                      <div>
                        <p className="text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-0.5">API</p>
                        <InlineEditField
                          value={wellApi ?? null}
                          type="text"
                          emptyPlaceholder="Not set"
                          ariaLabel={`Well ${num} API`}
                          displayClassName="text-sm text-gray-700 dark:text-gray-200 font-mono break-all"
                          onSave={async (next) => {
                            await updateFacilityField(
                              `well_api_${num}` as keyof Facility,
                              ((next as string | null) || null) as any
                            );
                            if (revealedExtraWell === num) setRevealedExtraWell(null);
                          }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
              {(() => {
                // Compute the next empty slot for the "+ Add Well" button.
                let nextEmpty: number | null = null;
                for (const n of WELL_NUMBERS) {
                  const name = facility[`well_name_${n}` as keyof Facility];
                  const api = facility[`well_api_${n}` as keyof Facility];
                  if (!name && !api) {
                    nextEmpty = n;
                    break;
                  }
                }
                const cap = WELL_NUMBERS[WELL_NUMBERS.length - 1];
                if (nextEmpty === null) {
                  return (
                    <p className="text-xs text-gray-500 dark:text-gray-400 text-center pt-1">
                      All {cap} well slots are filled.
                    </p>
                  );
                }
                if (revealedExtraWell !== null) return null; // button hidden while editing the new slot
                return (
                  <button
                    type="button"
                    onClick={() => setRevealedExtraWell(nextEmpty)}
                    className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-dashed border-gray-300 dark:border-gray-600 text-sm font-medium text-blue-600 dark:text-blue-400 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
                  >
                    <Plus className="w-4 h-4" />
                    Add Well {nextEmpty}
                  </button>
                );
              })()}
            </div>
          </div>

          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <button
              onClick={() => setShowExtendedDetails(!showExtendedDetails)}
              className="w-full flex items-center justify-between gap-3 text-left"
            >
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Additional Details</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                  Supplemental facility metadata, free-text notes.
                </p>
              </div>
              {showExtendedDetails ? (
                <ChevronUp className="w-5 h-5 text-gray-500 dark:text-gray-400" />
              ) : (
                <ChevronDown className="w-5 h-5 text-gray-500 dark:text-gray-400" />
              )}
            </button>

            {showExtendedDetails && (
              <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Matched Name</p>
                  <InlineEditField
                    value={facility.matched_facility_name ?? null}
                    type="text"
                    emptyPlaceholder="Not set"
                    ariaLabel="matched facility name"
                    displayClassName="text-sm font-medium text-gray-900 dark:text-white"
                    onSave={(next) => updateFacilityField('matched_facility_name', (next as string | null) || null)}
                  />
                </div>
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Combined API</p>
                  <InlineEditField
                    value={facility.api_numbers_combined ?? null}
                    type="text"
                    emptyPlaceholder="Not set"
                    ariaLabel="combined API numbers"
                    displayClassName="text-sm font-medium text-gray-900 dark:text-white font-mono break-all"
                    onSave={(next) => updateFacilityField('api_numbers_combined', (next as string | null) || null)}
                  />
                </div>
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Field Visit Date</p>
                  {/* Read-only here — the SPCC Plan tab's Field Visit input
                      does extra work (auto-toggles Photos Taken). Edit there. */}
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {facility.field_visit_date ? formatDate(facility.field_visit_date) : 'Not set'}
                  </p>
                </div>
                {facility.historical_name && (
                  <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                    <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Historical Name</p>
                    <p className="mt-1 text-sm font-medium text-gray-900 dark:text-white italic">{facility.historical_name}</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Prior name preserved by data import (read-only).</p>
                  </div>
                )}
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4 md:col-span-2">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Notes</p>
                    <GateCodeField
                      hasGateLock={Boolean(facility.has_gate_lock)}
                      gateCode={facility.gate_code}
                      onChange={handleGateCodeChange}
                      size="compact"
                    />
                  </div>
                  <InlineEditField
                    value={facility.notes ?? null}
                    type="textarea"
                    rows={4}
                    placeholder="Free-text notes about this facility…"
                    emptyPlaceholder="No notes yet"
                    ariaLabel="notes"
                    displayClassName="text-sm font-medium text-gray-900 dark:text-white whitespace-pre-wrap"
                    onSave={(next) => updateFacilityField('notes', (next as string | null) || null)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="space-y-6">
          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-lg bg-blue-50 dark:bg-blue-900/20 flex items-center justify-center">
                <Shield className="w-5 h-5 text-blue-600 dark:text-blue-300" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Regulations</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400">Applicable compliance records for this facility.</p>
              </div>
            </div>

            <div className="space-y-3">
              {derivedRegulations.map((regulation) => (
                <div
                  key={regulation.name}
                  className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/40 p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-gray-900 dark:text-white">{regulation.name}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">{regulation.notes}</p>
                    </div>
                    <span className="px-2 py-1 rounded-full bg-blue-50 dark:bg-blue-900/20 text-xs font-medium text-blue-700 dark:text-blue-300 whitespace-nowrap">
                      {regulation.status}
                    </span>
                  </div>
                  <div className="mt-3 flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                    <CalendarDays className="w-4 h-4" />
                    <span>
                      Effective Date:{' '}
                      {regulation.effectiveDate ? formatDate(regulation.effectiveDate) : 'Not available'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Facility Comments — simplified feed.
              The previous layout had a "Latest comment" preview that
              toggled the full thread, plus a header description, plus
              "Stamped with your name + date" helper text — all of which
              duplicated information when there was only one comment.
              This version is a single compact feed: header → add box →
              chronological list (newest first). No preview, no toggle,
              no duplicate "latest" card. */}
          <div ref={commentsSectionRef} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm scroll-mt-4">
            <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
              <div className="flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-gray-500 dark:text-gray-400 flex-shrink-0" />
                <h3 className="text-base font-semibold text-gray-900 dark:text-white">Comments</h3>
                {commentCount > 0 && (
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    · {commentCount}
                  </span>
                )}
              </div>
              <GateCodeField
                hasGateLock={Boolean(facility.has_gate_lock)}
                gateCode={facility.gate_code}
                onChange={handleGateCodeChange}
                size="compact"
              />
            </div>

            {/* Compose box — tight, no helper-text fluff. The Add button is
                disabled until there's content; on submit the field clears
                and the new comment appears at the top of the list. */}
            <div className="flex flex-col gap-2">
              <textarea
                value={newComment}
                onChange={(event) => setNewComment(event.target.value)}
                placeholder="Leave a comment for your team…"
                rows={2}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-y"
              />
              <div className="flex items-center justify-end">
                <button
                  type="button"
                  onClick={handleAddComment}
                  disabled={!newComment.trim() || submittingComment}
                  className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {submittingComment ? 'Posting…' : 'Comment'}
                </button>
              </div>
              {commentError && (
                <p className="text-xs text-red-600 dark:text-red-400 break-words">
                  {commentError}
                </p>
              )}
            </div>

            {/* Chronological list — newest first, no expand/collapse.
                Empty state is just italic placeholder text (no big
                dashed box). Each comment is a borderless row separated
                by a hairline divider so the list reads as a feed. */}
            <div className="mt-4">
              {commentsLoading ? (
                <p className="text-sm text-gray-500 dark:text-gray-400 italic">
                  Loading comments…
                </p>
              ) : facilityComments.length === 0 ? (
                <p className="text-sm text-gray-500 dark:text-gray-400 italic">
                  No comments yet. Be the first to leave a note.
                </p>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                  {facilityComments.map((comment) => {
                    const isEditing = editingCommentId === comment.id;
                    const isOwner = comment.user_id === myUserId;
                    const isResolved = !!comment.resolved_at;
                    // The author or an agency owner may check a comment off.
                    const canResolve = isOwner || isAgencyAdmin;
                    return (
                      <li key={comment.id} className="group py-3 first:pt-0 last:pb-0">
                        <div className="flex items-start">
                          {/* Checklist circle — collapses to zero width (no left
                              gap) until you hover the row; solid green once done.
                              Touch devices can't hover, so there it stays
                              visible. Non-resolvers still see the green check
                              (read-only) so the status is visible to all. */}
                          {!isEditing && (canResolve || isResolved) && (
                            <button
                              type="button"
                              onClick={() => canResolve && handleToggleCommentResolved(comment)}
                              disabled={!canResolve || togglingCommentId === comment.id}
                              className={`mt-0.5 flex-shrink-0 h-5 rounded-full border flex items-center justify-center overflow-hidden transition-all duration-150 ${
                                isResolved
                                  ? 'w-5 mr-3 opacity-100 bg-green-500 border-green-500 text-white'
                                  : 'border-gray-300 dark:border-gray-600 text-gray-300 dark:text-gray-600 hover:border-green-500 hover:text-green-500 w-0 mr-0 opacity-0 group-hover:w-5 group-hover:mr-3 group-hover:opacity-100 focus:w-5 focus:mr-3 focus:opacity-100 [@media(hover:none)]:w-5 [@media(hover:none)]:mr-3 [@media(hover:none)]:opacity-100'
                              } ${canResolve ? 'cursor-pointer' : 'cursor-default'} disabled:cursor-wait`}
                              title={
                                !canResolve
                                  ? 'Completed'
                                  : isResolved
                                    ? 'Mark as not completed'
                                    : 'Mark as completed'
                              }
                              aria-label={isResolved ? 'Mark as not completed' : 'Mark as completed'}
                            >
                              <Check className="w-3 h-3" strokeWidth={3} />
                            </button>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-2 text-xs">
                              <span className={`font-semibold ${isResolved ? 'text-gray-500 dark:text-gray-500' : 'text-gray-900 dark:text-white'}`}>
                                {comment.author_name}
                              </span>
                              <span className="text-gray-400 dark:text-gray-500">
                                {formatCommentTimestamp(comment.created_at)}
                                {comment.updated_at !== comment.created_at ? ' (edited)' : ''}
                              </span>
                            </div>

                            {isEditing ? (
                              <div className="mt-2 space-y-2">
                                <textarea
                                  value={editingCommentBody}
                                  onChange={(event) => setEditingCommentBody(event.target.value)}
                                  rows={3}
                                  className="w-full rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700/40 px-3 py-2 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 resize-y"
                                />
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleSaveCommentEdit(comment.id)}
                                    disabled={!editingCommentBody.trim() || submittingComment}
                                    className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingCommentId(null);
                                      setEditingCommentBody('');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md border border-gray-200 dark:border-gray-600 px-2.5 py-1 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <p className={`mt-1 text-sm whitespace-pre-wrap break-words ${
                                  isResolved
                                    ? 'line-through text-gray-400 dark:text-gray-500'
                                    : 'text-gray-700 dark:text-gray-300'
                                }`}>
                                  {comment.body}
                                </p>
                                {isResolved && (
                                  <p className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-green-600 dark:text-green-400">
                                    <Check className="w-3 h-3" strokeWidth={3} />
                                    Completed {formatCommentTimestamp(comment.resolved_at!)}
                                    {comment.resolved_by_name ? ` · ${comment.resolved_by_name}` : ''}
                                  </p>
                                )}
                              </>
                            )}
                          </div>

                          {isOwner && !isEditing && (
                            <div className="flex items-center gap-0.5 flex-shrink-0 ml-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingCommentId(comment.id);
                                  setEditingCommentBody(comment.body);
                                }}
                                className="rounded p-1 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                                title="Edit comment"
                                aria-label="Edit comment"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteComment(comment.id)}
                                className="rounded p-1 text-gray-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                                title="Delete comment"
                                aria-label="Delete comment"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* LDAR Site Plan lives in its own top-level tab now — see the
              'ldar' tab in tabItems and renderLDARTab(). Previously rendered
              inline here; removed 2026-05-21 to avoid duplicate UI. */}

          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-lg bg-blue-50 dark:bg-blue-900/20 flex items-center justify-center">
                <Files className="w-5 h-5 text-blue-600 dark:text-blue-300" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Documents</h3>
                <p className="text-sm text-gray-500 dark:text-gray-400">Attached compliance files and plan references.</p>
              </div>
            </div>

            {facilityDocuments.length > 0 ? (
              <div className="space-y-3">
                {facilityDocuments.map((document) => (
                  <a
                    key={document.url}
                    href={document.url}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-start gap-3 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/40 p-4 hover:border-blue-400 dark:hover:border-blue-500 transition-colors"
                  >
                    <div className="w-10 h-10 rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 flex items-center justify-center flex-shrink-0">
                      <FileText className="w-5 h-5 text-blue-600 dark:text-blue-300" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-gray-900 dark:text-white">{document.name}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                        {document.uploadedAt ? `Effective ${formatDate(document.uploadedAt)}` : 'Linked document'}
                      </p>
                    </div>
                    <LinkIcon className="w-4 h-4 text-gray-400 mt-1" />
                  </a>
                ))}
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-gray-300 dark:border-gray-600 p-6 text-center">
                <Files className="w-10 h-10 text-gray-400 dark:text-gray-500 mx-auto mb-3" />
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">No facility documents uploaded</p>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                  Upload SPCC plans or supporting files to populate this panel.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  const renderSPCCPlanTab = () => {
    const statusConfig = {
      valid: { label: 'Valid', color: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300', icon: CheckCircle },
      expiring: { label: 'Expiring Soon', color: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300', icon: Clock },
      expired: { label: 'Expired', color: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300', icon: AlertTriangle },
      no_plan: { label: 'No Plan', color: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300', icon: FileText },
      no_ip_date: { label: 'IP Date Required', color: 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300', icon: AlertTriangle },
    };
    const statusKey = spccStatus.status as keyof typeof statusConfig;
    const config = statusConfig[statusKey] || statusConfig.no_plan;
    const workflowConfig = workflowStatus ? getSPCCWorkflowBadgeConfig(workflowStatus) : null;
    const autoWorkflowStatus = getAutoWorkflowStatus(facility);
    const showOverrideIndicator = workflowOverridden && workflowStatus !== (autoWorkflowStatus ?? '');
    const StatusIcon = config.icon;

    return (
      <div className="space-y-6">
        {/* Site-visit checklist first: when a tech opens this tab standing at
            the facility, the thing they need is the list, not the paperwork. */}
        <SiteVisitChecklist facility={facility} onChange={onInspectionCompleted} />

        {/* Prominent shortcut to the full SPCC Plan Detail Modal. The header
            badge already opens it, but it's small and easy to miss when the
            user is focused on the tab content. This button is the one
            obvious affordance for "go deeper" once you've landed on this
            tab. Only rendered when the parent wired up onViewSPCCPlan. */}
        {onViewSPCCPlan && (
          <button
            type="button"
            onClick={onViewSPCCPlan}
            className="w-full flex items-center justify-between gap-3 px-5 py-4 rounded-xl border border-blue-200 bg-blue-50 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-900/30 dark:hover:bg-blue-900/50 transition-colors group"
            title="Open the full SPCC Plan Details modal (per-berm plans, well coverage, recertification)"
          >
            <span className="flex items-center gap-3 min-w-0">
              <span className="w-10 h-10 rounded-lg flex items-center justify-center bg-blue-600 text-white flex-shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </span>
              <span className="text-left min-w-0">
                <span className="block text-sm font-semibold text-blue-900 dark:text-blue-100">
                  Open SPCC Plan Details
                </span>
                <span className="block text-xs text-blue-700/80 dark:text-blue-300/80 truncate">
                  Per-berm plans, well coverage, photos, recertification
                </span>
              </span>
            </span>
            <span className="flex items-center gap-1.5 text-sm font-semibold text-blue-700 dark:text-blue-300 flex-shrink-0 whitespace-nowrap">
              Show Details
              <ExternalLink className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
            </span>
          </button>
        )}

        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-4">
            <div className={`w-12 h-12 rounded-xl flex items-center justify-center ${config.color}`}>
              <StatusIcon className="w-6 h-6" />
            </div>
            <div className="flex-1">
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white">SPCC Plan Status</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400">{spccStatus.message}</p>
            </div>
            <span className={`px-3 py-1.5 rounded-full text-sm font-medium ${config.color}`}>
              {config.label}
            </span>
          </div>

          <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-700/40">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div>
                <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Workflow Status</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {workflowConfig ? (
                    <span className={`px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap ${workflowConfig.colorClass} dark:bg-transparent ${workflowConfig.darkColorClass}`}>
                      {workflowConfig.label}
                    </span>
                  ) : (
                    <span className="text-sm text-gray-500 dark:text-gray-400">Not set</span>
                  )}
                  {showOverrideIndicator && (
                    <button
                      type="button"
                      onClick={handleResetWorkflowStatus}
                      disabled={savingWorkflow}
                      title={`Manually overridden. Auto status: ${autoWorkflowStatus ? getSPCCWorkflowBadgeConfig(autoWorkflowStatus).label : 'None'}. Click to reset.`}
                      className="group relative inline-flex items-center gap-1 text-amber-500 hover:text-amber-600 dark:text-amber-400 dark:hover:text-amber-300 disabled:opacity-50 transition-colors"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
                        <line x1="12" y1="9" x2="12" y2="13"/>
                        <line x1="12" y1="17" x2="12.01" y2="17"/>
                      </svg>
                      <span className="text-xs opacity-70">overridden</span>
                      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover:block w-max max-w-xs rounded bg-gray-900 dark:bg-gray-700 px-2.5 py-1.5 text-xs text-white shadow-lg z-50">
                        Auto would set: <strong>{autoWorkflowStatus ? getSPCCWorkflowBadgeConfig(autoWorkflowStatus).label : 'None'}</strong><br/>
                        <span className="text-gray-300">Click to reset to auto</span>
                      </span>
                    </button>
                  )}
                  <span className="text-xs text-gray-400 dark:text-gray-500">Auto-updates from field data. Recertification still tracks PE stamp date.</span>
                </div>
              </div>
              <select
                value={workflowStatus}
                onChange={(e) => handleSaveWorkflowStatus(e.target.value)}
                disabled={savingWorkflow}
                className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-white disabled:opacity-60"
              >
                <option value="">Workflow Status - None</option>
                <option value="awaiting_pe_stamp">Awaiting PE Stamp (manual)</option>
                <option value="site_visited">Site Visited</option>
                <option value="pe_stamped">PE Stamped</option>
                <option value="completed_uploaded">Completed / Uploaded</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <Calendar className="w-3.5 h-3.5" />
                Initial Production
              </p>
              {editingIpDate ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="mm/dd/yy"
                    value={ipDateValue}
                    onChange={(e) => setIpDateValue(e.target.value)}
                    className={`text-sm px-2 py-1 rounded border w-28 dark:bg-gray-600 dark:border-gray-500 dark:text-white ${ipDateValue && !parseDateInput(ipDateValue) ? 'border-red-400' : ''}`}
                    autoFocus
                  />
                  <button
                    onClick={handleSaveIpDate}
                    disabled={savingDate || (!!ipDateValue && !parseDateInput(ipDateValue))}
                    className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => { setEditingIpDate(false); setIpDateValue(facility.first_prod_date ? formatDate(facility.first_prod_date) : ''); }}
                    className="px-2 py-1 text-xs rounded bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-600 dark:hover:bg-gray-500 dark:text-gray-200"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className={`text-base font-medium ${facility.first_prod_date ? 'text-gray-900 dark:text-white' : 'text-gray-400 italic'}`}>
                    {facility.first_prod_date ? formatDate(facility.first_prod_date) : 'Not set'}
                  </p>
                  <button
                    onClick={() => setEditingIpDate(true)}
                    className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                    title="Edit IP date"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <ShieldCheck className="w-3.5 h-3.5" />
                PE Stamp Date
              </p>
              {editingPeDate ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="mm/dd/yy"
                    value={peDateValue}
                    onChange={(e) => setPeDateValue(e.target.value)}
                    className={`text-sm px-2 py-1 rounded border w-28 dark:bg-gray-600 dark:border-gray-500 dark:text-white ${peDateValue && !parseDateInput(peDateValue) ? 'border-red-400' : ''}`}
                    autoFocus
                  />
                  <button
                    onClick={handleSavePeDate}
                    disabled={savingDate || (!!peDateValue && !parseDateInput(peDateValue))}
                    className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => { setEditingPeDate(false); setPeDateValue(facility.spcc_pe_stamp_date ? formatDate(facility.spcc_pe_stamp_date) : ''); }}
                    className="px-2 py-1 text-xs rounded bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-600 dark:hover:bg-gray-500 dark:text-gray-200"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className={`text-base font-medium ${facility.spcc_pe_stamp_date ? 'text-gray-900 dark:text-white' : 'text-gray-400 italic'}`}>
                    {facility.spcc_pe_stamp_date ? formatDate(facility.spcc_pe_stamp_date) : 'Not set'}
                  </p>
                  <button
                    onClick={() => setEditingPeDate(true)}
                    className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                    title="Edit PE stamp date"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <Clock className="w-3.5 h-3.5" />
                5-Year Recertification
              </p>
              <p className="text-base font-medium text-gray-900 dark:text-white">
                {spccStatus.recertificationDate ? spccStatus.recertificationDate.toLocaleDateString('en-US') : 'N/A'}
              </p>
              {spccStatus.recertificationDate && spccStatus.daysUntilDue !== null && (
                <p className={`text-sm mt-1 ${spccStatus.daysUntilDue < 0 ? 'text-red-600 dark:text-red-400' : spccStatus.daysUntilDue <= 90 ? 'text-amber-600 dark:text-amber-400' : 'text-gray-500 dark:text-gray-400'}`}>
                  {spccStatus.daysUntilDue > 0 ? `${formatDayCount(spccStatus.daysUntilDue)} remaining` : `${formatDayCount(spccStatus.daysUntilDue)} overdue`}
                </p>
              )}
            </div>

            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <Droplets className="w-3.5 h-3.5" />
                Permitted Oil
              </p>
              {editingOil ? (
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    value={oilValue}
                    onChange={(e) => setOilValue(e.target.value)}
                    className="text-sm px-2 py-1 rounded border w-20 dark:bg-gray-600 dark:border-gray-500 dark:text-white"
                    autoFocus
                  />
                  <button onClick={handleSaveOil} className="px-2 py-1 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded">Save</button>
                  <button onClick={() => { setEditingOil(false); setOilValue(facility.estimated_oil_per_day?.toString() || ''); }} className="px-2 py-1 text-xs rounded bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-600 dark:hover:bg-gray-500 dark:text-gray-200">Cancel</button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className="text-base font-medium text-gray-900 dark:text-white">
                    {facility.estimated_oil_per_day ? `${facility.estimated_oil_per_day} bbl/day` : 'Not set'}
                  </p>
                  <button
                    onClick={() => setEditingOil(true)}
                    className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <CalendarDays className="w-3.5 h-3.5" />
                Field Visit
              </p>
              {editingVisitDate ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="mm/dd/yy"
                    value={visitDateValue}
                    onChange={(e) => setVisitDateValue(e.target.value)}
                    className="text-sm px-2 py-1 rounded border w-28 dark:bg-gray-600 dark:border-gray-500 dark:text-white"
                    autoFocus
                  />
                  <button onClick={handleSaveVisitDate} className="px-2 py-1 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded">Save</button>
                  <button onClick={() => { setEditingVisitDate(false); setVisitDateValue(facility.field_visit_date ? formatDate(facility.field_visit_date) : ''); }} className="px-2 py-1 text-xs rounded bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-600 dark:hover:bg-gray-500 dark:text-gray-200">Cancel</button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className="text-base font-medium text-gray-900 dark:text-white">
                    {facility.field_visit_date ? formatDate(facility.field_visit_date) : 'Not set'}
                  </p>
                  <button
                    onClick={() => setEditingVisitDate(true)}
                    className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
              <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5 mb-2">
                <Camera className="w-3.5 h-3.5" />
                Photos Taken
              </p>
              <div className="flex items-center gap-2 flex-wrap">
                <PhotosTakenStatusBadge facility={facility} variant="full" />
                {/* The flat-toggle is only meaningful when the facility has
                    a single berm. With 2+ berms there's no single boolean to
                    flip — the user has to set per-berm photos in the SPCC
                    Plan modal. We hide the toggle then and let the badge
                    above carry the message. */}
                {(facility.berms_total_count ?? 0) <= 1 && (
                  <button
                    onClick={togglePhotosTaken}
                    className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                    title={facility.photos_taken ? 'Change to No' : 'Change to Yes'}
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-600">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5" />
                      Time Taken
                    </p>
                    <p className="text-sm font-medium text-gray-900 dark:text-white mt-1">
                      {latestVisitAt || facility.field_visit_time
                        ? new Date(latestVisitAt || `2000-01-01T${facility.field_visit_time}`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
                        : 'Not set'}
                    </p>
                  </div>
                  {!editingVisitTime && (
                    <button
                      onClick={() => setEditingVisitTime(true)}
                      className="w-8 h-8 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-400"
                      title="Edit Photos Taken time"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                {editingVisitTime && (
                  <div className="flex items-center gap-2 mt-2">
                    <input
                      type="text"
                      placeholder="h:mm am"
                      value={visitTimeValue}
                      onChange={(e) => setVisitTimeValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSaveVisitTime();
                        }
                      }}
                      className={`text-sm px-2 py-1 rounded border w-28 dark:bg-gray-600 dark:border-gray-500 dark:text-white ${
                        visitTimeValue && !parseVisitTimeInput(visitTimeValue) ? 'border-red-400' : ''
                      }`}
                      autoFocus
                    />
                    <button onClick={handleSaveVisitTime} disabled={savingDate || !parseVisitTimeInput(visitTimeValue)} className="px-2 py-1 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded disabled:opacity-50">Save</button>
                    <button onClick={() => { setEditingVisitTime(false); setVisitTimeValue(formatVisitTimeDisplay(facility.field_visit_time)); }} className="px-2 py-1 text-xs rounded bg-gray-200 hover:bg-gray-300 text-gray-700 dark:bg-gray-600 dark:hover:bg-gray-500 dark:text-gray-200">Cancel</button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {isRecertificationActive(facility) && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-700/40 bg-amber-50/40 dark:bg-amber-900/10 p-5 shadow-sm">
            <div className="flex items-start justify-between gap-4 mb-3">
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white">SPCC Recertification Review</h3>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                  Roll-up across all berms on this facility. Record per-berm decisions inside the SPCC Plan modal.
                </p>
              </div>
            </div>
            <RecertificationStatusField kind="facility" facility={facility} mode="full" onSaved={bumpFacilityRender} />
          </div>
        )}

        {(facility.initial_inspection_completed || facility.company_signature_date || facility.recertified_date) && (
          <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Compliance Records</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {facility.initial_inspection_completed && (
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Initial Inspection</p>
                  <p className="text-sm font-medium mt-1 text-gray-900 dark:text-white">{formatDate(facility.initial_inspection_completed)}</p>
                </div>
              )}
              {facility.company_signature_date && (
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Company Signature</p>
                  <p className="text-sm font-medium mt-1 text-gray-900 dark:text-white">{formatDate(facility.company_signature_date)}</p>
                </div>
              )}
              {facility.recertified_date && (
                <div className="rounded-lg bg-gray-50 dark:bg-gray-700/60 p-4">
                  <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Recertified</p>
                  <p className="text-sm font-medium mt-1 text-gray-900 dark:text-white">{formatDate(facility.recertified_date)}</p>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Plan Document</h3>
            {onViewSPCCPlan && bermPlans.length > 0 && (
              <button
                onClick={onViewSPCCPlan}
                className="text-xs px-3 py-1.5 rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                title="Open the SPCC Plan detail modal to manage berms, wells, and the recertification workflow"
              >
                Open SPCC Plan detail →
              </button>
            )}
          </div>

          {bermPlansLoading ? (
            <div className="text-center py-8 text-sm text-gray-500 dark:text-gray-400">
              Loading SPCC plans…
            </div>
          ) : bermPlansError ? (
            <div className="text-center py-8 text-sm text-red-600 dark:text-red-400">
              {bermPlansError}
            </div>
          ) : bermPlans.length === 0 ? (
            <div className="text-center py-8 border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-lg space-y-3">
              <FileText className="w-10 h-10 text-gray-400 dark:text-gray-500 mx-auto" />
              <p className="text-gray-500 dark:text-gray-400">No SPCC plan uploaded</p>
              <button
                onClick={handleCreateFirstBerm}
                disabled={creatingFirstBerm}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors text-sm font-medium"
              >
                {creatingFirstBerm ? 'Creating…' : 'Add SPCC Plan'}
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {bermPlans.map((plan) => (
                <BermPlanCard
                  key={plan.id}
                  plan={plan}
                  facility={facility}
                  darkMode={darkMode}
                  isOnlyBerm={bermPlans.length === 1}
                  // Multi-berm photos toggle is handled in SPCCPlanDetailModal —
                  // here we keep the single facility-level toggle in the Field
                  // Operations card above, so we hide the per-berm toggle.
                  showPhotosToggle={false}
                  onPlanChange={() => {
                    refetchBermPlans();
                    bumpFacilityRender();
                  }}
                  // Wells assignment lives in the SPCC Plan detail modal —
                  // delegate via onViewSPCCPlan if the parent wired it up.
                  onOpenWellAssignment={() => {
                    if (onViewSPCCPlan) {
                      onViewSPCCPlan();
                    } else {
                      alert('Open the SPCC Plan detail modal to reassign wells.');
                    }
                  }}
                  // Removing berms also lives in the SPCC Plan detail modal so
                  // we don't have to duplicate the well-reassignment flow here.
                  onRemove={() => {
                    if (onViewSPCCPlan) {
                      onViewSPCCPlan();
                    } else {
                      alert('Open the SPCC Plan detail modal to remove a berm.');
                    }
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  /**
   * LDAR (Leak Detection And Repair) tab. Renders the same LDARSitePlanSection
   * the SPCCPlanDetailModal embeds, plus a small header so the tab has the
   * same look-and-feel as the SPCC / Inspections / Documents tabs.
   *
   * The LDAR workflow is intentionally narrow: one boolean (completed yes/no),
   * one optional uploaded PDF. No berms, no PE stamps, no derived statuses —
   * everything else is just chrome around those two pieces of state. If the
   * workflow grows (multiple LDAR reports per facility, EPA Method 21
   * frequency tracking, etc.) this is the place to expand.
   */
  const renderLDARTab = () => (
    <div className="space-y-6">
      {canAccessLdarMode ? (
        <div className="rounded-xl border border-teal-200 bg-teal-50 dark:border-teal-800 dark:bg-teal-900/20 p-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-lg bg-teal-600 text-white flex items-center justify-center flex-shrink-0">
                <Gauge className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-teal-900 dark:text-teal-100">
                  LDAR Monitoring, Leaks & Site Plan
                </h3>
                <p className="text-xs text-teal-800/80 dark:text-teal-300/80 mt-0.5">
                  Manage OGI / AVO survey schedules, 4-stage leak repair deadlines, Delay of Repair (DOR), and site walking paths.
                </p>
              </div>
            </div>
            {accountId && (
              <button
                type="button"
                onClick={() => setShowFullLdarCommand(true)}
                className="px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold shrink-0"
              >
                Open LDAR Surveys & Leaks
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-blue-600 text-white flex items-center justify-center flex-shrink-0">
              <Gauge className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-blue-900 dark:text-blue-100">
                LDAR Site Plan
              </h3>
              <p className="text-xs text-blue-700/80 dark:text-blue-300/80 mt-0.5">
                Leak Detection And Repair tracking. Mark as completed when finished —
                uploading the site plan PDF is optional. Status appears in the
                Regulations panel on the General tab once completed.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Two-column layout on wide screens — the LDAR Site Plan and
          Observation Path sections sit side by side. When the user is
          NOT an agency owner the Observation Path section hides itself
          (renders null) and the Site Plan section spans full width
          alone, so we collapse the grid to one column to avoid leaving
          half the modal empty. */}
      <div
        className={`grid gap-6 items-start ${
          isAgencyAdmin ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
        }`}
      >
        <LDARSitePlanSection
          facility={facility}
          darkMode={darkMode}
          onChange={bumpFacilityRender}
        />

        {/* Observation Path panel — agency-owner-only, self-gates via
            useAuth() and returns null for non-owners. */}
        <LDARObservationPathSection
          facility={facility}
          darkMode={darkMode}
          onChange={bumpFacilityRender}
        />
      </div>
    </div>
  );

  const renderDocumentsTab = () => (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Uploaded Documents</h3>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
          SPCC plans and linked document records for this facility.
        </p>
      </div>

      {facilityDocuments.length > 0 ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {facilityDocuments.map((document) => (
            <a
              key={document.url}
              href={document.url}
              target="_blank"
              rel="noreferrer"
              className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 hover:border-blue-400 dark:hover:border-blue-500 transition-colors shadow-sm"
            >
              <div className="flex items-start gap-4">
                <div className="w-12 h-12 rounded-xl bg-blue-50 dark:bg-blue-900/20 flex items-center justify-center flex-shrink-0">
                  <FileText className="w-6 h-6 text-blue-600 dark:text-blue-300" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-base font-semibold text-gray-900 dark:text-white">{document.name}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Type: {document.type}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                    {document.uploadedAt ? `Effective ${formatDate(document.uploadedAt)}` : 'Date not available'}
                  </p>
                  <div className="mt-4 inline-flex items-center gap-2 text-sm font-medium text-blue-600 dark:text-blue-300">
                    <LinkIcon className="w-4 h-4" />
                    Open document
                  </div>
                </div>
              </div>
            </a>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-800/50 p-10 text-center">
          <Files className="w-12 h-12 text-gray-400 dark:text-gray-500 mx-auto mb-4" />
          <p className="text-base font-medium text-gray-800 dark:text-white">No documents uploaded yet</p>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-2">
            Upload SPCC plans and inspection reports to build this facility document library.
          </p>
        </div>
      )}
    </div>
  );

  if (viewingInspection) {
    return (
      <InspectionViewer
        inspection={viewingInspection}
        facility={facility}
        onClose={() => setViewingInspection(null)}
        onClone={handleCloneInspection}
        canClone={true}
        userId={userId}
        accountId={accountId}
      />
    );
  }

  if (showInspectionForm) {
    return createPortal(
      <InspectionForm
        facility={facility}
        userId={userId}
        teamNumber={teamNumber}
        accountId={accountId}
        clonedResponses={selectedInspection?.status === 'completed' ? selectedInspection.responses : undefined}
        initialDraft={selectedInspection?.status === 'draft' ? selectedInspection : null}
        onSaved={handleInspectionSaved}
        onClose={() => {
          setShowInspectionForm(false);
          setSelectedInspection(null);
        }}
        onInspectionCompletedWithFacility={handleInspectionCompletedWithFacility}
      />,
      document.body,
    );
  }

  const renderInspectionBadge = () => {
    if (!inspectionsLoaded) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-white/20 text-white/80 rounded-full text-xs font-medium whitespace-nowrap animate-pulse">
          <Clock className="w-3.5 h-3.5" />
          <span>Checking inspections…</span>
        </span>
      );
    }
    const inspection = getNewestCompletedInspection(inspections);
    const expiry = getFacilityInspectionExpiry(facility, inspection);

    if (expiry.status === 'valid') {
      if (isExternalCompletionCurrent(facility, inspection)) {
        return <SPCCExternalCompletionBadge completedDate={facility.spcc_inspection_date!} />;
      }
      return <SPCCInspectionBadge />;
    }

    if (expiry.status === 'expiring' && expiry.daysUntilExpiry !== null) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-amber-100 text-amber-800 rounded-full text-xs font-medium whitespace-nowrap" title={`Expires in ${expiry.daysUntilExpiry}d - Reinspection due soon`}>
          <Clock className="w-3.5 h-3.5" />
          <span>Inspection Expiring ({formatDayCount(expiry.daysUntilExpiry)})</span>
        </span>
      );
    }

    if (expiry.status === 'expired') {
      const label = facility.spcc_completion_type === 'external' ? 'External' : facility.spcc_completion_type === 'internal' ? 'Internal' : 'Inspection';
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-orange-100 text-orange-800 rounded-full text-xs font-medium whitespace-nowrap" title={`${label} completion expired - Reinspection needed`}>
          <AlertTriangle className="w-3 h-3" />
          <span>Inspection Expired</span>
        </span>
      );
    }

    if (expiry.status === 'initial_overdue' && expiry.daysUntilExpiry !== null) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-red-100 text-red-800 rounded-full text-xs font-medium whitespace-nowrap" title="Initial inspection overdue — never inspected since first production">
          <AlertTriangle className="w-3 h-3" />
          <span>Initial Inspection Overdue ({formatDayCount(Math.abs(expiry.daysUntilExpiry))})</span>
        </span>
      );
    }

    if (expiry.status === 'initial_due' && expiry.daysUntilExpiry !== null) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-amber-100 text-amber-800 rounded-full text-xs font-medium whitespace-nowrap" title="Initial inspection due soon — first inspection coming up">
          <Clock className="w-3.5 h-3.5" />
          <span>Initial Inspection Due ({formatDayCount(expiry.daysUntilExpiry)})</span>
        </span>
      );
    }

    if (expiry.status === 'initial_upcoming' && expiry.daysUntilExpiry !== null) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-1 bg-blue-50 text-blue-700 rounded-full text-xs font-medium whitespace-nowrap" title="Initial inspection comes due 1 year after first production">
          <Clock className="w-3.5 h-3.5" />
          <span>Inspection Upcoming ({formatDayCount(expiry.daysUntilExpiry)})</span>
        </span>
      );
    }

    // no_ip_date — no inspection AND no first-production date on file
    return (
      <span className="inline-flex items-center gap-1 px-2 py-1 bg-white/90 text-gray-700 rounded-full text-xs font-medium whitespace-nowrap" title="No first production date on file — can't compute inspection deadline">
        <Clock className="w-3 h-3" />
        <span>No IP Date</span>
      </span>
    );
  };

  const modalContent = (
    <div
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-0 md:p-4"
      style={{ zIndex: 999999 }}
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-800 md:rounded-lg shadow-xl w-full max-w-6xl h-full md:h-[90vh] flex flex-col overflow-hidden transition-colors duration-200"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex-shrink-0">
          <div className="bg-gradient-to-r from-blue-600 to-blue-700 text-white px-4 py-3 sm:px-5 sm:py-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  {/* Facility name. Click does TWO things at once:
                        1. Copy the full name to the OS clipboard.
                        2. Toggle truncated <-> wrapped display so the user
                           can see the full string when it would otherwise be
                           cut off (the original behavior).
                      Visual feedback: a Copy icon hints at the action on
                      hover; on click it flips to a green "Copied" pill for
                      1.5s. Mirrors the same affordance in SPCCPlanDetailModal. */}
                  <h2
                    className="text-xl sm:text-2xl font-bold max-w-full sm:max-w-xs md:max-w-sm lg:max-w-md cursor-pointer select-text inline-flex items-center gap-2 group hover:text-white/90 transition-colors"
                    title={`${facility.name}\n(click to copy)`}
                    onClick={async (e) => {
                      // Toggle the truncate class on the heading element so
                      // the full name shows even when it would otherwise be
                      // cut off.
                      // The name lives in the child span, not the h2 — the
                      // h2 is an inline-flex container and text-overflow does
                      // not apply to one, so truncation has to sit on the
                      // text element itself.
                      const el = e.currentTarget.querySelector('[data-facility-name]');
                      if (el) {
                        if (el.classList.contains('truncate')) {
                          el.classList.remove('truncate');
                          el.classList.add('whitespace-normal', 'break-words');
                        } else {
                          el.classList.add('truncate');
                          el.classList.remove('whitespace-normal', 'break-words');
                        }
                      }
                      // Write the full name to the OS clipboard. Don't await
                      // before the truncate toggle above so the visual response
                      // is immediate even if the clipboard permission prompt
                      // blocks the write.
                      try {
                        await navigator.clipboard.writeText(facility.name);
                        setNameCopied(true);
                        setTimeout(() => setNameCopied(false), 1500);
                      } catch (err) {
                        console.error('Failed to copy facility name:', err);
                      }
                    }}
                  >
                    <span data-facility-name className="min-w-0 truncate">{facility.name}</span>
                    {nameCopied ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/30 text-xs font-semibold whitespace-nowrap flex-shrink-0">
                        <Check className="w-3 h-3" />
                        Copied
                      </span>
                    ) : (
                      <Copy className="w-3.5 h-3.5 opacity-50 group-hover:opacity-100 transition-opacity flex-shrink-0" />
                    )}
                  </h2>
                  
                  {/* Interactive Facility Status selector right in the top header */}
                  {(() => {
                    const currentStatus = normalizeFacilityStatus(facility.status);
                    const pillClasses =
                      currentStatus === 'shut_in'
                        ? 'bg-amber-400/25 border-amber-300/70 text-amber-50 hover:bg-amber-400/35'
                        : currentStatus === 'sold'
                          ? 'bg-gray-100 border-gray-300 text-gray-800 hover:bg-gray-200'
                          : 'bg-emerald-500/25 border-emerald-300/60 text-white hover:bg-emerald-500/35';
                    const dotClass =
                      currentStatus === 'shut_in'
                        ? 'bg-amber-300'
                        : currentStatus === 'sold'
                          ? 'bg-gray-500'
                          : 'bg-emerald-300';
                    const chevronClass =
                      currentStatus === 'sold' ? 'text-gray-600' : 'text-white/80';

                    return (
                      <div className="relative inline-flex items-center">
                        <span
                          className={`pointer-events-none absolute left-2.5 w-2 h-2 rounded-full ${dotClass}`}
                          aria-hidden="true"
                        />
                        <select
                          aria-label="Facility status"
                          title={
                            currentStatus === 'sold' && facility.sold_at
                              ? `Facility status: Sold on ${formatDate(facility.sold_at)}`
                              : 'Change facility status'
                          }
                          value={currentStatus}
                          disabled={savingFacilityStatus}
                          onChange={(e) => handleFacilityStatusChange(e.target.value as FacilityStatus)}
                          className={`appearance-none cursor-pointer rounded-full border pl-6 pr-7 py-1 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-white/60 disabled:opacity-60 ${pillClasses}`}
                        >
                          {FACILITY_STATUS_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value} className="text-gray-900 bg-white">
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <ChevronDown
                          className={`pointer-events-none absolute right-2 w-3.5 h-3.5 ${chevronClass}`}
                          aria-hidden="true"
                        />
                      </div>
                    );
                  })()}

                  {facility.status === 'sold' && facility.sold_at && (
                    <span className="flex items-center gap-1 px-2 py-1 bg-gray-100/90 text-gray-800 rounded-full text-xs font-medium border border-gray-300 whitespace-nowrap">
                      <DollarSign className="w-3 h-3" />
                      {formatDate(facility.sold_at)}
                    </span>
                  )}

                  {onViewSPCCPlan ? (
                    <button 
                      onClick={onViewSPCCPlan}
                      className="hover:opacity-80 transition-opacity focus:outline-none focus:ring-2 focus:ring-blue-400 rounded-full"
                      title="View SPCC Plan Details"
                    >
                      <SPCCStatusBadge facility={facility} showMessage />
                    </button>
                  ) : (
                    <SPCCStatusBadge facility={facility} showMessage />
                  )}

                  <button
                    onClick={() => setActiveTab('inspections')}
                    className="hover:opacity-80 transition-opacity focus:outline-none focus:ring-2 focus:ring-blue-400 rounded-full"
                    title="View Inspections"
                  >
                    {renderInspectionBadge()}
                  </button>
                </div>
                {facilityStatusError && (
                  <p className="mt-1.5 text-xs text-red-200 bg-red-900/40 border border-red-400/40 rounded px-2.5 py-1 inline-block">
                    {facilityStatusError}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-blue-100">
                  {facility.address && (
                    <span className="inline-flex items-center gap-1.5">
                      <MapPin className="w-4 h-4" />
                      {facility.address}
                    </span>
                  )}
                  {facility.county && (
                    <span className="inline-flex items-center gap-1.5">
                      <Building2 className="w-4 h-4" />
                      {facility.county}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1.5">
                    <LocateFixed className="w-4 h-4" />
                    {wells.length} {wells.length === 1 ? 'well' : 'wells'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1 sm:gap-2">
                {onEdit && (
                  <button
                    onClick={() => {
                      // Close the detail modal first so the edit view/form is
                      // visible and not hidden behind the still-open modal.
                      onClose();
                      // Defer to next tick so React unmounts the portal before
                      // the parent opens its edit UI.
                      setTimeout(() => onEdit(), 0);
                    }}
                    className="w-10 h-10 flex items-center justify-center hover:bg-blue-800 rounded-full transition-colors"
                    title="Edit facility details"
                  >
                    <Edit2 className="w-5 h-5" />
                  </button>
                )}
                <button
                  onClick={() => setShowNavigationPopup(true)}
                  className="w-10 h-10 flex items-center justify-center hover:bg-blue-800 rounded-full transition-colors"
                  title="Navigate to this facility"
                >
                  <Navigation className="w-5 h-5" />
                </button>
                <button
                  onClick={onClose}
                  className="w-10 h-10 flex items-center justify-center hover:bg-blue-800 rounded-full transition-colors"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>
            </div>
          </div>

          <div className="bg-white/95 dark:bg-gray-900/95 backdrop-blur border-b border-gray-200 dark:border-gray-700 px-3 sm:px-5">
            <ScrollableTabStrip
              activeKey={activeTab}
              className="flex items-center gap-1 overflow-x-auto py-2 -mx-1 px-1 scrollbar-hide"
              fadeClassName="from-white dark:from-gray-900"
            >
              {tabItems.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;

                return (
                  <button
                    key={tab.id}
                    data-tab-active={isActive ? 'true' : undefined}
                    onClick={() => setActiveTab(tab.id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 sm:px-4 py-2 sm:py-2.5 text-sm font-medium transition-colors whitespace-nowrap flex-shrink-0 ${
                      isActive
                        ? 'bg-blue-600 text-white shadow-sm'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {tab.label}
                  </button>
                );
              })}
            </ScrollableTabStrip>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-gray-50 dark:bg-gray-900/40 md:rounded-b-lg">
          {activeTab === 'general' && renderGeneralTab()}
          {activeTab === 'spcc' && renderSPCCPlanTab()}
          {activeTab === 'ldar' && renderLDARTab()}
          {activeTab === 'inspections' && renderInspectionsTab()}
          {activeTab === 'documents' && renderDocumentsTab()}
          <div className="h-20 md:h-6" /> {/* Spacer for mobile bottom padding */}
        </div>
      </div>


      {showNavigationPopup && (
        hasCoordinates ? (
          <NavigationPopup
            latitude={coordsLat}
            longitude={coordsLng}
            facilityName={facility.name}
            mapPreference={settings?.map_preference ?? (createFallbackSettings(userId, accountId).map_preference)}
            includeGoogleEarth={settings?.include_google_earth ?? (createFallbackSettings(userId, accountId).include_google_earth)}
            onClose={() => setShowNavigationPopup(false)}
            onShowOnMap={
              onShowOnMap
                ? () => {
                    onShowOnMap(coordsLat, coordsLng);
                    setShowNavigationPopup(false);
                  }
                : undefined
            }
          />
        ) : (
          // Same guard SurveyMode uses: without coordinates the map handoff
          // silently 404s, so say why instead of opening it.
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowNavigationPopup(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-xl p-6 max-w-sm w-full shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">No coordinates</h3>
              <p className="text-sm text-gray-600 dark:text-gray-300 mb-4">
                “{facility.name}” doesn't have a latitude / longitude on file, so we can't open Maps. Add coordinates on the General tab to enable navigation.
              </p>
              <button onClick={() => setShowNavigationPopup(false)} className="w-full px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">Close</button>
            </div>
          </div>
        )
      )}
    </div>
  );

  return (
    <>
      {createPortal(modalContent, document.body)}
      {showNearbyAlert && nearbyFacilitiesData.length > 0 && (
        <NearbyFacilityAlert
          currentFacility={facility}
          nearbyFacilities={nearbyFacilitiesData}
          onSelectFacility={handleSelectNearbyFacility}
          onClose={() => {
            setShowNearbyAlert(false);
            setNearbyFacilitiesData([]);
          }}
        />
      )}
      {canAccessLdarMode && showFullLdarCommand && accountId && (
        <LDARFacilityDetailModal
          facility={facility}
          accountId={accountId}
          userId={userId}
          onClose={() => setShowFullLdarCommand(false)}
          onFacilityUpdated={() => {
            bumpFacilityRender();
            onInspectionCompleted?.();
          }}
          onLdarSurveyCompleted={(facId, survId) => {
            void onLdarRouteStopCompleted?.(facId, survId);
          }}
        />
      )}
    </>
  );
}
