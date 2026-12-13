import { useState, useEffect, useMemo, useRef } from 'react';
import { withWalkthroughDemoRecords } from '../utils/ldarWalkthroughDemo';
import {
  X,
  Wind,
  CloudSun,
  Camera,
  CheckCircle2,
  AlertTriangle,
  Flame,
  Plus,
  Loader2,
  ShieldCheck,
  Navigation,
  Sparkles,
  Zap,
  SlidersHorizontal,
  Search,
  ChevronRight,
  Link2,
  FileText,
  Clock,
  CloudOff,
  Trash2,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import LDARLeakModal from './LDARLeakModal';
import {
  supabase,
  type Facility,
  type LDARSurvey,
  type LDARSurveyMethod,
  type LDARSurveyReason,
  type LDARLeak,
  type LDAREquipmentCertification,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAuth } from '../contexts/AuthContext';
import {
  LDAR_SURVEY_METHODS,
  LDAR_FREQUENCY_DAYS,
  addDaysToIso,
  getLdarPlanFileHref,
  getLeakStatusMeta,
  getTodayInAccountTimeZone,
  loadLdarShiftPrefs,
  saveLdarShiftPrefs,
  normalizeLdarInventory,
  resolveEffectiveAvoFrequency,
} from '../utils/ldar';
import { formatDate, instantToZonedParts, zonedPartsToInstant } from '../utils/dateUtils';
import {
  enqueueLdarMediaUpload,
  attachRecordIdToQueuedMedia,
  removeQueuedLdarMedia,
  getLdarMediaForRecord,
  isLikelyOfflineError,
} from '../lib/ldarOfflineMedia';
import {
  cacheAccountLdarEquipment,
  enqueueFacilityPatch,
  enqueueLdarSurveyDelete,
  enqueueLdarSurveySave,
  generateOfflineUuid,
  getCachedAccountLdarEquipment,
  getCachedAccountLdarLeaks,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeLdarLeaksWithOfflineQueue,
} from '../lib/offlineSyncEngine';

interface LDARSurveyModalProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: string;
  userId: string;
  defaultInspectorName?: string;
  facility?: Facility | null;
  facilities?: Facility[];
  existingSurvey?: LDARSurvey | null;
  initialSubFacilityName?: string | null;
  onSaved: (survey: LDARSurvey, facilityPatch?: Partial<Facility>) => void;
  onDeleted?: (deletedSurveyId: string) => void;
}

function degreesToCompass(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(((deg % 360) / 45)) % 8];
}

function wmoCodeToSky(code: number): string {
  if (code === 0) return 'Clear';
  if (code <= 2) return 'Partly Cloudy';
  if (code === 3) return 'Overcast';
  if (code >= 45 && code <= 48) return 'Fog';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 51) return 'Rain';
  return 'Clear';
}

