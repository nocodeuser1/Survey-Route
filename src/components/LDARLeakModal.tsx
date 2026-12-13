import { useState, useMemo, useEffect, useRef } from 'react';
import {
  X,
  AlertTriangle,
  Wrench,
  CheckCircle2,
  Clock,
  ShieldAlert,
  MapPin,
  Flame,
  Plus,
  Camera,
  Loader2,
  Trash2,
  Search,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Link2,
  SlidersHorizontal,
  FileText,
  Gauge,
  CloudOff,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import {
  supabase,
  type Facility,
  type LDARLeak,
  type LDARLeakStatus,
  type LDARRepairAttempt,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAccount } from '../contexts/AccountContext';
import { useAuth } from '../contexts/AuthContext';
import {
  LDAR_COMPONENT_TYPES,
  LDAR_COMPONENT_SIZES,
  LDAR_GAS_STREAMS,
  LDAR_REPAIR_METHODS,
  LDAR_DOR_REASONS,
  LDAR_REGULATIONS_CATALOG,
  calculateStrictestLeakDeadlines,
  estimateLeakEmissions,
  getLeakStatusMeta,
  getTodayInAccountTimeZone,
  loadLdarShiftPrefs,
  normalizeLdarInventory,
} from '../utils/ldar';
import { formatDate } from '../utils/dateUtils';
import {
  enqueueLdarMediaUpload,
  attachRecordIdToQueuedMedia,
  removeQueuedLdarMedia,
  getLdarMediaForRecord,
  isLikelyOfflineError,
} from '../lib/ldarOfflineMedia';
import {
  enqueueLdarLeakDelete,
  enqueueLdarLeakSave,
  generateOfflineUuid,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';

interface LDARLeakModalProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: string;
  userId: string;
  defaultInspectorName?: string;
  facility?: Facility | null;
  facilities?: Facility[];
  surveyId?: string | null;
  existingLeak?: LDARLeak | null;
  initialSubFacilityName?: string | null;
  initialSection?: 'details' | 'repair' | 'confirm' | 'dor';
  onSaved: (savedLeak: LDARLeak) => void;
  onDeleted?: (leakId: string) => void;
}

export default function LDARLeakModal({
  isOpen,
  onClose,
  accountId,
  userId: _userId,
  defaultInspectorName = '',
  facility: initialFacility,
  facilities = [],
  surveyId = null,
  existingLeak = null,
  initialSubFacilityName = null,
  initialSection = 'details',
  onSaved,
  onDeleted,
}: LDARLeakModalProps) {
  const { darkMode } = useDarkMode();
  const { isAgencyAdmin, accountRole } = useAccount();
  const { user: authUser, supabaseUser } = useAuth();
  const canApproveDor = isAgencyAdmin || accountRole === 'account_admin';

  const resolvedDefaultInspector = useMemo(() => {
    if (defaultInspectorName.trim()) return defaultInspectorName.trim();
    const prefs = loadLdarShiftPrefs(accountId);
    return (
      prefs.inspectorName ||
      authUser?.fullName?.trim() ||
      authUser?.email?.split('@')[0] ||
      supabaseUser?.email?.split('@')[0] ||
      'Field Tech'
    );
  }, [accountId, authUser?.email, authUser?.fullName, defaultInspectorName, supabaseUser?.email]);

  const [facilityQuery, setFacilityQuery] = useState('');
  const filteredPickerFacilities = useMemo(() => {
    const active = facilities
      .filter(f => f.status !== 'sold')
      .sort((a, b) => a.name.localeCompare(b.name));
    const q = facilityQuery.trim().toLowerCase();
    if (!q) return active;
    return active.filter(f =>
      `${f.name} ${f.county || ''} ${f.camino_facility_id || ''}`.toLowerCase().includes(q),
    );
  }, [facilities, facilityQuery]);

  const [selectedFacilityId, setSelectedFacilityId] = useState<string>(
    existingLeak?.facility_id || initialFacility?.id || facilities[0]?.id || '',
  );

  const activeFacility = useMemo(() => {
    if (initialFacility && initialFacility.id === selectedFacilityId) return initialFacility;
    return facilities.find(f => f.id === selectedFacilityId) || initialFacility || null;
  }, [facilities, initialFacility, selectedFacilityId]);

  const [activeTab, setActiveTab] = useState<'details' | 'repair' | 'confirm' | 'dor'>(initialSection);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [uploadingField, setUploadingField] = useState<'optical' | 'ir_photo' | 'ir_video' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);

  const todayIso = getTodayInAccountTimeZone();

  // Core Leak Identification & Component Fields
  const [leakTagId, setLeakTagId] = useState(
    existingLeak?.leak_tag_id || `LT-${Math.floor(100000 + Math.random() * 900000)}`,
  );
  const [subFacilityName, setSubFacilityName] = useState(
    existingLeak?.sub_facility_name || initialSubFacilityName || '',
  );
  const [equipmentUnit, setEquipmentUnit] = useState(existingLeak?.equipment_unit || '');
  const [componentType, setComponentType] = useState(existingLeak?.component_type || 'Valve');
  const [componentSubtype, setComponentSubtype] = useState(existingLeak?.component_subtype || 'Ball Valve');
  const [componentSize, setComponentSize] = useState(existingLeak?.component_size || '2"');
  const [gasStreamType, setGasStreamType] = useState(existingLeak?.gas_stream_type || 'Sales Gas');
  const [detectionMethod, setDetectionMethod] = useState(existingLeak?.detection_method || 'OGI');
  const [detectedAt, setDetectedAt] = useState(existingLeak?.detected_at || todayIso);
  const [detectedBy, setDetectedBy] = useState(existingLeak?.detected_by || resolvedDefaultInspector);
  const [flowRateValue, setFlowRateValue] = useState<string>(
    existingLeak?.flow_rate_value != null ? String(existingLeak.flow_rate_value) : '',
  );
  const [flowRateUnit, setFlowRateUnit] = useState<'scfh' | 'ppm' | 'g/hr' | 'scfm' | 'slpm'>(
    existingLeak?.flow_rate_unit || 'scfh',
  );
  const [locationDescription, setLocationDescription] = useState(
    existingLeak?.location_description || '',
  );
  const [latitude, setLatitude] = useState<string>(
    existingLeak?.latitude != null
      ? String(existingLeak.latitude)
      : activeFacility?.latitude != null
        ? String(activeFacility.latitude)
        : '',
  );
  const [longitude, setLongitude] = useState<string>(
    existingLeak?.longitude != null
      ? String(existingLeak.longitude)
      : activeFacility?.longitude != null
        ? String(activeFacility.longitude)
        : '',
  );
  const [opticalPhotoUrl, setOpticalPhotoUrl] = useState(existingLeak?.optical_photo_url || '');
  const [infraredPhotoUrl, setInfraredPhotoUrl] = useState(existingLeak?.infrared_photo_url || '');
  const [infraredVideoUrl, setInfraredVideoUrl] = useState(existingLeak?.infrared_video_url || '');
  const [queuedMedia, setQueuedMedia] = useState<
    Partial<Record<'optical' | 'ir_photo' | 'ir_video', { id: string; previewUrl: string; fileName: string }>>
  >({});
  const sessionEnqueuedMediaIdsRef = useRef<Set<string>>(new Set());
  const didCommitSaveRef = useRef(false);
  const objectUrlsRef = useRef<string[]>([]);
  const [notes, setNotes] = useState(existingLeak?.notes || '');

  useEffect(() => {
    return () => {
      objectUrlsRef.current.forEach(u => URL.revokeObjectURL(u));
      objectUrlsRef.current = [];
      if (!didCommitSaveRef.current && sessionEnqueuedMediaIdsRef.current.size > 0) {
        const idsToPurge = Array.from(sessionEnqueuedMediaIdsRef.current);
        sessionEnqueuedMediaIdsRef.current.clear();
        idsToPurge.forEach(id => {
          void removeQueuedLdarMedia(id);
        });
      }
    };
  }, []);

  // Applicable Regulations (defaults to facility's LDAR rules or OOOOb)
  const [selectedRegulations, setSelectedRegulations] = useState<string[]>(() => {
    if (existingLeak?.applicable_regulations && existingLeak.applicable_regulations.length > 0) {
      return existingLeak.applicable_regulations;
    }
    if (activeFacility?.ldar_applicable_regulations && activeFacility.ldar_applicable_regulations.length > 0) {
      return activeFacility.ldar_applicable_regulations;
    }
    return ['EPA NSPS OOOOb'];
  });

  // Lifecycle State
  const [status, setStatus] = useState<LDARLeakStatus>(existingLeak?.status || 'detected');
  const [repairAttempts, setRepairAttempts] = useState<LDARRepairAttempt[]>(
    existingLeak?.repair_attempts || [],
  );
  const [firstAttemptDate, setFirstAttemptDate] = useState(existingLeak?.first_attempt_date || '');
  const [firstAttemptBy, setFirstAttemptBy] = useState(existingLeak?.first_attempt_by || '');
  const [repairedDate, setRepairedDate] = useState(existingLeak?.repaired_date || '');
  const [repairedBy, setRepairedBy] = useState(existingLeak?.repaired_by || '');
  const [repairMethod, setRepairMethod] = useState(existingLeak?.repair_method || LDAR_REPAIR_METHODS[0]);

  // New Repair Attempt Draft
  const [newAttemptDate, setNewAttemptDate] = useState(todayIso);
  const [newAttemptTech, setNewAttemptTech] = useState(resolvedDefaultInspector);
  const [newAttemptAction, setNewAttemptAction] = useState(LDAR_REPAIR_METHODS[0]);
  const [newAttemptSucceeded, setNewAttemptSucceeded] = useState(true);
  const [newAttemptNotes, setNewAttemptNotes] = useState('');
  const [repairFormTouched, setRepairFormTouched] = useState(false);

  // Stage 3 -> Stage 4 Confirmation (Re-Monitoring)
  const [confirmedDate, setConfirmedDate] = useState(existingLeak?.confirmed_date || todayIso);
  const [confirmedBy, setConfirmedBy] = useState(existingLeak?.confirmed_by || resolvedDefaultInspector);
  const [confirmationMethod, setConfirmationMethod] = useState(
    existingLeak?.confirmation_method || 'OGI',
  );
  const [confirmationReading, setConfirmationReading] = useState<string>(
    existingLeak?.confirmation_reading != null ? String(existingLeak.confirmation_reading) : '0',
  );
  const [confirmationUnit, setConfirmationUnit] = useState(
    existingLeak?.confirmation_unit || 'ppm',
  );
  const [confirmationPassed, setConfirmationPassed] = useState<boolean>(
    existingLeak?.confirmation_passed ?? true,
  );
  const [hasRecordedConfirmation, setHasRecordedConfirmation] = useState<boolean>(
    Boolean(existingLeak?.confirmed_date || existingLeak?.confirmation_passed != null),
  );

  // Delay of Repair (DOR) Fields
  const [dorStatus, setDorStatus] = useState<'none' | 'pending' | 'approved' | 'denied'>(
    existingLeak?.dor_status || 'none',
  );
  const [dorReasonCode, setDorReasonCode] = useState(
    existingLeak?.dor_reason_code || LDAR_DOR_REASONS[0],
  );
  const [dorJustification, setDorJustification] = useState(existingLeak?.dor_justification || '');
  const [dorPartsOrderNumber, setDorPartsOrderNumber] = useState(
    existingLeak?.dor_parts_order_number || '',
  );
  const [dorPartsEta, setDorPartsEta] = useState(existingLeak?.dor_parts_eta || '');
  const [dorPlannedShutdownDate, setDorPlannedShutdownDate] = useState(
    existingLeak?.dor_planned_shutdown_date || activeFacility?.ldar_planned_shutdown_date || '',
  );
  const [dorReviewNotes, setDorReviewNotes] = useState(existingLeak?.dor_review_notes || '');
  const [showAllRegulations, setShowAllRegulations] = useState(false);
  const [openMediaUrlKey, setOpenMediaUrlKey] = useState<'optical' | 'ir_photo' | 'ir_video' | null>(null);

  useEffect(() => {
    if (!isOpen || !existingLeak?.id) return;
    let active = true;
    void getLdarMediaForRecord(existingLeak.id).then(items => {
      if (!active || items.length === 0) return;
      const restored: Partial<Record<'optical' | 'ir_photo' | 'ir_video', { id: string; previewUrl: string; fileName: string }>> = {};
      for (const item of items) {
        if (item.target === 'optical' || item.target === 'ir_photo' || item.target === 'ir_video') {
          const previewUrl = URL.createObjectURL(item.blob);
          objectUrlsRef.current.push(previewUrl);
          restored[item.target] = { id: item.id, previewUrl, fileName: item.fileName };
        }
      }
      if (Object.keys(restored).length > 0) {
        setQueuedMedia(prev => ({ ...restored, ...prev }));
      }
    });
    return () => { active = false; };
  }, [isOpen, existingLeak?.id]);

  const subtypeOptions = useMemo(() => {
    const found = LDAR_COMPONENT_TYPES.find(c => c.type === componentType);
    return found ? found.subtypes : ['Standard'];
  }, [componentType]);

  // Live Multi-Regulation Deadline Computation
  const computedDeadlines = useMemo(
    () =>
      calculateStrictestLeakDeadlines({
        detectedAt,
        applicableRegulations: selectedRegulations,
        firstAttemptDate: firstAttemptDate || null,
        repairedDate: repairedDate || null,
        dorApproved: dorStatus === 'approved',
        plannedShutdownDate: dorPlannedShutdownDate || activeFacility?.ldar_planned_shutdown_date || null,
      }),
    [
      detectedAt,
      selectedRegulations,
      firstAttemptDate,
      repairedDate,
      dorStatus,
      dorPlannedShutdownDate,
      activeFacility?.ldar_planned_shutdown_date,
    ],
  );

  // Live Emissions Rate Calculation
  const emissionsEstimate = useMemo(
    () =>
      estimateLeakEmissions({
        componentType,
        flowRateValue: flowRateValue ? Number(flowRateValue) : null,
        flowRateUnit,
      }),
    [componentType, flowRateValue, flowRateUnit],
  );

  const facilityInventory = useMemo(
    () => normalizeLdarInventory(activeFacility?.ldar_equipment_inventory),
    [activeFacility?.ldar_equipment_inventory],
  );

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !deleting) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (isDirty && !window.confirm('Discard unsaved leak changes?')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, saving, deleting, isDirty, onClose]);

  const handleSelectFacility = (nextId: string) => {
    setSelectedFacilityId(nextId);
    setIsDirty(true);
    if (!existingLeak) {
      const nextFac = facilities.find(f => f.id === nextId);
      if (nextFac) {
        setLatitude(nextFac.latitude != null ? String(nextFac.latitude) : '');
        setLongitude(nextFac.longitude != null ? String(nextFac.longitude) : '');
        setSelectedRegulations(
          nextFac.ldar_applicable_regulations && nextFac.ldar_applicable_regulations.length > 0
            ? nextFac.ldar_applicable_regulations
            : ['EPA NSPS OOOOb'],
        );
        setDorPlannedShutdownDate(nextFac.ldar_planned_shutdown_date || '');
        setEquipmentUnit('');
        setSubFacilityName('');
      }
    }
  };

  if (!isOpen) return null;

  const statusMeta = getLeakStatusMeta(status);

  const handleCaptureGps = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      pos => {
        setLatitude(pos.coords.latitude.toFixed(6));
        setLongitude(pos.coords.longitude.toFixed(6));
      },
      () => {
        if (activeFacility?.latitude && activeFacility?.longitude) {
          setLatitude(String(activeFacility.latitude));
          setLongitude(String(activeFacility.longitude));
        }
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  };

  const handleMediaUpload = async (
    file: File,
    target: 'optical' | 'ir_photo' | 'ir_video',
  ) => {
    if (!selectedFacilityId) return;
    if (file.size > 50 * 1024 * 1024) {
      setError('File exceeds 50 MB upload limit. Please trim or compress the video/photo.');
      return;
    }
    setUploadingField(target);
    setError(null);

    const queueOffline = async () => {
      const prevQueued = queuedMedia[target];
      if (prevQueued && sessionEnqueuedMediaIdsRef.current.has(prevQueued.id)) {
        sessionEnqueuedMediaIdsRef.current.delete(prevQueued.id);
        await removeQueuedLdarMedia(prevQueued.id);
      }
      const { id, previewUrl } = await enqueueLdarMediaUpload({
        accountId,
        facilityId: selectedFacilityId,
        recordTable: 'ldar_leaks',
        recordId: null,
        target,
        file,
      });
      sessionEnqueuedMediaIdsRef.current.add(id);
      objectUrlsRef.current.push(previewUrl);
      setQueuedMedia(prev => ({
        ...prev,
        [target]: { id, previewUrl, fileName: file.name },
      }));
      if (target === 'optical') setOpticalPhotoUrl('');
      if (target === 'ir_photo') setInfraredPhotoUrl('');
      if (target === 'ir_video') setInfraredVideoUrl('');
      setIsDirty(true);
    };

    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await queueOffline();
        return;
      }
      const ext = (file.name.match(/\.([a-zA-Z0-9]+)$/)?.[1] || (target === 'ir_video' ? 'mp4' : 'jpg')).toLowerCase();
      const safePath = `${accountId}/leaks/${selectedFacilityId}/${Date.now()}-${target}.${ext}`;
      const { error: uploadErr } = await supabase.storage
        .from('ldar-site-plans')
        .upload(safePath, file, { upsert: true });
      if (uploadErr) throw uploadErr;
      const { data: pub } = supabase.storage.from('ldar-site-plans').getPublicUrl(safePath);
      if (queuedMedia[target]) {
        await removeQueuedLdarMedia(queuedMedia[target]!.id);
        setQueuedMedia(prev => {
          const next = { ...prev };
          delete next[target];
          return next;
        });
      }
      if (target === 'optical') setOpticalPhotoUrl(pub.publicUrl);
      if (target === 'ir_photo') setInfraredPhotoUrl(pub.publicUrl);
      if (target === 'ir_video') setInfraredVideoUrl(pub.publicUrl);
      setIsDirty(true);
    } catch (err) {
      if (isLikelyOfflineError(err)) {
        try {
          await queueOffline();
          return;
        } catch {
          // fall through to standard error
        }
      }
      setError(err instanceof Error ? err.message : 'Unable to upload media file.');
    } finally {
      setUploadingField(null);
    }
  };

  const handleAddRepairAttempt = () => {
    const entry: LDARRepairAttempt = {
      id: crypto.randomUUID(),
      attempt_date: newAttemptDate,
      technician_name: newAttemptTech || resolvedDefaultInspector,
      repair_action: newAttemptAction,
      repair_succeeded: newAttemptSucceeded,
      notes: newAttemptNotes.trim() || undefined,
    };
    const updated = [...repairAttempts, entry];
    setRepairAttempts(updated);
    if (!firstAttemptDate) {
      setFirstAttemptDate(newAttemptDate);
      setFirstAttemptBy(entry.technician_name);
    }
    if (newAttemptSucceeded) {
      setRepairedDate(newAttemptDate);
      setRepairedBy(entry.technician_name);
      setRepairMethod(newAttemptAction);
      setStatus('pending_confirmation');
    } else if (status === 'detected') {
      setStatus('repair_attempted');
    }
    setNewAttemptNotes('');
    setRepairFormTouched(false);
  };

  const toggleRegulation = (code: string) => {
    setSelectedRegulations(prev =>
      prev.includes(code) ? prev.filter(r => r !== code) : [...prev, code],
    );
  };

  const handleSave = async (overrides?: {
    statusOverride?: LDARLeakStatus;
    dorStatusOverride?: 'none' | 'pending' | 'approved' | 'denied';
    confirmationPassedOverride?: boolean;
    appendCurrentRepairForm?: boolean;
  }) => {
    if (!selectedFacilityId) {
      setError('Please select a facility for this leak.');
      return;
    }
    if (!leakTagId.trim()) {
      setError('Leak Tag ID is required.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      let finalAttempts = repairAttempts;
      let finalFirstAttemptDate = firstAttemptDate;
      let finalFirstAttemptBy = firstAttemptBy;
      let finalRepairedDate = repairedDate;
      let finalRepairedBy = repairedBy;
      let finalRepairMethod = repairMethod;
      let finalStatus: LDARLeakStatus = overrides?.statusOverride ?? status;

      const shouldAutoAppendAttempt =
        Boolean(overrides?.appendCurrentRepairForm) ||
        (!overrides?.dorStatusOverride &&
          overrides?.confirmationPassedOverride === undefined &&
          (newAttemptNotes.trim() !== '' || repairFormTouched));

      if (shouldAutoAppendAttempt) {
        const autoEntry: LDARRepairAttempt = {
          id: crypto.randomUUID(),
          attempt_date: newAttemptDate,
          technician_name: newAttemptTech || resolvedDefaultInspector,
          repair_action: newAttemptAction,
          repair_succeeded: newAttemptSucceeded,
          notes: newAttemptNotes.trim() || undefined,
        };
        finalAttempts = [...repairAttempts, autoEntry];
        if (!finalFirstAttemptDate) {
          finalFirstAttemptDate = newAttemptDate;
          finalFirstAttemptBy = autoEntry.technician_name;
        }
        if (newAttemptSucceeded) {
          finalRepairedDate = newAttemptDate;
          finalRepairedBy = autoEntry.technician_name;
          finalRepairMethod = newAttemptAction;
          if (!overrides?.statusOverride && finalStatus !== 'repaired') {
            finalStatus = 'pending_confirmation';
          }
        } else if (!overrides?.statusOverride && finalStatus === 'detected') {
          finalStatus = 'repair_attempted';
        }
      }

      // Failed confirmation ("Failed — Rework") reopens the leak into Stage 2 (`repair_attempted`)
      // and clears the invalidated `repaired_date` so confirmation deadlines recompute accurately.
      if (overrides?.confirmationPassedOverride === false) {
        finalRepairedDate = '';
        finalRepairedBy = '';
        finalRepairMethod = '';
      }

      // Preserve typed DOR inputs as pending if user didn't click "Submit DOR Request" first
      const hasDorDraft = Boolean(dorJustification.trim() || dorPartsOrderNumber.trim());
      const baseDorStatus = overrides?.dorStatusOverride ?? dorStatus;
      const effectiveDorStatus =
        baseDorStatus === 'none' && hasDorDraft && finalStatus !== 'repaired'
          ? 'pending'
          : baseDorStatus;
      if (overrides?.dorStatusOverride === 'approved') {
        finalStatus = 'dor_approved';
      } else if (overrides?.dorStatusOverride === 'denied') {
        finalStatus = finalFirstAttemptDate ? 'repair_attempted' : 'detected';
      } else if (
        effectiveDorStatus === 'approved' &&
        status === 'dor_approved' &&
        !overrides?.statusOverride &&
        !shouldAutoAppendAttempt
      ) {
        finalStatus = 'dor_approved';
      } else if (baseDorStatus === 'none' && hasDorDraft && finalStatus !== 'repaired') {
        finalStatus = 'dor_pending';
      }

      const effectiveConfirmationPassed =
        overrides?.confirmationPassedOverride !== undefined
          ? overrides.confirmationPassedOverride
          : confirmationPassed;
      const saveConfirmation =
        finalStatus === 'repaired' ||
        overrides?.confirmationPassedOverride !== undefined ||
        hasRecordedConfirmation;

      const recomputedDeadlines = calculateStrictestLeakDeadlines({
        detectedAt,
        applicableRegulations: selectedRegulations,
        firstAttemptDate: finalFirstAttemptDate || null,
        repairedDate: finalRepairedDate || null,
        dorApproved: effectiveDorStatus === 'approved',
        plannedShutdownDate:
          dorPlannedShutdownDate || activeFacility?.ldar_planned_shutdown_date || null,
      });

      const currentActorName =
        authUser?.fullName?.trim() ||
        defaultInspectorName.trim() ||
        authUser?.email ||
        supabaseUser?.email ||
        resolvedDefaultInspector;
      const dorTransitionedToReviewed =
        (effectiveDorStatus === 'approved' || effectiveDorStatus === 'denied') &&
        existingLeak?.dor_status !== effectiveDorStatus;
      const dorTransitionedToPending =
        effectiveDorStatus === 'pending' && existingLeak?.dor_status !== 'pending';

      const payload = {
        account_id: accountId,
        facility_id: selectedFacilityId,
        survey_id: existingLeak?.survey_id ?? surveyId ?? null,
        leak_tag_id: leakTagId.trim(),
        sub_facility_name: subFacilityName.trim() || null,
        equipment_unit: equipmentUnit.trim() || null,
        component_type: componentType,
        component_subtype: componentSubtype || null,
        component_size: componentSize || null,
        gas_stream_type: gasStreamType || null,
        detection_method: detectionMethod,
        detected_at: detectedAt,
        detected_by: detectedBy.trim() || null,
        flow_rate_value: flowRateValue !== '' ? Number(flowRateValue) : null,
        flow_rate_unit: flowRateUnit,
        estimated_co2e_mt_yr: emissionsEstimate.mtCo2ePerYear,
        location_description: locationDescription.trim() || null,
        latitude: latitude !== '' ? Number(latitude) : null,
        longitude: longitude !== '' ? Number(longitude) : null,
        optical_photo_url: opticalPhotoUrl.trim() || null,
        infrared_photo_url: infraredPhotoUrl.trim() || null,
        infrared_video_url: infraredVideoUrl.trim() || null,
        status: finalStatus,
        applicable_regulations: selectedRegulations,
        faar_due_date: recomputedDeadlines.faarDueDate,
        final_repair_due_date: recomputedDeadlines.finalRepairDueDate,
        confirmation_due_date: recomputedDeadlines.confirmationDueDate,
        first_attempt_date: finalFirstAttemptDate || null,
        first_attempt_by: finalFirstAttemptBy || null,
        repaired_date: finalRepairedDate || null,
        repaired_by: finalRepairedBy || null,
        repair_method: finalRepairMethod || null,
        repair_attempts: finalAttempts,
        confirmed_date: saveConfirmation ? confirmedDate || todayIso : existingLeak?.confirmed_date || null,
        confirmed_by: saveConfirmation ? confirmedBy || null : existingLeak?.confirmed_by || null,
        confirmation_method:
          saveConfirmation || existingLeak?.confirmation_method ? confirmationMethod : null,
        confirmation_reading:
          saveConfirmation && confirmationReading !== '' ? Number(confirmationReading) : null,
        confirmation_unit: saveConfirmation ? confirmationUnit : null,
        confirmation_passed:
          finalStatus === 'repaired'
            ? true
            : saveConfirmation
              ? effectiveConfirmationPassed
              : existingLeak?.confirmation_passed ?? null,
        dor_status: effectiveDorStatus,
        dor_requested_at:
          effectiveDorStatus !== 'none'
            ? dorTransitionedToPending
              ? new Date().toISOString()
              : existingLeak?.dor_requested_at || new Date().toISOString()
            : null,
        dor_requested_by:
          effectiveDorStatus !== 'none'
            ? dorTransitionedToPending
              ? currentActorName
              : existingLeak?.dor_requested_by || currentActorName || null
            : null,
        dor_reason_code: effectiveDorStatus !== 'none' ? dorReasonCode : null,
        dor_justification: effectiveDorStatus !== 'none' ? dorJustification.trim() || null : null,
        dor_parts_order_number: effectiveDorStatus !== 'none' ? dorPartsOrderNumber.trim() || null : null,
        dor_parts_eta: effectiveDorStatus !== 'none' && dorPartsEta ? dorPartsEta : null,
        dor_planned_shutdown_date:
          effectiveDorStatus !== 'none' && dorPlannedShutdownDate ? dorPlannedShutdownDate : null,
        dor_extended_due_date:
          effectiveDorStatus === 'approved' ? recomputedDeadlines.dorExtendedDueDate : null,
        dor_reviewed_by:
          effectiveDorStatus === 'approved' || effectiveDorStatus === 'denied'
            ? dorTransitionedToReviewed
              ? currentActorName
              : existingLeak?.dor_reviewed_by || currentActorName || 'Admin'
            : null,
        dor_reviewed_at:
          effectiveDorStatus === 'approved' || effectiveDorStatus === 'denied'
            ? dorTransitionedToReviewed
              ? new Date().toISOString()
              : existingLeak?.dor_reviewed_at || new Date().toISOString()
            : null,
        dor_review_notes: dorReviewNotes.trim() || null,
        notes: notes.trim() || null,
        updated_at: new Date().toISOString(),
      };

      const pendingMediaIds = Object.values(queuedMedia)
        .filter((item): item is { id: string; previewUrl: string; fileName: string } => Boolean(item))
        .map(item => item.id);

      const queueLeakOffline = async () => {
        const localLeakId = existingLeak?.id ?? generateOfflineUuid();
        const nowIso = payload.updated_at;
        const offlineAuthUid = supabaseUser?.id ?? authUser?.authUserId ?? null;
        const offlineRowPayload = existingLeak
          ? payload
          : { ...payload, ...(offlineAuthUid ? { created_by: offlineAuthUid } : {}) };
        const snapshotLeak: LDARLeak = {
          ...(offlineRowPayload as unknown as LDARLeak),
          id: localLeakId,
          created_at: existingLeak?.created_at || nowIso,
          updated_at: nowIso,
        };
        await enqueueLdarLeakSave({
          accountId,
          userId: offlineAuthUid || _userId,
          facilityId: selectedFacilityId,
          facilityName: activeFacility?.name,
          leakId: localLeakId,
          surveyId: payload.survey_id,
          payload: offlineRowPayload,
          snapshotLeak,
        });
        didCommitSaveRef.current = true;
        sessionEnqueuedMediaIdsRef.current.clear();
        if (pendingMediaIds.length > 0) {
          await attachRecordIdToQueuedMedia(pendingMediaIds, localLeakId);
        }
        onSaved(snapshotLeak);
        onClose();
      };

      if (isOfflineNow()) {
        await queueLeakOffline();
        return;
      }

      try {
        if (existingLeak) {
          const { data, error: updateErr } = await supabase
            .from('ldar_leaks')
            .update(payload)
            .eq('id', existingLeak.id)
            .select('*')
            .single();
          if (updateErr) throw updateErr;
          didCommitSaveRef.current = true;
          sessionEnqueuedMediaIdsRef.current.clear();
          if (pendingMediaIds.length > 0) {
            await attachRecordIdToQueuedMedia(pendingMediaIds, (data as LDARLeak).id);
          }
          onSaved(data as LDARLeak);
        } else {
          const { data: authRes } = await supabase.auth.getUser();
          const authUid = authRes?.user?.id ?? null;
          const { data, error: insertErr } = await supabase
            .from('ldar_leaks')
            .insert({ ...payload, ...(authUid ? { created_by: authUid } : {}) })
            .select('*')
            .single();
          if (insertErr) throw insertErr;
          didCommitSaveRef.current = true;
          sessionEnqueuedMediaIdsRef.current.clear();
          if (pendingMediaIds.length > 0) {
            await attachRecordIdToQueuedMedia(pendingMediaIds, (data as LDARLeak).id);
          }
          onSaved(data as LDARLeak);
        }
        onClose();
      } catch (saveErr) {
        if (isOfflineOrNetworkError(saveErr)) {
          await queueLeakOffline();
          return;
        }
        throw saveErr;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save leak record.';
      setError(
        /relation .*ldar_leaks.* does not exist/i.test(msg)
          ? 'LDAR database tables are not initialized yet. Please run the LDAR SQL migration in Supabase.'
          : msg,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!existingLeak || !onDeleted) return;
    if (!window.confirm(`Delete Leak Tag ${existingLeak.leak_tag_id}? This cannot be undone.`)) return;
    setDeleting(true);
    setError(null);
    const deleteOffline = async () => {
      await enqueueLdarLeakDelete({
        accountId,
        leakId: existingLeak.id,
        leakTagId: existingLeak.leak_tag_id,
      });
      onDeleted(existingLeak.id);
      onClose();
    };
    try {
      if (isOfflineNow()) {
        await deleteOffline();
        return;
      }
      const { error: delErr } = await supabase
        .from('ldar_leaks')
        .delete()
        .eq('id', existingLeak.id);
      if (delErr) throw delErr;
      onDeleted(existingLeak.id);
      onClose();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await deleteOffline();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to delete leak.');
    } finally {
      setDeleting(false);
    }
  };

  const stages = [
    {
      step: 1,
      label: 'Detected & Tagged',
      sublabel: detectedAt ? `Tagged ${formatDate(detectedAt)}` : 'Initial component tag',
      targetTab: 'details' as const,
    },
    {
      step: 2,
      label: status === 'dor_approved' || status === 'dor_pending' ? 'Delay of Repair (DOR)' : 'Repair Attempt',
      sublabel:
        status === 'dor_approved' || status === 'dor_pending'
          ? `DOR ${dorStatus}`
          : `${repairAttempts.length} attempt${repairAttempts.length === 1 ? '' : 's'} · FAAR ${formatDate(computedDeadlines.faarDueDate)}`,
      targetTab: (status === 'dor_approved' || status === 'dor_pending' ? 'dor' : 'repair') as 'repair' | 'dor',
    },
    {
      step: 3,
      label: 'Follow-Up Re-Monitor',
      sublabel: `Due ${formatDate(computedDeadlines.confirmationDueDate)}`,
      targetTab: 'confirm' as const,
    },
    {
      step: 4,
      label: 'Confirmed Leak-Free',
      sublabel: status === 'repaired' ? `Closed ${formatDate(confirmedDate)}` : 'OGI / Method 21 / Soap check',
      targetTab: 'confirm' as const,
    },
  ];

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 sm:p-6 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm';

  const inputClass = darkMode
    ? 'w-full px-3 py-2 rounded-lg border border-white/[0.11] bg-[#182234] focus:bg-[#1E293B] text-slate-100 placeholder:text-slate-500 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors'
    : 'w-full px-3 py-2 rounded-lg border border-slate-300/90 bg-slate-50/70 focus:bg-white text-slate-900 placeholder:text-slate-400 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors';

  const labelClass = 'block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5';

  const handleRequestClose = () => {
    if (saving || deleting) return;
    if (isDirty && !window.confirm('Discard unsaved leak changes?')) return;
    onClose();
  };

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="LDAR Leak Lifecycle"
        className="fixed inset-0 z-[1000010] flex items-center justify-center p-0 sm:p-3 lg:p-5 bg-slate-950/75 backdrop-blur-md"
        onClick={handleRequestClose}
      >
        <div
          className={`relative w-full max-w-[1400px] h-[100dvh] sm:h-[calc(100dvh-1.5rem)] lg:h-[calc(100dvh-2.5rem)] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
            darkMode
              ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
              : 'bg-slate-50 border-slate-200/90 text-slate-900'
          }`}
          onClick={e => e.stopPropagation()}
          onChangeCapture={() => setIsDirty(true)}
        >
          {/* Slim Workspace Top Bar */}
          <div
            className={`px-4 sm:px-6 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3 border-b flex items-center justify-between gap-3 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={handleRequestClose}
                title="Close workspace"
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
              <div className="h-4 w-px bg-slate-200 dark:bg-white/[0.1] hidden sm:block shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                  <span>LDAR Leaks</span>
                  <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                  <span className="truncate font-semibold text-slate-700 dark:text-slate-300">
                    {activeFacility ? activeFacility.name : 'Select Facility'}
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap mt-0.5">
                  <Flame className="w-4 h-4 text-rose-500 shrink-0" />
                  <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                    {existingLeak ? `Leak Tag ${leakTagId}` : 'Tag New Fugitive Leak'}
                  </h2>
                  <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${statusMeta.badgeClass}`}>
                    {statusMeta.label}
                  </span>
                </div>
              </div>
            </div>

            <div className="hidden sm:flex items-center gap-2 shrink-0">
              {existingLeak && onDeleted && (
                <button
                  type="button"
                  disabled={deleting || saving}
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition-colors disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {deleting ? 'Deleting...' : 'Delete'}
                </button>
              )}
              <button
                type="button"
                onClick={handleRequestClose}
                className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {existingLeak ? 'Save Leak Changes' : 'Save Leak Record'}
              </button>
            </div>
          </div>

          {/* Two-Column Workspace Body */}
          <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
            {/* Left Main Work Canvas */}
            <div className="flex-1 min-w-0 lg:overflow-y-auto flex flex-col">
              {/* Sticky Underline Section Tabs */}
              <div
                className={`sticky top-0 z-10 px-4 sm:px-7 border-b backdrop-blur-md flex items-center gap-1 overflow-x-auto shrink-0 ${
                  darkMode
                    ? 'bg-[#0B0F17]/90 border-white/[0.07]'
                    : 'bg-slate-50/90 border-slate-200/90'
                }`}
              >
                {(
                  [
                    { id: 'details', label: 'Component & Tag', icon: AlertTriangle, count: null },
                    { id: 'repair', label: 'Repair Attempts', icon: Wrench, count: repairAttempts.length },
                    { id: 'confirm', label: 'Confirm Re-Monitor', icon: CheckCircle2, count: null },
                    {
                      id: 'dor',
                      label: 'Delay of Repair',
                      icon: ShieldAlert,
                      count: dorStatus !== 'none' ? dorStatus.toUpperCase() : null,
                    },
                  ] as const
                ).map(tab => {
                  const Icon = tab.icon;
                  const isCurrent = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className={`relative flex items-center gap-2 px-3.5 py-3 text-xs font-semibold whitespace-nowrap border-b-2 transition-colors ${
                        isCurrent
                          ? 'border-teal-500 text-teal-600 dark:text-teal-400'
                          : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{tab.label}</span>
                      {tab.count !== null && (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            isCurrent
                              ? 'bg-teal-500/15 text-teal-600 dark:text-teal-300'
                              : 'bg-slate-200/80 text-slate-600 dark:bg-white/[0.08] dark:text-slate-300'
                          }`}
                        >
                          {tab.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Scrollable Form Cards */}
              <div className="p-4 sm:p-6 lg:p-7 space-y-5 max-w-4xl w-full mx-auto">
                {error && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                {/* Contextual Next-Step Quick Action Bar for Open Leaks */}
                {existingLeak && status !== 'repaired' && (
                  <div
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs ${
                      darkMode
                        ? 'bg-teal-500/[0.07] border-teal-500/25 text-slate-200'
                        : 'bg-teal-50/80 border-teal-200 text-slate-800'
                    }`}
                  >
                    <div className="flex items-center gap-2 font-medium">
                      <ArrowRight className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
                      {status === 'pending_confirmation' ? (
                        <span>
                          <strong className="font-semibold">Next Step:</strong> Verify leak-free with OGI, Method 21, or Soap Bubble to close tag
                        </span>
                      ) : status === 'dor_pending' ? (
                        <span>
                          <strong className="font-semibold">Next Step:</strong> Awaiting administrator DOR review (or log a completed repair)
                        </span>
                      ) : (
                        <span>
                          <strong className="font-semibold">Next Step:</strong> Log repair attempt or verify repaired today
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      {status !== 'pending_confirmation' && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => setActiveTab('repair')}
                          className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.14] bg-white dark:bg-[#182234] hover:bg-slate-50 dark:hover:bg-[#1E293B] text-slate-800 dark:text-slate-100 font-semibold transition-colors"
                        >
                          Log Repair
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          setConfirmationPassed(true);
                          setHasRecordedConfirmation(true);
                          setStatus('repaired');
                          void handleSave({
                            statusOverride: 'repaired',
                            confirmationPassedOverride: true,
                          });
                        }}
                        className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-semibold transition-colors"
                      >
                        Confirm Leak-Free &amp; Close
                      </button>
                    </div>
                  </div>
                )}

                {activeTab === 'details' && (
                  <div className="space-y-5">
                    {/* Card 1: Tag & Detection Metadata */}
                    <section className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <Flame className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Tag &amp; Detection Metadata
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Physical tag identifier, detection timestamp, inspector, and survey method.
                        </p>
                      </div>

                      <div className="space-y-4">
                        {!initialFacility && facilities.length > 0 && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pb-1">
                            {facilities.length > 8 && (
                              <div>
                                <label className={labelClass}>Quick-Filter Facility</label>
                                <div className="relative">
                                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                                  <input
                                    type="text"
                                    value={facilityQuery}
                                    onChange={e => setFacilityQuery(e.target.value)}
                                    placeholder="Search name, county, or facility ID..."
                                    className={`${inputClass} pl-8`}
                                  />
                                </div>
                              </div>
                            )}
                            <div className={facilities.length > 8 ? '' : 'sm:col-span-2'}>
                              <label className={labelClass}>Target Facility *</label>
                              <select
                                value={selectedFacilityId}
                                onChange={e => handleSelectFacility(e.target.value)}
                                className={inputClass}
                              >
                                {activeFacility &&
                                  !filteredPickerFacilities.some(f => f.id === activeFacility.id) && (
                                    <option value={activeFacility.id}>
                                      {activeFacility.name}
                                    </option>
                                  )}
                                {filteredPickerFacilities.map(f => (
                                  <option key={f.id} value={f.id}>
                                    {f.name}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                          <div>
                            <label className={labelClass}>Physical Leak Tag ID *</label>
                            <input
                              type="text"
                              value={leakTagId}
                              onChange={e => setLeakTagId(e.target.value)}
                              placeholder="e.g. LT-122139"
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Date Detected *</label>
                            <input
                              type="date"
                              value={detectedAt}
                              onChange={e => setDetectedAt(e.target.value)}
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Detecting Technician</label>
                            <input
                              type="text"
                              value={detectedBy}
                              onChange={e => setDetectedBy(e.target.value)}
                              placeholder="Inspector name"
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Detection Method</label>
                            <select
                              value={detectionMethod}
                              onChange={e => setDetectionMethod(e.target.value)}
                              className={inputClass}
                            >
                              <option value="OGI">OGI (Optical Gas Imaging)</option>
                              <option value="Appendix K OGI">Appendix K OGI</option>
                              <option value="Method 21">Method 21 (FID / TVA)</option>
                              <option value="AVO">AVO (Auditory / Visual / Olfactory)</option>
                              <option value="Acoustic">Acoustic Leak Detector</option>
                            </select>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Card 2: Component & Process Specification */}
                    <section className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <Gauge className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Component &amp; Process Specification
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Equipment unit, component classification, process stream, and granular pad location.
                        </p>
                      </div>

                      <div className="space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <label className={labelClass}>Equipment / Process Unit</label>
                            <input
                              type="text"
                              list="ldar-leak-equipment-units"
                              value={equipmentUnit}
                              onChange={e => setEquipmentUnit(e.target.value)}
                              placeholder="e.g. Separator #1, Tank Battery"
                              className={inputClass}
                            />
                            {facilityInventory.equipment_units && facilityInventory.equipment_units.length > 0 && (
                              <datalist id="ldar-leak-equipment-units">
                                {facilityInventory.equipment_units.map(u => (
                                  <option key={u.id} value={u.unit_tag}>
                                    {u.equipment_type}
                                  </option>
                                ))}
                              </datalist>
                            )}
                          </div>
                          <div>
                            <label className={labelClass}>Sub-Facility (Optional)</label>
                            <input
                              type="text"
                              list="ldar-leak-sub-facilities"
                              value={subFacilityName}
                              onChange={e => setSubFacilityName(e.target.value)}
                              placeholder="e.g. Wellhead Pad / Compression"
                              className={inputClass}
                            />
                            {facilityInventory.sub_facilities && facilityInventory.sub_facilities.length > 0 && (
                              <datalist id="ldar-leak-sub-facilities">
                                {facilityInventory.sub_facilities.map(sf => (
                                  <option key={sf.id} value={sf.name}>
                                    {sf.method}
                                  </option>
                                ))}
                              </datalist>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                          <div>
                            <label className={labelClass}>Component Type</label>
                            <select
                              value={componentType}
                              onChange={e => {
                                const next = e.target.value;
                                setComponentType(next);
                                const found = LDAR_COMPONENT_TYPES.find(c => c.type === next);
                                if (found?.subtypes[0]) setComponentSubtype(found.subtypes[0]);
                              }}
                              className={inputClass}
                            >
                              {LDAR_COMPONENT_TYPES.map(c => (
                                <option key={c.type} value={c.type}>
                                  {c.type}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className={labelClass}>Sub-Type</label>
                            <select
                              value={componentSubtype}
                              onChange={e => setComponentSubtype(e.target.value)}
                              className={inputClass}
                            >
                              {subtypeOptions.map(st => (
                                <option key={st} value={st}>
                                  {st}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className={labelClass}>Component Size</label>
                            <select
                              value={componentSize}
                              onChange={e => setComponentSize(e.target.value)}
                              className={inputClass}
                            >
                              {LDAR_COMPONENT_SIZES.map(sz => (
                                <option key={sz} value={sz}>
                                  {sz}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className={labelClass}>Gas / Stream Type</label>
                            <select
                              value={gasStreamType}
                              onChange={e => setGasStreamType(e.target.value)}
                              className={inputClass}
                            >
                              {LDAR_GAS_STREAMS.map(gs => (
                                <option key={gs} value={gs}>
                                  {gs}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                          <div className="sm:col-span-2">
                            <label className={labelClass}>Granular Component Location Description</label>
                            <input
                              type="text"
                              value={locationDescription}
                              onChange={e => setLocationDescription(e.target.value)}
                              placeholder="e.g. Separator #2 inlet piping bypass ball valve bonnet"
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Measured Flow (Optional)</label>
                            <div className="flex gap-1.5">
                              <input
                                type="number"
                                step="any"
                                value={flowRateValue}
                                onChange={e => setFlowRateValue(e.target.value)}
                                placeholder="EPA default"
                                className={`${inputClass} flex-1 min-w-0`}
                              />
                              <select
                                value={flowRateUnit}
                                onChange={e => setFlowRateUnit(e.target.value as any)}
                                className={`${inputClass} !w-24 shrink-0 px-2.5`}
                              >
                                <option value="scfh">scfh</option>
                                <option value="ppm">ppm</option>
                                <option value="g/hr">g/hr</option>
                                <option value="scfm">scfm</option>
                                <option value="slpm">slpm</option>
                              </select>
                            </div>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Card 3: Visual Evidence & Pin Coordinates */}
                    <section className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                            <Camera className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                            Visual Evidence &amp; Pin Coordinates
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Attach optical tag photo, OGI plume snapshot/video, and exact component GPS pin.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={handleCaptureGps}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300 text-xs font-semibold hover:bg-teal-500/20 transition-colors"
                        >
                          <MapPin className="w-3.5 h-3.5" />
                          Capture Device GPS
                        </button>
                      </div>

                      <div className="space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                          {(
                            [
                              {
                                key: 'optical',
                                label: 'Optical Tag Photo',
                                hint: 'JPG / PNG tag photo',
                                value: opticalPhotoUrl,
                                setter: setOpticalPhotoUrl,
                                accept: 'image/*',
                              },
                              {
                                key: 'ir_photo',
                                label: 'OGI Thermal Snapshot',
                                hint: 'IR plume still frame',
                                value: infraredPhotoUrl,
                                setter: setInfraredPhotoUrl,
                                accept: 'image/*',
                              },
                              {
                                key: 'ir_video',
                                label: 'OGI Leak Video',
                                hint: 'MP4 / MOV clip',
                                value: infraredVideoUrl,
                                setter: setInfraredVideoUrl,
                                accept: 'video/*,image/*',
                              },
                            ] as const
                          ).map(media => {
                            const queued = queuedMedia[media.key];
                            const showUrlInput = openMediaUrlKey === media.key || Boolean(media.value);
                            return (
                              <div
                                key={media.key}
                                className={`p-3.5 rounded-xl border flex flex-col justify-between gap-2.5 ${
                                  darkMode
                                    ? 'border-white/[0.08] bg-[#182234]/60'
                                    : 'border-slate-200/90 bg-slate-50/70'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
                                    {media.label}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setOpenMediaUrlKey(prev => (prev === media.key ? null : media.key))
                                    }
                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-teal-600 dark:text-slate-400 dark:hover:text-teal-400"
                                  >
                                    <Link2 className="w-3 h-3" />
                                    {showUrlInput && !media.value ? 'Hide URL' : 'Paste URL'}
                                  </button>
                                </div>

                                {media.value ? (
                                  <div className="space-y-2">
                                    {media.key !== 'ir_video' && !/\.(mp4|mov|webm)(\?|$)/i.test(media.value) && (
                                      <img
                                        src={media.value}
                                        alt={media.label}
                                        className="w-full h-24 object-cover rounded-lg border border-slate-200 dark:border-white/[0.1]"
                                        onError={ev => {
                                          (ev.currentTarget as HTMLImageElement).style.display = 'none';
                                        }}
                                      />
                                    )}
                                    <div className="flex items-center justify-between gap-2">
                                      <a
                                        href={media.value}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-[11px] font-semibold text-teal-600 dark:text-teal-400 hover:underline truncate"
                                      >
                                        Open attached media
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          media.setter('');
                                          setIsDirty(true);
                                        }}
                                        className="text-[11px] text-rose-500 hover:text-rose-400 font-semibold"
                                      >
                                        Remove
                                      </button>
                                    </div>
                                  </div>
                                ) : queued ? (
                                  <div className="space-y-2">
                                    {media.key !== 'ir_video' && (
                                      <img
                                        src={queued.previewUrl}
                                        alt={media.label}
                                        className="w-full h-24 object-cover rounded-lg border border-amber-400/50"
                                      />
                                    )}
                                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-md px-2 py-1">
                                      <CloudOff className="w-3 h-3 shrink-0" />
                                      <span className="truncate">Queued offline · auto-uploads</span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                        {queued.fileName}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          void removeQueuedLdarMedia(queued.id);
                                          setQueuedMedia(prev => {
                                            const next = { ...prev };
                                            delete next[media.key];
                                            return next;
                                          });
                                          setIsDirty(true);
                                        }}
                                        className="text-[11px] text-rose-500 hover:text-rose-400 font-semibold shrink-0"
                                      >
                                        Remove
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <label
                                    className={`flex flex-col items-center justify-center gap-1 py-4 px-3 rounded-lg border border-dashed cursor-pointer transition-colors text-center ${
                                      darkMode
                                        ? 'border-white/[0.14] hover:border-teal-500/60 hover:bg-white/[0.03]'
                                        : 'border-slate-300 hover:border-teal-500 hover:bg-white'
                                    }`}
                                  >
                                    {uploadingField === media.key ? (
                                      <Loader2 className="w-4 h-4 text-teal-500 animate-spin" />
                                    ) : (
                                      <Camera className="w-4 h-4 text-slate-400 dark:text-slate-500" />
                                    )}
                                    <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                                      {uploadingField === media.key ? 'Uploading...' : 'Click to Upload'}
                                    </span>
                                    <span className="text-[11px] text-slate-400 dark:text-slate-500">
                                      {media.hint}
                                    </span>
                                    <input
                                      type="file"
                                      accept={media.accept}
                                      className="hidden"
                                      onChange={e => {
                                        const file = e.target.files?.[0];
                                        e.target.value = '';
                                        if (file) void handleMediaUpload(file, media.key);
                                      }}
                                    />
                                  </label>
                                )}

                                {showUrlInput && (
                                  <input
                                    type="url"
                                    value={media.value}
                                    onChange={e => media.setter(e.target.value)}
                                    placeholder="https://..."
                                    className={`${inputClass} !py-1.5 !text-xs`}
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                          <div>
                            <label className={labelClass}>Component Latitude</label>
                            <input
                              type="number"
                              step="any"
                              value={latitude}
                              onChange={e => setLatitude(e.target.value)}
                              placeholder="e.g. 35.39336"
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Component Longitude</label>
                            <input
                              type="number"
                              step="any"
                              value={longitude}
                              onChange={e => setLongitude(e.target.value)}
                              placeholder="e.g. -97.90611"
                              className={inputClass}
                            />
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Card 4: Field Notes */}
                    <section className={cardClass}>
                      <div className="mb-3">
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <FileText className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Field Notes &amp; Access Context
                        </h3>
                      </div>
                      <textarea
                        rows={3}
                        value={notes}
                        onChange={e => setNotes(e.target.value)}
                        placeholder="Operating pressure, isolation valve notes, scaffold/ladder requirements, or field observations..."
                        className={inputClass}
                      />
                    </section>
                  </div>
                )}

                {activeTab === 'repair' && (
                  <div className="space-y-5">
                    <section className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <Wrench className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Log Repair Attempt (Stage 2)
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Record mechanical repair action, technician, and whether the component requires rework or re-monitoring.
                        </p>
                      </div>

                      <div className="space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                          <div>
                            <label className={labelClass}>Attempt Date</label>
                            <input
                              type="date"
                              value={newAttemptDate}
                              onChange={e => {
                                setNewAttemptDate(e.target.value);
                                setRepairFormTouched(true);
                              }}
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Technician Name</label>
                            <input
                              type="text"
                              value={newAttemptTech}
                              onChange={e => {
                                setNewAttemptTech(e.target.value);
                                setRepairFormTouched(true);
                              }}
                              placeholder="Maintenance / LDAR tech"
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass}>Repair Method</label>
                            <select
                              value={newAttemptAction}
                              onChange={e => {
                                setNewAttemptAction(e.target.value);
                                setRepairFormTouched(true);
                              }}
                              className={inputClass}
                            >
                              {LDAR_REPAIR_METHODS.map(m => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div>
                          <label className={labelClass}>Attempt Notes (Optional)</label>
                          <input
                            type="text"
                            value={newAttemptNotes}
                            onChange={e => setNewAttemptNotes(e.target.value)}
                            placeholder="e.g. Tightened bonnet 1/4 turn, replaced stem packing, soap bubble checked"
                            className={inputClass}
                          />
                        </div>

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-white/[0.06]">
                          <label className="inline-flex items-center gap-2.5 text-xs sm:text-sm font-medium cursor-pointer text-slate-700 dark:text-slate-200">
                            <input
                              type="checkbox"
                              checked={newAttemptSucceeded}
                              onChange={e => {
                                setNewAttemptSucceeded(e.target.checked);
                                setRepairFormTouched(true);
                              }}
                              className="rounded border-slate-300 dark:border-white/20 text-teal-600 focus:ring-teal-500"
                            />
                            <span>
                              Repair Succeeded — Advance to <strong className="font-semibold">Pending Confirmation (Stage 3)</strong>
                            </span>
                          </label>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={handleAddRepairAttempt}
                              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-white/[0.14] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-white/[0.05] text-xs font-semibold transition-colors"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              Add to History
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleSave({ appendCurrentRepairForm: true })}
                              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                            >
                              <CheckCircle2 className="w-4 h-4" />
                              Log Repair &amp; Save
                            </button>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Repair Attempt History */}
                    <section className={cardClass}>
                      <div className="mb-3 flex items-center justify-between">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          Recorded Repair History ({repairAttempts.length})
                        </h4>
                      </div>
                      {repairAttempts.length === 0 ? (
                        <div className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center border border-dashed border-slate-200 dark:border-white/[0.1] rounded-xl">
                          No repair attempts logged yet. First Attempt (FAAR) due{' '}
                          <strong className="text-slate-700 dark:text-slate-200">
                            {formatDate(computedDeadlines.faarDueDate)}
                          </strong>
                          .
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {repairAttempts.map((att, idx) => (
                            <div
                              key={att.id || idx}
                              className={`p-3.5 rounded-xl border flex items-start justify-between gap-3 ${
                                darkMode
                                  ? 'border-white/[0.08] bg-[#182234]/60'
                                  : 'border-slate-200/90 bg-slate-50/70'
                              }`}
                            >
                              <div>
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                    Attempt #{idx + 1} · {formatDate(att.attempt_date)}
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                                      att.repair_succeeded
                                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                        : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                    }`}
                                  >
                                    {att.repair_succeeded ? 'Repair Complete' : 'Attempted — Leak Persists'}
                                  </span>
                                </div>
                                <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                                  {att.repair_action} · Technician: {att.technician_name}
                                </p>
                                {att.notes && (
                                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{att.notes}</p>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                )}

                {activeTab === 'confirm' && (
                  <section className={cardClass}>
                    <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                      <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                        <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                        Follow-Up Re-Monitoring &amp; Closure (Stage 3 → 4)
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                        Per EPA OOOOa/OOOOb and state LDAR rules, a repaired component is closed once verified leak-free via OGI (no visible plume), Method 21 (&lt;500 ppm), or Soap Bubble test (40 CFR 60.18).
                      </p>
                    </div>

                    <div className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                        <div>
                          <label className={labelClass}>Verification Date</label>
                          <input
                            type="date"
                            value={confirmedDate}
                            onChange={e => setConfirmedDate(e.target.value)}
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Verifying Inspector</label>
                          <input
                            type="text"
                            value={confirmedBy}
                            onChange={e => setConfirmedBy(e.target.value)}
                            placeholder="Inspector name"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Confirmation Method</label>
                          <select
                            value={confirmationMethod}
                            onChange={e => setConfirmationMethod(e.target.value)}
                            className={inputClass}
                          >
                            <option value="OGI">OGI Camera (No Visible Plume)</option>
                            <option value="Method 21">Method 21 FID/TVA (&lt; 500 ppm)</option>
                            <option value="Soap Bubble Test">Soap Bubble Solution (No Bubbles)</option>
                          </select>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end pt-2">
                        <div>
                          <label className={labelClass}>Post-Repair Instrument Reading</label>
                          <div className="flex gap-1.5">
                            <input
                              type="number"
                              step="any"
                              value={confirmationReading}
                              onChange={e => setConfirmationReading(e.target.value)}
                              className={`${inputClass} flex-1`}
                            />
                            <select
                              value={confirmationUnit}
                              onChange={e => setConfirmationUnit(e.target.value)}
                              className={`${inputClass} !w-24 shrink-0 px-2.5`}
                            >
                              <option value="ppm">ppm</option>
                              <option value="scfh">scfh</option>
                            </select>
                          </div>
                        </div>

                        <div className="flex flex-wrap sm:flex-nowrap gap-2">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setConfirmationPassed(true);
                              setHasRecordedConfirmation(true);
                              setStatus('repaired');
                              void handleSave({
                                statusOverride: 'repaired',
                                confirmationPassedOverride: true,
                              });
                            }}
                            className="flex-1 py-2.5 px-3.5 rounded-lg text-xs font-semibold bg-teal-600 hover:bg-teal-500 text-white shadow-sm transition-colors disabled:opacity-50"
                          >
                            Confirm Leak-Free &amp; Close
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setConfirmationPassed(false);
                              setHasRecordedConfirmation(true);
                              setRepairedDate('');
                              setRepairedBy('');
                              setRepairMethod('');
                              setStatus('repair_attempted');
                              void handleSave({
                                statusOverride: 'repair_attempted',
                                confirmationPassedOverride: false,
                              });
                            }}
                            className="py-2.5 px-3 rounded-lg text-xs font-semibold border border-rose-500/30 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition-colors disabled:opacity-50"
                          >
                            Failed — Rework
                          </button>
                        </div>
                      </div>
                    </div>
                  </section>
                )}

                {activeTab === 'dor' && (
                  <section className={cardClass}>
                    <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06] flex items-center justify-between gap-2 flex-wrap">
                      <div>
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <ShieldAlert className="w-4 h-4 text-purple-500" />
                          Delay of Repair (DOR) Governance
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                          Original {computedDeadlines.finalRepairDays}-day repair deadline applies until approved. Approved DOR extends deadline to{' '}
                          <strong className="text-slate-700 dark:text-slate-200">
                            {formatDate(computedDeadlines.dorExtendedDueDate)}
                          </strong>
                          .
                        </p>
                      </div>
                      <span className="text-[11px] font-semibold px-2.5 py-1 rounded-md bg-purple-500/15 text-purple-700 dark:text-purple-300">
                        DOR: {dorStatus.toUpperCase()}
                      </span>
                    </div>

                    <div className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className={labelClass}>DOR Regulatory Reason Code</label>
                          <select
                            value={dorReasonCode}
                            onChange={e => setDorReasonCode(e.target.value)}
                            className={inputClass}
                          >
                            {LDAR_DOR_REASONS.map(r => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className={labelClass}>Next Planned Facility Shutdown Date (FSD)</label>
                          <input
                            type="date"
                            value={dorPlannedShutdownDate}
                            onChange={e => setDorPlannedShutdownDate(e.target.value)}
                            className={inputClass}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className={labelClass}>Parts Purchase Order / Tracking #</label>
                          <input
                            type="text"
                            value={dorPartsOrderNumber}
                            onChange={e => setDorPartsOrderNumber(e.target.value)}
                            placeholder="PO-88412"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Expected Parts Delivery Date (ETA)</label>
                          <input
                            type="date"
                            value={dorPartsEta}
                            onChange={e => setDorPartsEta(e.target.value)}
                            className={inputClass}
                          />
                        </div>
                      </div>

                      <div>
                        <label className={labelClass}>Technical Justification for CEDRI Annual Report</label>
                        <textarea
                          rows={3}
                          value={dorJustification}
                          onChange={e => setDorJustification(e.target.value)}
                          placeholder="Explain why immediate repair requires process unit blowdown/shutdown or why replacement parts are unavailable..."
                          className={inputClass}
                        />
                      </div>

                      {canApproveDor && (
                        <div>
                          <label className={labelClass}>Administrator Review Sign-Off Notes</label>
                          <input
                            type="text"
                            value={dorReviewNotes}
                            onChange={e => setDorReviewNotes(e.target.value)}
                            placeholder="Reviewer sign-off notes..."
                            className={inputClass}
                          />
                        </div>
                      )}

                      {status === 'repaired' ? (
                        <div className="pt-3 border-t border-slate-100 dark:border-white/[0.06] text-xs text-slate-500 dark:text-slate-400">
                          Delay of Repair actions are locked because this leak is confirmed repaired and closed.
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-white/[0.06]">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setDorStatus('pending');
                              setStatus('dor_pending');
                              void handleSave({
                                statusOverride: 'dor_pending',
                                dorStatusOverride: 'pending',
                              });
                            }}
                            className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                          >
                            Submit DOR Request &amp; Save
                          </button>

                          {canApproveDor && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => {
                                  setDorStatus('approved');
                                  setStatus('dor_approved');
                                  void handleSave({
                                    statusOverride: 'dor_approved',
                                    dorStatusOverride: 'approved',
                                  });
                                }}
                                className="px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                              >
                                Approve DOR &amp; Save
                              </button>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => {
                                  setDorStatus('denied');
                                  void handleSave({
                                    dorStatusOverride: 'denied',
                                  });
                                }}
                                className="px-3.5 py-2 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 text-xs font-semibold transition-colors disabled:opacity-50"
                              >
                                Deny DOR
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                )}
              </div>
            </div>

            {/* Right Properties & Compliance Sidebar */}
            <aside
              className={`w-full lg:w-[340px] xl:w-[370px] shrink-0 border-t lg:border-t-0 lg:border-l lg:overflow-y-auto p-5 space-y-5 ${
                darkMode
                  ? 'bg-[#0F1623] border-white/[0.08]'
                  : 'bg-white/80 border-slate-200/90'
              }`}
            >
              {/* Lifecycle Stage Pipeline */}
              <div
                data-tour="ldar-leak-stages"
                className={`rounded-xl border p-4 space-y-3 ${
                  darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Lifecycle Stage
                  </span>
                  <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Step {statusMeta.stage} of 4
                  </span>
                </div>
                <div className="space-y-1.5">
                  {stages.map(item => {
                    const reached = statusMeta.stage >= item.step;
                    const isCurrentStage = statusMeta.stage === item.step;
                    const isDor = item.step === 2 && (status === 'dor_pending' || status === 'dor_approved');
                    return (
                      <button
                        key={item.step}
                        type="button"
                        onClick={() => setActiveTab(item.targetTab)}
                        className={`w-full flex items-center gap-3 p-2.5 rounded-lg text-left transition-colors border ${
                          isCurrentStage
                            ? isDor
                              ? 'bg-purple-500/10 border-purple-500/30'
                              : 'bg-teal-500/10 border-teal-500/30'
                            : 'border-transparent hover:bg-slate-100/70 dark:hover:bg-white/[0.04]'
                        }`}
                      >
                        <div
                          className={`w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 ${
                            isDor
                              ? 'bg-purple-600 text-white'
                              : reached
                                ? 'bg-teal-600 text-white'
                                : darkMode
                                  ? 'bg-[#182234] text-slate-400 border border-white/[0.1]'
                                  : 'bg-slate-100 text-slate-500 border border-slate-200'
                          }`}
                        >
                          {statusMeta.stage > item.step || status === 'repaired' ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : (
                            item.step
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {item.label}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {item.sublabel}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Strictest Regulatory Deadlines */}
              <div
                className={`rounded-xl border p-4 space-y-3 ${
                  darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-teal-500" />
                    Compliance Deadlines
                  </span>
                </div>
                <div className="space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2 py-1 border-b border-slate-100 dark:border-white/[0.06]">
                    <span className="text-slate-500 dark:text-slate-400">Governing Rule</span>
                    <span className="font-semibold text-teal-600 dark:text-teal-400 text-right">
                      {computedDeadlines.governingRule}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-1 border-b border-slate-100 dark:border-white/[0.06]">
                    <span className="text-slate-500 dark:text-slate-400">
                      First Attempt ({computedDeadlines.faarDays}d)
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatDate(computedDeadlines.faarDueDate)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-1 border-b border-slate-100 dark:border-white/[0.06]">
                    <span className="text-slate-500 dark:text-slate-400">
                      Final Repair ({computedDeadlines.finalRepairDays}d)
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatDate(computedDeadlines.finalRepairDueDate)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 py-1">
                    <span className="text-slate-500 dark:text-slate-400">Re-Monitor Due</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatDate(computedDeadlines.confirmationDueDate)}
                    </span>
                  </div>
                  {(dorStatus === 'pending' || dorStatus === 'approved') && (
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-white/[0.06]">
                      <span className="text-purple-600 dark:text-purple-400 font-medium">DOR Extended</span>
                      <span className="font-semibold text-purple-600 dark:text-purple-300">
                        {formatDate(computedDeadlines.dorExtendedDueDate)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Subpart W Emissions Estimate */}
              <div
                className={`rounded-xl border p-4 space-y-2.5 ${
                  darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                }`}
              >
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Gauge className="w-3.5 h-3.5 text-amber-500" />
                  Subpart W Est. Emissions
                </span>
                <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                  <div
                    className={`rounded-lg p-2.5 border ${
                      darkMode ? 'bg-[#182234]/70 border-white/[0.07]' : 'bg-slate-50 border-slate-200/80'
                    }`}
                  >
                    <div className="text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Leak Rate
                    </div>
                    <div className="text-sm font-bold text-amber-600 dark:text-amber-400 mt-0.5">
                      {emissionsEstimate.scfh} scfh
                    </div>
                  </div>
                  <div
                    className={`rounded-lg p-2.5 border ${
                      darkMode ? 'bg-[#182234]/70 border-white/[0.07]' : 'bg-slate-50 border-slate-200/80'
                    }`}
                  >
                    <div className="text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Annualized
                    </div>
                    <div className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                      {emissionsEstimate.mtCo2ePerYear} <span className="text-[11px] font-medium">MT CO2e</span>
                    </div>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {flowRateValue.trim()
                    ? `Calculated from measured ${flowRateValue} ${flowRateUnit} reading.`
                    : `Using EPA Subpart W default factor for ${componentType} (${gasStreamType}).`}
                </p>
              </div>

              {/* Progressive-Disclosure Applicable Regulations */}
              <div
                className={`rounded-xl border p-4 space-y-3 ${
                  darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-teal-500" />
                    Applicable Rules ({selectedRegulations.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowAllRegulations(prev => !prev)}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline"
                  >
                    <span>{showAllRegulations ? 'Done' : 'Edit rules'}</span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform ${showAllRegulations ? 'rotate-180' : ''}`}
                    />
                  </button>
                </div>

                {!showAllRegulations ? (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedRegulations.map(code => {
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
                  <div className="space-y-2">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Select all federal &amp; state programs governing this component. Strictest repair SLA auto-enforces.
                    </p>
                    <div className="flex flex-wrap gap-1.5 max-h-60 overflow-y-auto pr-1">
                      {LDAR_REGULATIONS_CATALOG.map(reg => {
                        const active = selectedRegulations.includes(reg.code);
                        return (
                          <button
                            key={reg.code}
                            type="button"
                            onClick={() => toggleRegulation(reg.code)}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors text-left ${
                              active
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
                  </div>
                )}
              </div>
            </aside>
          </div>

          {/* Mobile Sticky Action Footer */}
          <div
            className={`sm:hidden px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t flex items-center justify-between gap-2 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div>
              {existingLeak && onDeleted && (
                <button
                  type="button"
                  disabled={deleting || saving}
                  onClick={handleDelete}
                  className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400"
                >
                  <Trash2 className="w-4 h-4" />
                  {deleting ? '...' : 'Delete'}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleRequestClose}
                className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold disabled:opacity-50"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {existingLeak ? 'Save Changes' : 'Save Leak'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