export default function LDARSurveyModal({
  isOpen,
  onClose,
  accountId,
  userId,
  defaultInspectorName = '',
  facility: initialFacility,
  facilities = [],
  existingSurvey = null,
  initialSubFacilityName = null,
  onSaved,
  onDeleted,
}: LDARSurveyModalProps) {
  const { darkMode } = useDarkMode();
  const { user: authUser, supabaseUser } = useAuth();
  const shiftPrefs = useMemo(() => loadLdarShiftPrefs(accountId), [accountId]);
  const resolvedDefaultInspector =
    defaultInspectorName.trim() ||
    shiftPrefs.inspectorName ||
    authUser?.fullName?.trim() ||
    authUser?.email?.split('@')[0] ||
    supabaseUser?.email?.split('@')[0] ||
    'Field Inspector';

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
    existingSurvey?.facility_id || initialFacility?.id || facilities[0]?.id || '',
  );
  const [entryMode, setEntryMode] = useState<'quick' | 'full'>(
    existingSurvey ? 'full' : 'quick',
  );

  const activeFacility = useMemo(() => {
    if (initialFacility && initialFacility.id === selectedFacilityId) return initialFacility;
    return facilities.find(f => f.id === selectedFacilityId) || initialFacility || null;
  }, [facilities, initialFacility, selectedFacilityId]);

  const todayIso = getTodayInAccountTimeZone();
  const nowLocalTime = instantToZonedParts(new Date()).time || new Date().toTimeString().slice(0, 5);

  // Header / General fields
  const matchedInitialSub = useMemo(() => {
    if (!initialSubFacilityName || !activeFacility?.ldar_equipment_inventory?.sub_facilities) return null;
    return (
      activeFacility.ldar_equipment_inventory.sub_facilities.find(
        sf => sf.name.trim().toLowerCase() === initialSubFacilityName.trim().toLowerCase(),
      ) || null
    );
  }, [activeFacility, initialSubFacilityName]);

  const [surveyMethod, setSurveyMethod] = useState<LDARSurveyMethod>(
    existingSurvey?.survey_method || matchedInitialSub?.method || activeFacility?.ldar_primary_method || 'OGI',
  );
  const [surveyReason, setSurveyReason] = useState<LDARSurveyReason>(
    existingSurvey?.survey_reason || 'Routine',
  );
  const [subFacilityName, setSubFacilityName] = useState(
    existingSurvey?.sub_facility_name || initialSubFacilityName || '',
  );
  const [inspectorName, setInspectorName] = useState(
    existingSurvey?.inspector_name || resolvedDefaultInspector,
  );
  const [additionalInspectorsText, setAdditionalInspectorsText] = useState(
    existingSurvey
      ? (existingSurvey.additional_inspectors || []).join(', ')
      : shiftPrefs.additionalInspectorsText || '',
  );
  const [surveyDate, setSurveyDate] = useState(existingSurvey?.survey_date || todayIso);

  // Regulatory minimum-interval guard (40 CFR 60.5397a/b): warn if a Routine
  // survey is logged before the facility's earliest allowed window date.
  const earlyWindowWarning = useMemo(() => {
    if (!activeFacility || existingSurvey || surveyReason !== 'Routine' || !surveyDate) {
      return null;
    }
    const trimmedSub = subFacilityName.trim().toLowerCase();
    const matchedSub =
      trimmedSub && Array.isArray(activeFacility.ldar_equipment_inventory?.sub_facilities)
        ? activeFacility.ldar_equipment_inventory.sub_facilities.find(
            sf => sf.name.trim().toLowerCase() === trimmedSub,
          )
        : null;

    let lastSurveyDate: string | null = null;
    let earliestWindow: string | null = null;

    if (matchedSub) {
      const subFreq = matchedSub.frequency || activeFacility.ldar_survey_frequency || 'quarterly';
      if (subFreq === 'exempt') return null;
      lastSurveyDate = matchedSub.last_survey_date || null;
      if (lastSurveyDate) {
        const cfg = LDAR_FREQUENCY_DAYS[subFreq] || LDAR_FREQUENCY_DAYS.quarterly;
        earliestWindow = addDaysToIso(lastSurveyDate, cfg.windowOpenDays);
      }
    } else {
      const freq = activeFacility.ldar_survey_frequency || 'quarterly';
      if (freq === 'exempt') return null;
      const isSecondaryAvo =
        surveyMethod === 'AVO' && (activeFacility.ldar_primary_method || 'OGI') !== 'AVO';
      if (isSecondaryAvo) {
        const avoFreq = resolveEffectiveAvoFrequency(activeFacility);
        if (!avoFreq) return null;
        lastSurveyDate = activeFacility.ldar_last_avo_date || activeFacility.ldar_last_survey_date || null;
        if (lastSurveyDate) {
          const avoCfg = LDAR_FREQUENCY_DAYS[avoFreq] || LDAR_FREQUENCY_DAYS.bi_monthly;
          earliestWindow = addDaysToIso(lastSurveyDate, avoCfg.windowOpenDays);
        }
      } else {
        lastSurveyDate = activeFacility.ldar_last_survey_date || null;
        earliestWindow =
          activeFacility.ldar_earliest_window_date ||
          (lastSurveyDate
            ? addDaysToIso(
                lastSurveyDate,
                (LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly).windowOpenDays,
              )
            : null);
      }
    }

    if (!earliestWindow || surveyDate >= earliestWindow) return null;
    return { earliestWindow, lastSurveyDate };
  }, [activeFacility, existingSurvey, subFacilityName, surveyDate, surveyMethod, surveyReason]);
  const [startTime, setStartTime] = useState(() => {
    if (existingSurvey?.started_at) {
      const zonedTime = instantToZonedParts(existingSurvey.started_at).time;
      if (zonedTime) return zonedTime;
      const d = new Date(existingSurvey.started_at);
      if (!Number.isNaN(d.getTime())) return d.toTimeString().slice(0, 5);
    }
    return nowLocalTime;
  });
  const [endTime, setEndTime] = useState(() => {
    if (existingSurvey?.ended_at) {
      const zonedTime = instantToZonedParts(existingSurvey.ended_at).time;
      if (zonedTime) return zonedTime;
      const d = new Date(existingSurvey.ended_at);
      if (!Number.isNaN(d.getTime())) return d.toTimeString().slice(0, 5);
    }
    return '';
  });

  // Equipment & Appendix K Daily QA
  const [equipmentCatalog, setEquipmentCatalog] = useState<LDAREquipmentCertification[]>([]);
  const [equipmentId, setEquipmentId] = useState(
    existingSurvey?.equipment_id || shiftPrefs.equipmentId || '',
  );
  const [cameraModel, setCameraModel] = useState(
    existingSurvey?.camera_model || shiftPrefs.cameraModel || 'FLIR GF320',
  );
  const [cameraSerial, setCameraSerial] = useState(
    existingSurvey?.camera_serial || shiftPrefs.cameraSerial || '',
  );
  const [dailyQaCompleted, setDailyQaCompleted] = useState(
    existingSurvey?.daily_qa_completed ?? true,
  );
  const [dailyQaMode, setDailyQaMode] = useState<'operating_envelope' | 'field_check'>(
    existingSurvey?.daily_qa_mode || shiftPrefs.dailyQaMode || 'operating_envelope',
  );
  const [deltaTF, setDeltaTF] = useState<string>(
    existingSurvey?.delta_t_f != null ? String(existingSurvey.delta_t_f) : shiftPrefs.deltaTF || '5.0',
  );
  const [maxViewingDistanceFt, setMaxViewingDistanceFt] = useState<string>(
    existingSurvey?.max_viewing_distance_ft != null
      ? String(existingSurvey.max_viewing_distance_ft)
      : shiftPrefs.maxViewingDistanceFt || '25',
  );
  const [qaGasFlowGhr, setQaGasFlowGhr] = useState<string>(
    existingSurvey?.qa_gas_flow_rate_ghr != null
      ? String(existingSurvey.qa_gas_flow_rate_ghr)
      : shiftPrefs.qaGasFlowGhr || '60',
  );
  const [qaVideoReference, setQaVideoReference] = useState(
    existingSurvey?.qa_video_reference || shiftPrefs.qaVideoReference || '',
  );

  // Weather Observations
  const [tempStartF, setTempStartF] = useState<string>(
    existingSurvey?.temp_start_f != null ? String(existingSurvey.temp_start_f) : '',
  );
  const [tempEndF, setTempEndF] = useState<string>(
    existingSurvey?.temp_end_f != null ? String(existingSurvey.temp_end_f) : '',
  );
  const [humidityPct, setHumidityPct] = useState<string>(
    existingSurvey?.humidity_pct != null ? String(existingSurvey.humidity_pct) : '',
  );
  const [windAvgMph, setWindAvgMph] = useState<string>(
    existingSurvey?.wind_speed_avg_mph != null ? String(existingSurvey.wind_speed_avg_mph) : '',
  );
  const [windMaxMph, setWindMaxMph] = useState<string>(
    existingSurvey?.wind_speed_max_mph != null ? String(existingSurvey.wind_speed_max_mph) : '',
  );
  const [windDirection, setWindDirection] = useState(existingSurvey?.wind_direction || 'S');
  const [skyConditions, setSkyConditions] = useState(existingSurvey?.sky_conditions || 'Clear');
  const [fetchingWeather, setFetchingWeather] = useState(false);

  // Deviations, Photo & Notes
  const [deviatedFromPlan, setDeviatedFromPlan] = useState(
    existingSurvey?.deviated_from_plan ?? false,
  );
  const [deviationJustification, setDeviationJustification] = useState(
    existingSurvey?.deviation_justification || '',
  );
  const [sitePhotoUrl, setSitePhotoUrl] = useState(existingSurvey?.site_photo_url || '');
  const [queuedSitePhoto, setQueuedSitePhoto] = useState<{ id: string; previewUrl: string; fileName: string } | null>(null);
  const sessionEnqueuedMediaIdsRef = useRef<Set<string>>(new Set());
  const didCommitSaveRef = useRef(false);
  const didAutoSelectEquipmentRef = useRef(Boolean(existingSurvey?.equipment_id || shiftPrefs.equipmentId));
  const objectUrlsRef = useRef<string[]>([]);
  const [showSitePhotoUrlInput, setShowSitePhotoUrlInput] = useState(false);
  const [notes, setNotes] = useState(existingSurvey?.notes || '');
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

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

  // Facility Leaks & Inline Tagging
  const [facilityLeaks, setFacilityLeaks] = useState<LDARLeak[]>([]);
  const [sessionTaggedLeaks, setSessionTaggedLeaks] = useState<LDARLeak[]>([]);
  const [deletedExistingLeaksCount, setDeletedExistingLeaksCount] = useState(0);
  const [sessionRepairedIds, setSessionRepairedIds] = useState<Set<string>>(new Set());
  const [showLeakModal, setShowLeakModal] = useState(false);
  const [editingLeak, setEditingLeak] = useState<LDARLeak | null>(null);
  const [leakModalInitialTab, setLeakModalInitialTab] = useState<'details' | 'repair' | 'confirm' | 'dor'>('details');

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);

  const facilityInventory = useMemo(
    () => normalizeLdarInventory(activeFacility?.ldar_equipment_inventory),
    [activeFacility?.ldar_equipment_inventory],
  );

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !showLeakModal && !saving) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (isDirty && !window.confirm('Discard unsaved survey changes?')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, showLeakModal, saving, isDirty, onClose]);

  const handleSelectFacility = (nextId: string) => {
    if (nextId === selectedFacilityId) return;
    if (
      sessionTaggedLeaks.length > 0 &&
      !window.confirm(
        'Switching facilities will detach leaks already tagged in this survey session. Continue?',
      )
    ) {
      return;
    }
    setSelectedFacilityId(nextId);
    setIsDirty(true);
    if (!existingSurvey) {
      const nextFac = facilities.find(f => f.id === nextId);
      if (nextFac?.ldar_primary_method) {
        setSurveyMethod(nextFac.ldar_primary_method);
      }
      setSubFacilityName('');
      setSessionTaggedLeaks([]);
      setSessionRepairedIds(new Set());
    }
  };

  useEffect(() => {
    if (!isOpen || !existingSurvey?.id) return;
    let active = true;
    void getLdarMediaForRecord(existingSurvey.id).then(items => {
      if (!active) return;
      const siteItem = items.find(i => i.target === 'site_photo');
      if (siteItem?.blob) {
        const previewUrl = URL.createObjectURL(siteItem.blob);
        objectUrlsRef.current.push(previewUrl);
        setQueuedSitePhoto({ id: siteItem.id, previewUrl, fileName: siteItem.fileName });
      }
    });
    return () => { active = false; };
  }, [isOpen, existingSurvey?.id]);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    let cancelled = false;
    void (async () => {
      const cached = await getCachedAccountLdarEquipment(accountId);
      if (!cancelled && cached.length > 0) {
        const filtered = cached.filter(
          c => c.item_category === 'ogi_camera' || c.item_category === 'method21_analyzer',
        );
        setEquipmentCatalog(filtered);
        if (!existingSurvey && !didAutoSelectEquipmentRef.current && filtered.length > 0) {
          didAutoSelectEquipmentRef.current = true;
          setEquipmentId(filtered[0].id);
          setCameraModel(filtered[0].model || filtered[0].name);
          setCameraSerial(filtered[0].serial_number || '');
        }
      }
      if (isOfflineNow()) return;
      const { data } = await supabase
        .from('ldar_equipment_certifications')
        .select('*')
        .eq('account_id', accountId)
        .in('item_category', ['ogi_camera', 'method21_analyzer'])
        .order('name');
      if (!cancelled && data) {
        const items = withWalkthroughDemoRecords(
          accountId,
          'certifications',
          data as LDAREquipmentCertification[],
        ).filter(i => i.item_category === 'ogi_camera' || i.item_category === 'method21_analyzer');
        setEquipmentCatalog(items);
        void cacheAccountLdarEquipment(accountId, data as LDAREquipmentCertification[]);
        if (!existingSurvey && !didAutoSelectEquipmentRef.current && items.length > 0) {
          didAutoSelectEquipmentRef.current = true;
          setEquipmentId(items[0].id);
          setCameraModel(items[0].model || items[0].name);
          setCameraSerial(items[0].serial_number || '');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [isOpen, accountId, existingSurvey]);

  useEffect(() => {
    if (!isOpen || !selectedFacilityId) return;
    let cancelled = false;
    void (async () => {
      const cachedAll = await getCachedAccountLdarLeaks(accountId);
      const localMerged = await mergeLdarLeaksWithOfflineQueue(accountId, cachedAll, selectedFacilityId);
      if (!cancelled && localMerged.length > 0) {
        setFacilityLeaks(localMerged);
        if (!existingSurvey && localMerged.some(l => l.status !== 'repaired')) {
          setEntryMode('full');
        }
      }
      if (isOfflineNow()) return;
      const { data } = await supabase
        .from('ldar_leaks')
        .select('*')
        .eq('facility_id', selectedFacilityId)
        .order('detected_at', { ascending: false });
      if (!cancelled && data) {
        const loaded = withWalkthroughDemoRecords(
          accountId,
          'leaks',
          await mergeLdarLeaksWithOfflineQueue(accountId, data as LDARLeak[], selectedFacilityId),
          selectedFacilityId,
        );
        if (!cancelled) {
          setFacilityLeaks(loaded);
          if (!existingSurvey && loaded.some(l => l.status !== 'repaired')) {
            setEntryMode('full');
          }
        }
      }
    })();
    return () => { cancelled = true; };
  }, [isOpen, accountId, selectedFacilityId, existingSurvey]);

  // Auto-fetch live site weather from GPS when opening a new survey
  useEffect(() => {
    if (!isOpen || existingSurvey || isOfflineNow()) return;
    if (!activeFacility?.latitude || !activeFacility?.longitude) return;
    let cancelled = false;
    setFetchingWeather(true);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${activeFacility.latitude}&longitude=${activeFacility.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph`;
    fetch(url)
      .then(r => (r.ok ? r.json() : null))
      .then(json => {
        if (cancelled || !json?.current) return;
        const cur = json.current;
        const t = Math.round(cur.temperature_2m);
        setTempStartF(String(t));
        setTempEndF(String(t));
        setHumidityPct(String(Math.round(cur.relative_humidity_2m)));
        setWindAvgMph(String(Number(cur.wind_speed_10m).toFixed(1)));
        setWindMaxMph(String(Number(cur.wind_gusts_10m ?? cur.wind_speed_10m).toFixed(1)));
        setWindDirection(degreesToCompass(cur.wind_direction_10m ?? 180));
        setSkyConditions(wmoCodeToSky(cur.weather_code ?? 0));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setFetchingWeather(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, existingSurvey, activeFacility?.id, activeFacility?.latitude, activeFacility?.longitude]);

  if (!isOpen) return null;

  const openFacilityLeaks = facilityLeaks.filter(l => l.status !== 'repaired');
  const annotatedWalkingPathUrl = activeFacility ? getLdarPlanFileHref(activeFacility) : null;

  const handleAutoFillWeather = async () => {
    if (!activeFacility?.latitude || !activeFacility?.longitude) {
      setError('Facility does not have GPS coordinates on file to auto-fetch weather.');
      return;
    }
    setFetchingWeather(true);
    setError(null);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${activeFacility.latitude}&longitude=${activeFacility.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph`;
      const res = await fetch(url);
      if (!res.ok) throw new Error('Weather service unavailable');
      const json = await res.json();
      const cur = json.current;
      if (cur) {
        const t = Math.round(cur.temperature_2m);
        if (!tempStartF) setTempStartF(String(t));
        setTempEndF(String(t));
        setHumidityPct(String(Math.round(cur.relative_humidity_2m)));
        setWindAvgMph(String(Number(cur.wind_speed_10m).toFixed(1)));
        setWindMaxMph(String(Number(cur.wind_gusts_10m ?? cur.wind_speed_10m).toFixed(1)));
        setWindDirection(degreesToCompass(cur.wind_direction_10m ?? 180));
        setSkyConditions(wmoCodeToSky(cur.weather_code ?? 0));
      }
    } catch {
      setError('Could not fetch live weather — please enter field observations manually.');
    } finally {
      setFetchingWeather(false);
    }
  };

  const handleUploadSitePhoto = async (file: File) => {
    if (!selectedFacilityId) return;
    if (file.size > 25 * 1024 * 1024) {
      setError('Site photo exceeds 25 MB upload limit.');
      return;
    }
    setUploadingPhoto(true);
    setError(null);

    const queueOffline = async () => {
      if (queuedSitePhoto && sessionEnqueuedMediaIdsRef.current.has(queuedSitePhoto.id)) {
        sessionEnqueuedMediaIdsRef.current.delete(queuedSitePhoto.id);
        await removeQueuedLdarMedia(queuedSitePhoto.id);
      }
      const { id, previewUrl } = await enqueueLdarMediaUpload({
        accountId,
        facilityId: selectedFacilityId,
        recordTable: 'ldar_surveys',
        recordId: null,
        target: 'site_photo',
        file,
      });
      sessionEnqueuedMediaIdsRef.current.add(id);
      objectUrlsRef.current.push(previewUrl);
      setQueuedSitePhoto({ id, previewUrl, fileName: file.name });
      setSitePhotoUrl('');
      setIsDirty(true);
    };

    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await queueOffline();
        return;
      }
      const ext = (file.name.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'jpg').toLowerCase();
      const path = `${accountId}/surveys/${selectedFacilityId}/${Date.now()}-site.${ext}`;
      const { error: upErr } = await supabase.storage
        .from('ldar-site-plans')
        .upload(path, file, { upsert: true });
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from('ldar-site-plans').getPublicUrl(path);
      if (queuedSitePhoto) {
        await removeQueuedLdarMedia(queuedSitePhoto.id);
        setQueuedSitePhoto(null);
      }
      setSitePhotoUrl(pub.publicUrl);
      setIsDirty(true);
    } catch (err) {
      if (isLikelyOfflineError(err)) {
        try {
          await queueOffline();
          return;
        } catch {
          // fall through
        }
      }
      setError(err instanceof Error ? err.message : 'Unable to upload site photo.');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleSave = async (targetStatus: 'draft' | 'completed') => {
    if (!selectedFacilityId) {
      setError('Please select a facility.');
      return;
    }
    if (!inspectorName.trim()) {
      setError('Inspector name is required.');
      return;
    }
    if (deviatedFromPlan && !deviationJustification.trim()) {
      setError('Please enter a justification for deviating from the monitoring plan.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const effectiveStartTime = startTime || '08:00';
      const effectiveEndTime =
        endTime || instantToZonedParts(new Date()).time || new Date().toTimeString().slice(0, 5);
      const startedInstant = zonedPartsToInstant(surveyDate, effectiveStartTime);
      const endedInstant =
        targetStatus === 'completed' ? zonedPartsToInstant(surveyDate, effectiveEndTime) : null;

      const leaksFoundCount =
        existingSurvey != null
          ? Math.max(
              0,
              existingSurvey.leaks_found_count - deletedExistingLeaksCount + sessionTaggedLeaks.length,
            )
          : sessionTaggedLeaks.length;
      const leaksRepairedCount =
        existingSurvey != null
          ? (existingSurvey.leaks_repaired_during_survey || 0) + sessionRepairedIds.size
          : sessionRepairedIds.size;

      const payload = {
        account_id: accountId,
        facility_id: selectedFacilityId,
        sub_facility_name: subFacilityName.trim() || null,
        survey_method: surveyMethod,
        survey_reason: surveyReason,
        status: targetStatus,
        inspector_name: inspectorName.trim(),
        additional_inspectors: additionalInspectorsText
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
        survey_date: surveyDate,
        started_at: startedInstant.toISOString(),
        ended_at: endedInstant ? endedInstant.toISOString() : null,
        equipment_id: equipmentId || null,
        camera_model: cameraModel.trim() || null,
        camera_serial: cameraSerial.trim() || null,
        daily_qa_completed: dailyQaCompleted,
        daily_qa_mode: dailyQaMode,
        delta_t_f: deltaTF !== '' ? Number(deltaTF) : null,
        max_viewing_distance_ft: maxViewingDistanceFt !== '' ? Number(maxViewingDistanceFt) : null,
        qa_gas_flow_rate_ghr: qaGasFlowGhr !== '' ? Number(qaGasFlowGhr) : null,
        qa_video_reference: qaVideoReference.trim() || null,
        temp_start_f: tempStartF !== '' ? Number(tempStartF) : null,
        temp_end_f: tempEndF !== '' ? Number(tempEndF) : null,
        humidity_pct: humidityPct !== '' ? Number(humidityPct) : null,
        wind_speed_avg_mph: windAvgMph !== '' ? Number(windAvgMph) : null,
        wind_speed_max_mph: windMaxMph !== '' ? Number(windMaxMph) : null,
        wind_direction: windDirection || null,
        sky_conditions: skyConditions || 'Clear',
        deviated_from_plan: deviatedFromPlan,
        deviation_justification: deviatedFromPlan ? deviationJustification.trim() : null,
        leaks_found_count: leaksFoundCount,
        leaks_repaired_during_survey: leaksRepairedCount,
        site_photo_url: sitePhotoUrl.trim() || null,
        notes: notes.trim() || null,
        updated_at: new Date().toISOString(),
      };

      // Compute facility / sub-facility schedule patch when a Routine/Initial survey completes
      let facilityPatch: Partial<Facility> | undefined;
      const trimmedSub = subFacilityName.trim();
      if (
        targetStatus === 'completed' &&
        (surveyReason === 'Routine' || surveyReason === 'Initial') &&
        activeFacility
      ) {
        const currentInv = normalizeLdarInventory(activeFacility.ldar_equipment_inventory);
        const subIdx =
          trimmedSub && Array.isArray(currentInv.sub_facilities)
            ? currentInv.sub_facilities.findIndex(
                sf => sf.name.trim().toLowerCase() === trimmedSub.toLowerCase(),
              )
            : -1;

        if (subIdx >= 0 && Array.isArray(currentInv.sub_facilities)) {
          // Scoped sub-facility survey: roll forward that sub-facility's schedule
          // without pushing out the whole parent pad's due date.
          const targetSub = currentInv.sub_facilities[subIdx];
          if (!targetSub.last_survey_date || surveyDate >= targetSub.last_survey_date) {
            const subFreq = targetSub.frequency || activeFacility.ldar_survey_frequency || 'quarterly';
            const subNextDue =
              subFreq === 'exempt'
                ? null
                : addDaysToIso(
                    surveyDate,
                    (LDAR_FREQUENCY_DAYS[subFreq] || LDAR_FREQUENCY_DAYS.quarterly).dueDays,
                  );
            const updatedSubs = currentInv.sub_facilities.map((sf, idx) =>
              idx === subIdx
                ? { ...sf, last_survey_date: surveyDate, next_survey_due: subNextDue }
                : sf,
            );
            facilityPatch = {
              ldar_equipment_inventory: {
                ...currentInv,
                sub_facilities: updatedSubs,
              },
            };
          }
        } else if (!trimmedSub) {
          const freq = activeFacility.ldar_survey_frequency || 'quarterly';
          const primaryMethod = activeFacility.ldar_primary_method || 'OGI';
          const isSecondaryAvo = surveyMethod === 'AVO' && primaryMethod !== 'AVO';
          const effAvoFreq = resolveEffectiveAvoFrequency(activeFacility);

          if (isSecondaryAvo) {
            // 60-day / 30-day AVO walk-around: roll forward ONLY the secondary AVO clock
            // without overwriting the primary 90-day / 180-day OGI camera deadline.
            const prevAvo = activeFacility.ldar_last_avo_date || activeFacility.ldar_last_survey_date || null;
            if (!prevAvo || surveyDate >= prevAvo) {
              const avoFreq = effAvoFreq || 'bi_monthly';
              const avoCfg = LDAR_FREQUENCY_DAYS[avoFreq] || LDAR_FREQUENCY_DAYS.bi_monthly;
              facilityPatch = {
                ldar_last_avo_date: surveyDate,
                ldar_next_avo_due: freq === 'exempt' ? null : addDaysToIso(surveyDate, avoCfg.dueDays),
              };
            }
          } else if (
            !activeFacility.ldar_last_survey_date ||
            surveyDate >= activeFacility.ldar_last_survey_date
          ) {
            if (freq !== 'exempt') {
              const cfg = LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly;
              const patch: Partial<Facility> = {
                ldar_last_survey_date: surveyDate,
                ldar_next_survey_due: addDaysToIso(surveyDate, cfg.dueDays),
                ldar_earliest_window_date: addDaysToIso(surveyDate, cfg.windowOpenDays),
              };
              // Full-pad OGI visit also satisfies & anchors the secondary bi-monthly AVO clock if newer
              if (
                effAvoFreq &&
                (!activeFacility.ldar_last_avo_date || surveyDate >= activeFacility.ldar_last_avo_date)
              ) {
                const avoCfg = LDAR_FREQUENCY_DAYS[effAvoFreq] || LDAR_FREQUENCY_DAYS.bi_monthly;
                patch.ldar_last_avo_date = surveyDate;
                patch.ldar_next_avo_due = addDaysToIso(surveyDate, avoCfg.dueDays);
              }
              facilityPatch = patch;
            } else {
              facilityPatch = {
                ldar_last_survey_date: surveyDate,
              };
            }
          }
        }
      }

      const saveShiftAndFinish = async (savedSurvey: LDARSurvey) => {
        didCommitSaveRef.current = true;
        sessionEnqueuedMediaIdsRef.current.clear();
        if (queuedSitePhoto) {
          await attachRecordIdToQueuedMedia([queuedSitePhoto.id], savedSurvey.id);
        }

        // Save technician & instrument preferences for subsequent sites today
        saveLdarShiftPrefs(accountId, {
          inspectorName: inspectorName.trim(),
          additionalInspectorsText: additionalInspectorsText.trim(),
          equipmentId,
          cameraModel: cameraModel.trim(),
          cameraSerial: cameraSerial.trim(),
          dailyQaMode,
          deltaTF,
          maxViewingDistanceFt,
          qaGasFlowGhr,
          qaVideoReference: qaVideoReference.trim(),
        });

        onSaved(savedSurvey, facilityPatch);
        onClose();
      };

      const queueSurveyOffline = async () => {
        const localSurveyId = existingSurvey?.id ?? generateOfflineUuid();
        const nowIso = payload.updated_at;
        const offlineAuthUid = supabaseUser?.id ?? authUser?.authUserId ?? null;
        const offlineRowPayload = existingSurvey
          ? payload
          : { ...payload, ...(offlineAuthUid ? { created_by: offlineAuthUid } : {}) };
        const snapshotSurvey: LDARSurvey = {
          ...(offlineRowPayload as unknown as LDARSurvey),
          id: localSurveyId,
          created_at: existingSurvey?.created_at || nowIso,
          updated_at: nowIso,
        };
        await enqueueLdarSurveySave({
          accountId,
          userId: offlineAuthUid || userId,
          facilityId: selectedFacilityId,
          facilityName: activeFacility?.name || 'Facility',
          surveyId: localSurveyId,
          payload: offlineRowPayload,
          snapshotSurvey,
          sessionLeakIds: sessionTaggedLeaks.map(l => l.id),
          facilityPatch,
          isNewOfflineRecord: !existingSurvey,
        });
        if (facilityPatch?.ldar_equipment_inventory) {
          await enqueueFacilityPatch({
            accountId,
            facilityId: selectedFacilityId,
            facilityName: activeFacility?.name || 'Facility',
            patch: { ldar_equipment_inventory: facilityPatch.ldar_equipment_inventory },
            label: `Sub-facility LDAR schedule · ${activeFacility?.name || 'Facility'}`,
          });
        }
        await saveShiftAndFinish(snapshotSurvey);
      };

      if (isOfflineNow()) {
        await queueSurveyOffline();
        return;
      }

      let savedSurvey: LDARSurvey;
      try {
        if (existingSurvey) {
          const { data, error: upErr } = await supabase
            .from('ldar_surveys')
            .update(payload)
            .eq('id', existingSurvey.id)
            .select('*')
            .single();
          if (upErr) throw upErr;
          savedSurvey = data as LDARSurvey;
        } else {
          const { data: authRes } = await supabase.auth.getUser();
          const authUid = authRes?.user?.id ?? null;
          const { data, error: insErr } = await supabase
            .from('ldar_surveys')
            .insert({ ...payload, ...(authUid ? { created_by: authUid } : {}) })
            .select('*')
            .single();
          if (insErr) throw insErr;
          savedSurvey = data as LDARSurvey;
        }

        // Link any leaks tagged during this survey session to savedSurvey.id
        if (sessionTaggedLeaks.length > 0) {
          await supabase
            .from('ldar_leaks')
            .update({ survey_id: savedSurvey.id })
            .in(
              'id',
              sessionTaggedLeaks.map(l => l.id),
            );
        }

        // Persist sub-facility schedule inventory roll-forward on facilities row
        if (facilityPatch?.ldar_equipment_inventory) {
          const { error: invErr } = await supabase
            .from('facilities')
            .update({ ldar_equipment_inventory: facilityPatch.ldar_equipment_inventory })
            .eq('id', selectedFacilityId);
          if (invErr && isOfflineOrNetworkError(invErr)) {
            await enqueueFacilityPatch({
              accountId,
              facilityId: selectedFacilityId,
              facilityName: activeFacility?.name || 'Facility',
              patch: { ldar_equipment_inventory: facilityPatch.ldar_equipment_inventory },
              label: `Sub-facility LDAR schedule · ${activeFacility?.name || 'Facility'}`,
            });
          }
        }
      } catch (saveErr) {
        if (isOfflineOrNetworkError(saveErr)) {
          await queueSurveyOffline();
          return;
        }
        throw saveErr;
      }

      await saveShiftAndFinish(savedSurvey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save LDAR survey.';
      setError(
        /relation .*ldar_surveys.* does not exist/i.test(msg)
          ? 'LDAR database tables are not initialized yet. Please run the LDAR SQL migration in Supabase.'
          : msg,
      );
    } finally {
      setSaving(false);
    }
  };

  const highWindWarning =
    (surveyMethod === 'OGI' || surveyMethod === 'Appendix K OGI') &&
    windMaxMph !== '' &&
    Number(windMaxMph) > 15;

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 sm:p-6 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 sm:p-6 shadow-sm';

  const inputClass = darkMode
    ? 'w-full px-3 py-2 rounded-lg border border-white/[0.11] bg-[#182234] focus:bg-[#1E293B] text-slate-100 placeholder:text-slate-500 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors'
    : 'w-full px-3 py-2 rounded-lg border border-slate-300/90 bg-slate-50/70 focus:bg-white text-slate-900 placeholder:text-slate-400 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/20 transition-colors';

  const labelClass = 'block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5';

  const handleDeleteSurvey = async () => {
    if (!existingSurvey || saving || deleting) return;
    const label = existingSurvey.status === 'draft' ? 'draft LDAR survey' : 'LDAR survey';
    if (!window.confirm(`Delete this ${label} (${existingSurvey.survey_date})? This cannot be undone.`)) {
      return;
    }
    setDeleting(true);
    setError(null);
    const deleteOffline = async () => {
      await enqueueLdarSurveyDelete({
        accountId,
        surveyId: existingSurvey.id,
        facilityName: activeFacility?.name,
      });
      didCommitSaveRef.current = true;
      onDeleted?.(existingSurvey.id);
      onClose();
    };
    try {
      if (isOfflineNow()) {
        await deleteOffline();
        return;
      }
      const { error: delErr } = await supabase
        .from('ldar_surveys')
        .delete()
        .eq('id', existingSurvey.id);
      if (delErr) throw delErr;
      await enqueueLdarSurveyDelete({
        accountId,
        surveyId: existingSurvey.id,
        facilityName: activeFacility?.name,
      });
      didCommitSaveRef.current = true;
      onDeleted?.(existingSurvey.id);
      onClose();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await deleteOffline();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to delete survey.');
    } finally {
      setDeleting(false);
    }
  };

  const handleRequestClose = () => {
    if (saving || deleting) return;
    if ((isDirty || sessionTaggedLeaks.length > 0) && !window.confirm('Discard unsaved LDAR survey entry?')) {
      return;
    }
    onClose();
  };

  return (
    <>
      <ModalPortal>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="LDAR Survey Inspection"
          className="fixed inset-0 z-[1000005] flex items-center justify-center p-0 sm:p-3 lg:p-5 bg-slate-950/75 backdrop-blur-md"
          onClick={handleRequestClose}
        >
          <div
            className={`relative w-full max-w-[1380px] h-[100dvh] sm:h-[calc(100dvh-1.5rem)] lg:h-[calc(100dvh-2.5rem)] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
              darkMode
                ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
                : 'bg-slate-50 border-slate-200/90 text-slate-900'
            }`}
            onClick={e => e.stopPropagation()}
            onChangeCapture={() => setIsDirty(true)}
          >
            {/* Slim Top Workspace Header */}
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
                    <span>LDAR Surveys</span>
                    <ChevronRight className="w-3 h-3 shrink-0 opacity-60" />
                    <span className="truncate font-semibold text-slate-700 dark:text-slate-300">
                      {activeFacility ? activeFacility.name : 'Select Facility'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap mt-0.5">
                    <Wind className="w-4 h-4 text-teal-500 shrink-0" />
                    <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                      {existingSurvey ? 'Edit LDAR Survey' : 'Log LDAR Survey'}
                    </h2>
                    <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                      {surveyMethod}
                    </span>
                  </div>
                </div>
              </div>

              <div className="hidden sm:flex items-center gap-2 shrink-0">
                {existingSurvey && onDeleted && (
                  <button
                    type="button"
                    disabled={saving || deleting}
                    onClick={handleDeleteSurvey}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 text-xs font-semibold transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete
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
                  onClick={() => handleSave('draft')}
                  className="px-3.5 py-1.5 rounded-lg border border-amber-500/40 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-500/10 text-xs font-semibold transition-colors disabled:opacity-50"
                >
                  Save Draft
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSave('completed')}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  Complete LDAR Survey
                </button>
              </div>
            </div>

            {/* Two-Column Workspace Body */}
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
              {/* Left Main Work Canvas */}
              <div className="flex-1 min-w-0 lg:overflow-y-auto p-4 sm:p-6 lg:p-7 space-y-5 max-w-4xl w-full mx-auto">
                {error && (
                  <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                {/* Quick Clean vs Full Details Mode Switcher */}
                {!existingSurvey && (
                  <div
                    data-tour="ldar-survey-entry"
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border ${
                      darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90 shadow-sm'
                    }`}
                  >
                    <div
                      className={`inline-flex rounded-lg p-1 border ${
                        darkMode ? 'bg-[#182234] border-white/[0.08]' : 'bg-slate-100 border-slate-200/80'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setEntryMode('quick')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                          entryMode === 'quick'
                            ? 'bg-teal-600 text-white shadow-sm'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        <Zap className="w-3.5 h-3.5" />
                        Quick Clean Survey (0 Leaks)
                      </button>
                      <button
                        type="button"
                        onClick={() => setEntryMode('full')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                          entryMode === 'full'
                            ? 'bg-teal-600 text-white shadow-sm'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        Full Survey &amp; Leak Tagging
                      </button>
                    </div>
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 px-1">
                      Shift inspector &amp; camera defaults carry forward across stops
                    </span>
                  </div>
                )}

                {/* Card 1: Survey Classification & Schedule */}
                <section className={cardClass}>
                  <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                    <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                      <Clock className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                      Survey Classification &amp; Schedule
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Monitoring method, regulatory survey reason, timestamps, and lead inspector.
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
                                placeholder="Filter site or county..."
                                className={`${inputClass} pl-8`}
                              />
                            </div>
                          </div>
                        )}
                        <div className={facilities.length > 8 ? '' : 'sm:col-span-2'}>
                          <label className={labelClass}>
                            Target Facility * ({filteredPickerFacilities.length})
                          </label>
                          <select
                            value={selectedFacilityId}
                            onChange={e => handleSelectFacility(e.target.value)}
                            className={inputClass}
                          >
                            {activeFacility &&
                              !filteredPickerFacilities.some(f => f.id === activeFacility.id) && (
                                <option value={activeFacility.id}>
                                  {activeFacility.name}
                                  {activeFacility.county ? ` (${activeFacility.county})` : ''}
                                </option>
                              )}
                            {filteredPickerFacilities.map(f => (
                              <option key={f.id} value={f.id}>
                                {f.name}
                                {f.county ? ` (${f.county})` : ''}
                                {(f.ldar_open_leaks_count ?? 0) > 0
                                  ? ` — ${f.ldar_open_leaks_count} open leak(s)`
                                  : ''}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className={labelClass}>Monitoring Method *</label>
                        <select
                          value={surveyMethod}
                          onChange={e => setSurveyMethod(e.target.value as LDARSurveyMethod)}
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
                        <label className={labelClass}>Survey Reason *</label>
                        <select
                          value={surveyReason}
                          onChange={e => setSurveyReason(e.target.value as LDARSurveyReason)}
                          className={inputClass}
                        >
                          <option value="Routine">Routine (Whole Facility)</option>
                          <option value="Re-Survey">Re-Survey (Leak Verification)</option>
                          <option value="Initial">Initial Startup Survey</option>
                          <option value="Non-Routine">Non-Routine / Follow-Up</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelClass}>Sub-Facility (Optional)</label>
                        <input
                          type="text"
                          list="ldar-survey-sub-facilities"
                          value={subFacilityName}
                          onChange={e => setSubFacilityName(e.target.value)}
                          placeholder="Whole Site"
                          className={inputClass}
                        />
                        {facilityInventory.sub_facilities && facilityInventory.sub_facilities.length > 0 && (
                          <datalist id="ldar-survey-sub-facilities">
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
                        <label className={labelClass}>Survey Date *</label>
                        <input
                          type="date"
                          value={surveyDate}
                          onChange={e => setSurveyDate(e.target.value)}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className={labelClass}>Start Time</label>
                        <input
                          type="time"
                          value={startTime}
                          onChange={e => setStartTime(e.target.value)}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className={labelClass}>End Time</label>
                        <input
                          type="time"
                          value={endTime}
                          onChange={e => setEndTime(e.target.value)}
                          placeholder="Auto on complete"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className={labelClass}>Lead Inspector *</label>
                        <input
                          type="text"
                          value={inspectorName}
                          onChange={e => setInspectorName(e.target.value)}
                          className={inputClass}
                        />
                      </div>
                    </div>

                    {earlyWindowWarning && (
                      <div
                        role="alert"
                        className={`rounded-xl border px-3.5 py-2.5 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 ${
                          darkMode
                            ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                            : 'bg-amber-50 border-amber-300 text-amber-900'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                          <div>
                            <p className="font-semibold">
                              Before minimum regulatory survey window ({formatDate(earlyWindowWarning.earliestWindow)})
                            </p>
                            <p className="opacity-90 mt-0.5">
                              {earlyWindowWarning.lastSurveyDate
                                ? `Last routine survey was ${formatDate(earlyWindowWarning.lastSurveyDate)}. `
                                : ''}
                              Logging a Routine survey before {formatDate(earlyWindowWarning.earliestWindow)} may not satisfy the next EPA OOOOa/OOOOb monitoring period.
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSurveyReason('Non-Routine')}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap border transition-colors self-start sm:self-center ${
                            darkMode
                              ? 'bg-amber-500/20 border-amber-400/50 text-amber-100 hover:bg-amber-500/30'
                              : 'bg-white border-amber-400 text-amber-900 hover:bg-amber-100'
                          }`}
                        >
                          Switch to Non-Routine
                        </button>
                      </div>
                    )}

                    {entryMode === 'full' && (
                      <div>
                        <label className={labelClass}>
                          Additional Inspectors (Comma-separated, Optional)
                        </label>
                        <input
                          type="text"
                          value={additionalInspectorsText}
                          onChange={e => setAdditionalInspectorsText(e.target.value)}
                          placeholder="e.g. J. Miller, R. Davis"
                          className={inputClass}
                        />
                      </div>
                    )}
                  </div>
                </section>

                {entryMode === 'quick' ? (
                  <section className={cardClass}>
                    <div className="flex flex-wrap items-center justify-between gap-3 mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                      <div>
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <Zap className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Quick Clean Sign-Off
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Auto-captured weather &amp; daily QA readiness appear in the right panel. Expand anytime to customize or tag a leak.
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingLeak(null);
                            setLeakModalInitialTab('details');
                            setEntryMode('full');
                            setShowLeakModal(true);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition-colors"
                        >
                          <Flame className="w-3.5 h-3.5" />
                          Tag a Leak
                        </button>
                        <button
                          type="button"
                          onClick={() => setEntryMode('full')}
                          className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                        >
                          Expand Weather &amp; QA
                        </button>
                      </div>
                    </div>

                    {(surveyMethod === 'OGI' || surveyMethod === 'Appendix K OGI') && !dailyQaCompleted && (
                      <div className="mb-4 flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                        <span className="flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          40 CFR 60.5397b / Appendix K requires a Daily OGI Camera QA verification check on each survey day. Saving unchecked will trigger a compliance QA alert.
                        </span>
                        <button
                          type="button"
                          onClick={() => setDailyQaCompleted(true)}
                          className="shrink-0 px-2.5 py-1 rounded bg-amber-600 text-white font-semibold hover:bg-amber-500"
                        >
                          Mark QA Verified
                        </button>
                      </div>
                    )}

                    {highWindWarning && (
                      <div className="mb-4 flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        Max wind speed ({windMaxMph} mph) exceeds 15 mph — verify OGI camera operating envelope distance reduction per Appendix K.
                      </div>
                    )}

                    <div>
                      <label className={labelClass}>Field Notes (Optional)</label>
                      <textarea
                        rows={3}
                        value={notes}
                        onChange={e => setNotes(e.target.value)}
                        placeholder="Zero plumes observed; separator, wellheads, and tank battery inspected normally..."
                        className={inputClass}
                      />
                    </div>
                  </section>
                ) : (
                  <>
                    {/* Card 2: Field Weather Envelope */}
                    <section data-tour="ldar-survey-weather" className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06] flex items-center justify-between gap-2 flex-wrap">
                        <div>
                          <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                            <CloudSun className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                            Field Weather Envelope
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            Ambient temperature, wind speed/gusts, humidity, and sky conditions during inspection.
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={fetchingWeather}
                          onClick={handleAutoFillWeather}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300 text-xs font-semibold hover:bg-teal-500/20 transition-colors disabled:opacity-50"
                        >
                          {fetchingWeather ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                          Auto-Fill GPS Weather
                        </button>
                      </div>

                      {(surveyMethod === 'OGI' || surveyMethod === 'Appendix K OGI') && !dailyQaCompleted && (
                      <div className="mb-4 flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                        <span className="flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          40 CFR 60.5397b / Appendix K requires a Daily OGI Camera QA verification check on each survey day. Saving unchecked will trigger a compliance QA alert.
                        </span>
                        <button
                          type="button"
                          onClick={() => setDailyQaCompleted(true)}
                          className="shrink-0 px-2.5 py-1 rounded bg-amber-600 text-white font-semibold hover:bg-amber-500"
                        >
                          Mark QA Verified
                        </button>
                      </div>
                    )}

                    {highWindWarning && (
                        <div className="mb-4 flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          Max wind speed ({windMaxMph} mph) exceeds 15 mph — verify OGI camera operating envelope distance reduction per Appendix K.
                        </div>
                      )}

                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5">
                        <div>
                          <label className={labelClass}>Start Temp (°F)</label>
                          <input
                            type="number"
                            step="any"
                            value={tempStartF}
                            onChange={e => setTempStartF(e.target.value)}
                            placeholder="68"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>End Temp (°F)</label>
                          <input
                            type="number"
                            step="any"
                            value={tempEndF}
                            onChange={e => setTempEndF(e.target.value)}
                            placeholder="72"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Humidity (%)</label>
                          <input
                            type="number"
                            step="any"
                            value={humidityPct}
                            onChange={e => setHumidityPct(e.target.value)}
                            placeholder="45"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Avg Wind (mph)</label>
                          <input
                            type="number"
                            step="any"
                            value={windAvgMph}
                            onChange={e => setWindAvgMph(e.target.value)}
                            placeholder="6.5"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Max Gust (mph)</label>
                          <input
                            type="number"
                            step="any"
                            value={windMaxMph}
                            onChange={e => setWindMaxMph(e.target.value)}
                            placeholder="11.0"
                            className={inputClass}
                          />
                        </div>
                        <div>
                          <label className={labelClass}>Dir / Sky</label>
                          <div className="flex gap-1.5">
                            <select
                              value={windDirection}
                              onChange={e => setWindDirection(e.target.value)}
                              className={`${inputClass} !px-2 text-xs`}
                            >
                              {['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].map(d => (
                                <option key={d} value={d}>
                                  {d}
                                </option>
                              ))}
                            </select>
                            <select
                              value={skyConditions}
                              onChange={e => setSkyConditions(e.target.value)}
                              className={`${inputClass} !px-2 text-xs`}
                            >
                              {['Clear', 'Partly Cloudy', 'Overcast', 'Fog', 'Rain', 'Snow'].map(s => (
                                <option key={s} value={s}>
                                  {s}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      </div>
                    </section>

                    {/* Card 3: Monitoring Instrument & Daily QA Verification */}
                    {surveyMethod !== 'AVO' && (
                      <section data-tour="ldar-survey-qa" className={cardClass}>
                        <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                          <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                            <ShieldCheck className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                            Monitoring Instrument &amp; Daily QA Verification
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            OGI camera / FID analyzer serial identification and Appendix K operating envelope check.
                          </p>
                        </div>

                        <div className="space-y-4">
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                            {equipmentCatalog.length > 0 && (
                              <div>
                                <label className={labelClass}>Registered Camera / Analyzer</label>
                                <select
                                  value={equipmentId}
                                  onChange={e => {
                                    const id = e.target.value;
                                    setEquipmentId(id);
                                    const found = equipmentCatalog.find(item => item.id === id);
                                    if (found) {
                                      setCameraModel(found.model || found.name);
                                      setCameraSerial(found.serial_number || '');
                                    }
                                  }}
                                  className={inputClass}
                                >
                                  <option value="">Custom / Manual Entry</option>
                                  {equipmentCatalog.map(eq => (
                                    <option key={eq.id} value={eq.id}>
                                      {eq.name} {eq.serial_number ? `(SN: ${eq.serial_number})` : ''}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                            <div>
                              <label className={labelClass}>Instrument Model</label>
                              <input
                                type="text"
                                value={cameraModel}
                                onChange={e => setCameraModel(e.target.value)}
                                placeholder="FLIR GF320 / GFx320 / TVA2020"
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>Serial Number</label>
                              <input
                                type="text"
                                value={cameraSerial}
                                onChange={e => setCameraSerial(e.target.value)}
                                placeholder="e.g. 64501982"
                                className={inputClass}
                              />
                            </div>
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 items-end">
                            <div>
                              <label className={labelClass}>QA Verification Mode</label>
                              <select
                                value={dailyQaMode}
                                onChange={e => setDailyQaMode(e.target.value as any)}
                                className={inputClass}
                              >
                                <option value="operating_envelope">Operating Envelope</option>
                                <option value="field_check">Appendix K Field Check</option>
                              </select>
                            </div>
                            <div>
                              <label className={labelClass}>Delta-T (°F)</label>
                              <input
                                type="number"
                                step="any"
                                value={deltaTF}
                                onChange={e => setDeltaTF(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>Max Viewing Dist (ft)</label>
                              <input
                                type="number"
                                step="any"
                                value={maxViewingDistanceFt}
                                onChange={e => setMaxViewingDistanceFt(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                            <div>
                              <label className={labelClass}>QA Flow Check (g/hr)</label>
                              <input
                                type="number"
                                step="any"
                                value={qaGasFlowGhr}
                                onChange={e => setQaGasFlowGhr(e.target.value)}
                                className={inputClass}
                              />
                            </div>
                          </div>

                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-white/[0.06]">
                            <label className="inline-flex items-center gap-2.5 text-xs font-medium cursor-pointer text-slate-700 dark:text-slate-200">
                              <input
                                type="checkbox"
                                checked={dailyQaCompleted}
                                onChange={e => setDailyQaCompleted(e.target.checked)}
                                className="rounded border-slate-300 dark:border-white/20 text-teal-600 focus:ring-teal-500"
                              />
                              Daily calibration / Appendix K verification passed for {formatDate(surveyDate)}
                            </label>
                            <input
                              type="text"
                              value={qaVideoReference}
                              onChange={e => setQaVideoReference(e.target.value)}
                              placeholder="Optional 5-min QA calibration video ID / URL"
                              className={`${inputClass} sm:!w-72 !py-1.5 !text-xs`}
                            />
                          </div>
                        </div>
                      </section>
                    )}

                    {/* Card 4: Fugitive Leaks & Open Leak Re-Monitoring */}
                    <section className={cardClass}>
                      <div className="flex items-center justify-between gap-3 flex-wrap mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <div>
                          <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                            <Flame className="w-4 h-4 text-rose-500" />
                            Fugitive Leaks &amp; Repair Verification
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {sessionTaggedLeaks.length === 0
                              ? 'Zero new leaks tagged in this session (records as Clean Survey unless tagged).'
                              : `${sessionTaggedLeaks.length} new leak(s) tagged during this survey session.`}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingLeak(null);
                            setLeakModalInitialTab('details');
                            setShowLeakModal(true);
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold shadow-sm transition-colors"
                        >
                          <Plus className="w-4 h-4" />
                          Tag New Leak
                        </button>
                      </div>

                      {openFacilityLeaks.length === 0 ? (
                        <div className="py-5 text-center border border-dashed border-slate-200 dark:border-white/[0.1] rounded-xl text-xs text-slate-500 dark:text-slate-400">
                          No active open leaks on file for this facility.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                            Open Leaks at Facility ({openFacilityLeaks.length}) — Verify Re-Monitor or Log Repair:
                          </div>
                          {openFacilityLeaks.map(leak => {
                            const meta = getLeakStatusMeta(leak.status);
                            return (
                              <div
                                key={leak.id}
                                className={`p-3 rounded-xl border flex items-center justify-between gap-3 ${
                                  darkMode
                                    ? 'border-white/[0.08] bg-[#182234]/60'
                                    : 'border-slate-200/90 bg-slate-50/70'
                                }`}
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                      {leak.leak_tag_id}
                                    </span>
                                    <span className="text-xs text-slate-600 dark:text-slate-300">
                                      {leak.component_type} {leak.equipment_unit ? `· ${leak.equipment_unit}` : ''}
                                    </span>
                                    <span className={`px-2 py-0.5 rounded-md text-[10px] font-semibold ${meta.badgeClass}`}>
                                      {meta.label}
                                    </span>
                                  </div>
                                  {leak.location_description && (
                                    <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                                      {leak.location_description}
                                    </p>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLeak(leak);
                                      setLeakModalInitialTab('confirm');
                                      setShowLeakModal(true);
                                    }}
                                    className="px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-[11px] font-semibold transition-colors"
                                  >
                                    Verify / Close
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingLeak(leak);
                                      setLeakModalInitialTab('repair');
                                      setShowLeakModal(true);
                                    }}
                                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-white/[0.12] text-[11px] font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
                                  >
                                    Edit
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    {/* Card 5: Site Photo, Plan Deviations & Field Notes */}
                    <section className={cardClass}>
                      <div className="mb-4 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                        <h3 className="text-sm font-semibold flex items-center gap-2 text-slate-900 dark:text-slate-100">
                          <FileText className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                          Site Evidence, Plan Deviations &amp; Field Notes
                        </h3>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                        <div className="space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                              Site Condition Photo
                            </span>
                            <button
                              type="button"
                              onClick={() => setShowSitePhotoUrlInput(prev => !prev)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-teal-600 dark:text-slate-400 dark:hover:text-teal-400"
                            >
                              <Link2 className="w-3 h-3" />
                              {showSitePhotoUrlInput && !sitePhotoUrl ? 'Hide URL' : 'Paste URL'}
                            </button>
                          </div>

                          {sitePhotoUrl ? (
                            <div
                              className={`p-3 rounded-xl border flex items-center gap-3 ${
                                darkMode ? 'border-white/[0.08] bg-[#182234]/60' : 'border-slate-200 bg-slate-50'
                              }`}
                            >
                              <img
                                src={sitePhotoUrl}
                                alt="Site condition"
                                className="w-20 h-14 object-cover rounded-lg border border-slate-200 dark:border-white/[0.1]"
                                onError={ev => {
                                  (ev.currentTarget as HTMLImageElement).style.display = 'none';
                                }}
                              />
                              <div className="flex flex-col gap-1 min-w-0">
                                <a
                                  href={sitePhotoUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline truncate"
                                >
                                  Open site photo
                                </a>
                                <button
                                  type="button"
                                  onClick={() => setSitePhotoUrl('')}
                                  className="text-xs text-rose-500 hover:text-rose-400 font-semibold text-left"
                                >
                                  Remove photo
                                </button>
                              </div>
                            </div>
                          ) : queuedSitePhoto ? (
                            <div
                              className={`p-3 rounded-xl border flex items-center gap-3 ${
                                darkMode ? 'border-amber-500/30 bg-amber-950/20' : 'border-amber-300 bg-amber-50/70'
                              }`}
                            >
                              <img
                                src={queuedSitePhoto.previewUrl}
                                alt="Queued site condition"
                                className="w-20 h-14 object-cover rounded-lg border border-amber-400/50"
                              />
                              <div className="flex flex-col gap-1 min-w-0">
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                                  <CloudOff className="w-3 h-3 shrink-0" />
                                  Queued offline · auto-uploads
                                </span>
                                <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                  {queuedSitePhoto.fileName}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void removeQueuedLdarMedia(queuedSitePhoto.id);
                                    setQueuedSitePhoto(null);
                                  }}
                                  className="text-xs text-rose-500 hover:text-rose-400 font-semibold text-left"
                                >
                                  Remove photo
                                </button>
                              </div>
                            </div>
                          ) : (
                            <label
                              className={`flex flex-col items-center justify-center gap-1 py-4 px-3 rounded-xl border border-dashed cursor-pointer transition-colors text-center ${
                                darkMode
                                  ? 'border-white/[0.14] bg-[#182234]/40 hover:border-teal-500/60'
                                  : 'border-slate-300 bg-slate-50/70 hover:border-teal-500 hover:bg-white'
                              }`}
                            >
                              {uploadingPhoto ? (
                                <Loader2 className="w-4 h-4 text-teal-500 animate-spin" />
                              ) : (
                                <Camera className="w-4 h-4 text-slate-400 dark:text-slate-500" />
                              )}
                              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                                {uploadingPhoto ? 'Uploading...' : 'Click to Upload Site Photo'}
                              </span>
                              <span className="text-[11px] text-slate-400 dark:text-slate-500">
                                JPG / PNG up to 25 MB
                              </span>
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={e => {
                                  const f = e.target.files?.[0];
                                  e.target.value = '';
                                  if (f) void handleUploadSitePhoto(f);
                                }}
                              />
                            </label>
                          )}

                          {(showSitePhotoUrlInput || sitePhotoUrl) && (
                            <input
                              type="url"
                              value={sitePhotoUrl}
                              onChange={e => setSitePhotoUrl(e.target.value)}
                              placeholder="https://..."
                              className={`${inputClass} !py-1.5 !text-xs`}
                            />
                          )}

                          <label className="inline-flex items-center gap-2 text-xs font-medium pt-1 cursor-pointer text-slate-700 dark:text-slate-200">
                            <input
                              type="checkbox"
                              checked={deviatedFromPlan}
                              onChange={e => setDeviatedFromPlan(e.target.checked)}
                              className="rounded border-slate-300 dark:border-white/20 text-amber-600 focus:ring-amber-500"
                            />
                            Deviated from LDAR Monitoring Plan
                          </label>
                          {deviatedFromPlan && (
                            <input
                              type="text"
                              value={deviationJustification}
                              onChange={e => setDeviationJustification(e.target.value)}
                              placeholder="Mandatory deviation explanation for EPA CEDRI report..."
                              className={`${inputClass} !border-amber-500/50`}
                            />
                          )}
                        </div>

                        <div>
                          <label className={labelClass}>Survey Notes &amp; Field Comments</label>
                          <textarea
                            rows={5}
                            value={notes}
                            onChange={e => setNotes(e.target.value)}
                            placeholder="Operating status, wells flowing, flare lit, access notes..."
                            className={inputClass}
                          />
                        </div>
                      </div>
                    </section>
                  </>
                )}
              </div>

              {/* Right Readiness & Field Context Sidebar */}
              <aside
                className={`w-full lg:w-[330px] xl:w-[360px] shrink-0 border-t lg:border-t-0 lg:border-l lg:overflow-y-auto p-5 space-y-5 ${
                  darkMode ? 'bg-[#0F1623] border-white/[0.08]' : 'bg-white/80 border-slate-200/90'
                }`}
              >
                {/* Facility & Walking Path Card */}
                <div
                  className={`rounded-xl border p-4 space-y-3 ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                    Target Facility
                  </span>
                  <div>
                    <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      {activeFacility ? activeFacility.name : 'No facility selected'}
                    </div>
                    {activeFacility && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {activeFacility.county || 'County unset'} ·{' '}
                        <span className="capitalize">
                          {(activeFacility.ldar_survey_frequency || 'quarterly').replace('_', '-')}
                        </span>{' '}
                        cadence
                      </div>
                    )}
                  </div>

                  {activeFacility && (
                    <div className="space-y-1.5 pt-2 border-t border-slate-100 dark:border-white/[0.06] text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Last Survey</span>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {activeFacility.ldar_last_survey_date
                            ? formatDate(activeFacility.ldar_last_survey_date)
                            : 'None logged'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Next Hard Due</span>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {activeFacility.ldar_next_survey_due
                            ? formatDate(activeFacility.ldar_next_survey_due)
                            : 'Auto on save'}
                        </span>
                      </div>
                    </div>
                  )}

                  {annotatedWalkingPathUrl && (
                    <a
                      href={annotatedWalkingPathUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300 text-xs font-semibold hover:bg-teal-500/20 transition-colors"
                    >
                      <Navigation className="w-3.5 h-3.5" />
                      Open Site Walking Path
                    </a>
                  )}
                </div>

                {/* Live Pad Weather Card */}
                <div
                  className={`rounded-xl border p-4 space-y-3 ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                      <CloudSun className="w-3.5 h-3.5 text-teal-500" />
                      Pad Weather
                    </span>
                    <button
                      type="button"
                      disabled={fetchingWeather}
                      onClick={handleAutoFillWeather}
                      className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline disabled:opacity-50"
                    >
                      {fetchingWeather ? 'Fetching...' : 'Refresh GPS'}
                    </button>
                  </div>

                  {tempStartF ? (
                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div
                        className={`rounded-lg p-2.5 border ${
                          darkMode ? 'bg-[#182234]/70 border-white/[0.07]' : 'bg-slate-50 border-slate-200/80'
                        }`}
                      >
                        <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Temp</div>
                        <div className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                          {tempStartF}°F
                          {tempEndF && tempEndF !== tempStartF ? ` → ${tempEndF}°F` : ''}
                        </div>
                      </div>
                      <div
                        className={`rounded-lg p-2.5 border ${
                          darkMode ? 'bg-[#182234]/70 border-white/[0.07]' : 'bg-slate-50 border-slate-200/80'
                        }`}
                      >
                        <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Wind</div>
                        <div className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                          {windAvgMph || '0'} mph {windDirection}
                        </div>
                      </div>
                      <div className="col-span-2 flex items-center justify-between text-slate-500 dark:text-slate-400 pt-0.5">
                        <span>Conditions: {skyConditions}</span>
                        {humidityPct && <span>RH {humidityPct}%</span>}
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {fetchingWeather
                        ? 'Auto-fetching pad weather from GPS coordinates...'
                        : 'Click Refresh GPS or expand Full mode to enter ambient observations.'}
                    </p>
                  )}
                </div>

                {/* Instrument & Daily QA Status */}
                <div
                  className={`rounded-xl border p-4 space-y-2.5 ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-teal-500" />
                      Instrument &amp; QA
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        surveyMethod === 'AVO' || dailyQaCompleted
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {surveyMethod === 'AVO' ? 'AVO Mode' : dailyQaCompleted ? 'QA Verified' : 'QA Pending'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-700 dark:text-slate-200 font-medium">
                    {surveyMethod === 'AVO'
                      ? 'Auditory / Visual / Olfactory walk-through'
                      : `${cameraModel || 'FLIR GF320'}${cameraSerial ? ` · SN ${cameraSerial}` : ''}`}
                  </div>
                  {surveyMethod !== 'AVO' && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Envelope: ΔT {deltaTF || '5.0'}°F · Max {maxViewingDistanceFt || '25'} ft · {qaGasFlowGhr || '60'} g/hr
                    </div>
                  )}
                </div>

                {/* Session Leak Summary */}
                <div
                  className={`rounded-xl border p-4 space-y-3 ${
                    darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
                  }`}
                >
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                    <Flame className="w-3.5 h-3.5 text-rose-500" />
                    Leak Activity
                  </span>
                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-white/[0.06]">
                      <span className="text-slate-500 dark:text-slate-400">Tagged This Session</span>
                      <span className="font-bold text-slate-900 dark:text-slate-100">
                        {sessionTaggedLeaks.length}
                      </span>
                    </div>
                    <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-white/[0.06]">
                      <span className="text-slate-500 dark:text-slate-400">Closed This Session</span>
                      <span className="font-bold text-emerald-600 dark:text-emerald-400">
                        {sessionRepairedIds.size}
                      </span>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-slate-500 dark:text-slate-400">Open at Facility</span>
                      <span
                        className={`font-bold ${
                          openFacilityLeaks.length > 0
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {openFacilityLeaks.length}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingLeak(null);
                      setLeakModalInitialTab('details');
                      setEntryMode('full');
                      setShowLeakModal(true);
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs font-semibold hover:bg-rose-500/20 transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Tag New Fugitive Leak
                  </button>
                </div>
              </aside>
            </div>

            {/* Mobile Sticky Action Footer */}
            <div
              className={`sm:hidden px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t flex items-center justify-between gap-2 shrink-0 ${
                darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
              }`}
            >
              <button
                type="button"
                onClick={handleRequestClose}
                className="px-3 py-2 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold"
              >
                Cancel
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSave('draft')}
                  className="px-3 py-2 rounded-lg border border-amber-500/40 text-amber-700 dark:text-amber-300 text-xs font-semibold disabled:opacity-50"
                >
                  Draft
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSave('completed')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  Complete
                </button>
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
          defaultInspectorName={inspectorName}
          facility={activeFacility}
          surveyId={existingSurvey?.id || null}
          existingLeak={editingLeak}
          initialSection={leakModalInitialTab}
          onSaved={savedLeak => {
            setFacilityLeaks(prev => {
              const exists = prev.some(l => l.id === savedLeak.id);
              return exists
                ? prev.map(l => (l.id === savedLeak.id ? savedLeak : l))
                : [savedLeak, ...prev];
            });
            if (!editingLeak) {
              setSessionTaggedLeaks(prev => [...prev, savedLeak]);
              if (savedLeak.status === 'repaired') {
                setSessionRepairedIds(prev => new Set([...prev, savedLeak.id]));
              }
            } else if (editingLeak.status !== 'repaired' && savedLeak.status === 'repaired') {
              setSessionRepairedIds(prev => new Set([...prev, savedLeak.id]));
            } else if (editingLeak.status === 'repaired' && savedLeak.status !== 'repaired') {
              setSessionRepairedIds(prev => {
                const next = new Set(prev);
                next.delete(savedLeak.id);
                return next;
              });
            }
          }}
          onDeleted={deletedId => {
            const wasSessionTagged = sessionTaggedLeaks.some(l => l.id === deletedId);
            const existingMatch = facilityLeaks.find(l => l.id === deletedId);
            if (
              !wasSessionTagged &&
              existingSurvey &&
              existingMatch?.survey_id === existingSurvey.id
            ) {
              setDeletedExistingLeaksCount(prev => prev + 1);
            }
            setFacilityLeaks(prev => prev.filter(l => l.id !== deletedId));
            setSessionTaggedLeaks(prev => prev.filter(l => l.id !== deletedId));
            setSessionRepairedIds(prev => {
              if (!prev.has(deletedId)) return prev;
              const next = new Set(prev);
              next.delete(deletedId);
              return next;
            });
          }}
        />
      )}
    </>
  );
}
