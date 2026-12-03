import InspectionSignage from './InspectionSignage';
import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle, XCircle, AlertTriangle, Save, FileText, X, ArrowLeft, Clock, Camera, Trash2, Plus } from 'lucide-react';
import { supabase, Facility, InspectionTemplate, InspectionResponse, Inspection, UserSignature, InspectionPhoto } from '../lib/supabase';
import { inspectionAuthorship, resolveInspectionIdentity } from '../utils/inspectionIdentity';
import { alignResponses, draftStarterName, formatDraftTimestamp, isDeviceBackupNewer } from '../utils/inspectionDraft';
import { fetchInspectionTemplate, readCachedInspectionTemplate } from '../utils/inspectionTemplateCache';
import { clearFacilityBackups, inspectionBackupKey, isBackupSuperseded, readNewestFacilityBackup } from '../utils/inspectionDeviceBackup';
import { useAuth } from '../contexts/AuthContext';
import { photoCreatedAtForBatch, prependPhotoBatch } from '../utils/inspectionPhotoOrder';
import { claimPhotosForEvent, createInspectionEvent, deleteInspectionEvent, groupResponseEvents, releasePhoto, stripPhotosForClone } from '../utils/inspectionEvents';
import {
  collectInspectionDescriptionHistory,
  InspectionDescriptionHistory,
  mergeInspectionDescriptionHistory,
  parseInspectionDescriptionHistory,
  rememberInspectionDescription,
} from '../utils/inspectionDescriptionHistory';
import {
  cacheAccountBranding,
  cacheInspectionIdentity,
  cacheInspectionPhotosMeta,
  cacheUserSignatures,
  enqueueInspectionPhoto,
  enqueueInspectionPhotoDelete,
  enqueueInspectionSave,
  generateOfflineUuid,
  getCachedAccountBranding,
  getCachedInspectionIdentity,
  getCachedInspectionPhotosMeta,
  getCachedUserSignatures,
  getQueuedInspectionPhotosForInspection,
  getQueuedMediaBlobUrl,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';

function PhotoPreview({ photo, onDelete }: { photo: InspectionPhoto; onDelete: () => void }) {
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [isQueuedLocal, setIsQueuedLocal] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const loadPhoto = async () => {
      setLoadFailed(false);
      // Prefer local IndexedDB blob when this photo is waiting in the offline upload queue.
      const localUrl = await getQueuedMediaBlobUrl(photo.id);
      if (!active) return;
      if (localUrl) {
        setIsQueuedLocal(true);
        setPhotoUrl(localUrl);
        return;
      }
      setIsQueuedLocal(false);

      if (isOfflineNow()) {
        setLoadFailed(true);
        return;
      }

      try {
        const { data, error } = await supabase.storage
          .from('inspection-photos')
          .createSignedUrl(photo.photo_url, 3600);
        if (!active) return;
        if (error || !data?.signedUrl) {
          setLoadFailed(true);
        } else {
          setPhotoUrl(data.signedUrl);
        }
      } catch {
        if (active) setLoadFailed(true);
      }
    };
    void loadPhoto();
    return () => { active = false; };
  }, [photo.id, photo.photo_url]);

  return (
    <div className="relative group">
      {photoUrl ? (
        <img
          src={photoUrl}
          alt={photo.file_name}
          className="w-full h-24 object-cover rounded-md border border-gray-300 dark:border-gray-600"
        />
      ) : loadFailed ? (
        <div className="w-full h-24 bg-gray-100 dark:bg-gray-700 rounded-md border border-gray-300 dark:border-gray-600 flex items-center justify-center px-2 text-center">
          <span className="text-[11px] text-gray-500 dark:text-gray-300">
            {isOfflineNow() ? 'Saved on server (offline)' : 'Photo unavailable'}
          </span>
        </div>
      ) : (
        <div className="w-full h-24 bg-gray-100 dark:bg-gray-700 rounded-md border border-gray-300 dark:border-gray-600 flex items-center justify-center">
          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
        </div>
      )}
      {isQueuedLocal && (
        <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-amber-500/95 text-white text-[10px] font-semibold shadow">
          Queued
        </span>
      )}
      <button
        type="button"
        onClick={onDelete}
        className="absolute top-1 right-1 p-1.5 bg-red-600 text-white rounded-full sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
      >
        <Trash2 className="w-4 h-4" />
      </button>
      <div className="absolute bottom-0 left-0 right-0 bg-black/50 text-white text-xs p-1 rounded-b-md truncate">
        {photo.file_name}
      </div>
    </div>
  );
}

interface InspectionFormProps {
  facility: Facility;
  userId: string;
  teamNumber: number;
  onSaved?: () => void;
  onClose?: () => void;
  accountId?: string;
  clonedResponses?: InspectionResponse[];
  /** Latest unsubmitted draft the caller already has in memory, so the form
   *  can open on it without waiting for the network. Verified in background. */
  initialDraft?: Inspection | null;
  /** updated_at of the facility's newest completed inspection, when the caller
   *  has it. A device backup written before that completion is not restored. */
  completedAt?: string | null;
  onInspectionCompletedWithFacility?: (facility: Facility, inspectionId: string) => void | Promise<void>;
}

const blankResponse = (questionId: string): InspectionResponse => ({
  question_id: questionId,
  answer: null,
  comments: '',
  action_required: false,
  action_notes: '',
});

interface DeviceBackup {
  responses: InspectionResponse[];
  timestamp: string;
}

// Newest backup for the facility, including keys written by older builds
// under another id. Never silently delete unsaved field backups after 24
// hours: crews working multi-day remote trips may stay offline longer.
function readDeviceBackup(facilityId: string, completedAt?: string | null): DeviceBackup | null {
  try {
    const found = readNewestFacilityBackup<InspectionResponse>(facilityId);
    if (!found) return null;
    // Replaced by a later completion: skip it (it is not deleted).
    if (isBackupSuperseded(found.backup.timestamp, completedAt)) return null;
    return found.backup;
  } catch (error) {
    console.error('[InspectionForm] Failed to check localStorage:', error);
    return null;
  }
}

function readDescriptionHistory(key: string): InspectionDescriptionHistory {
  try {
    return parseInspectionDescriptionHistory(localStorage.getItem(key));
  } catch (error) {
    console.error('[InspectionForm] Failed to read recent descriptions:', error);
    return {};
  }
}

/** Slender banner content: when the opened draft was started and last saved. */
interface OpenedDraft {
  startedBy: string | null;
  startedAt: string | null;
  savedAt: string;
  deviceOnly: boolean;
}

/** What the form shows when it opens, decided once from data already on hand. */
function chooseOpening(
  clonedResponses: InspectionResponse[] | undefined,
  draft: Inspection | null,
  backup: DeviceBackup | null,
): { responses: InspectionResponse[] | null; draft: Inspection | null; unsaved: boolean; shownAt: number; opened: OpenedDraft | null } {
  if (clonedResponses) {
    return { responses: clonedResponses.map(stripPhotosForClone), draft, unsaved: true, shownAt: Infinity, opened: null };
  }
  const opened = draft ? { startedBy: draftStarterName(draft), startedAt: draft.created_at, savedAt: draft.updated_at, deviceOnly: false } : null;
  if (backup && isDeviceBackupNewer(backup.timestamp, draft?.updated_at)) {
    return {
      responses: backup.responses,
      draft,
      unsaved: true,
      shownAt: new Date(backup.timestamp).getTime(),
      opened: opened ?? { startedBy: null, startedAt: null, savedAt: backup.timestamp, deviceOnly: true },
    };
  }
  if (draft) return { responses: draft.responses, draft, unsaved: false, shownAt: new Date(draft.updated_at).getTime(), opened };
  return { responses: null, draft: null, unsaved: false, shownAt: 0, opened: null };
}

export default function InspectionForm({ facility, userId, teamNumber, onSaved, onClose, accountId, clonedResponses, initialDraft = null, completedAt = null, onInspectionCompletedWithFacility }: InspectionFormProps) {
  const templateScope = accountId || userId;
  // One backup per facility and account, whichever screen opened the form.
  const localStorageKey = inspectionBackupKey(facility.id, templateScope);
  const descriptionHistoryKey = `survey-route:inspection-description-history:v1:${templateScope}`;
  // Everything needed to show the form is read synchronously from memory and
  // the device, so it opens immediately; the network only refreshes it.
  const [opening] = useState(() => chooseOpening(clonedResponses, initialDraft, readDeviceBackup(facility.id, completedAt)));
  const [template, setTemplate] = useState<InspectionTemplate | null>(() => readCachedInspectionTemplate(templateScope));
  const [responses, setResponses] = useState<InspectionResponse[]>(() =>
    template ? alignResponses(template.questions, opening.responses, blankResponse) : [],
  );
  const templateRef = useRef(template);
  // Responses waiting for a template when none was cached on this device.
  const pendingResponsesRef = useRef<InspectionResponse[] | null>(template ? null : opening.responses);
  // Set on the first user edit; background loads never overwrite their answers.
  const userEditedRef = useRef(false);
  const shownAtRef = useRef(opening.shownAt);
  const [openedDraft, setOpenedDraft] = useState<OpenedDraft | null>(opening.opened);
  const [generalComments] = useState('');
  const [signature, setSignature] = useState<UserSignature | null>(null);
  const [signatureChecked, setSignatureChecked] = useState(false);
  // user_signatures.user_id and the identity row are keyed by the profile id
  // (users.id). The userId prop is the auth user id, which only matches
  // users.id on older profiles — invited users saw "Signature Required" even
  // with a signature on file.
  const { user } = useAuth();
  const profileId = user?.id ?? null;
  const [inspectionIdentity, setInspectionIdentity] = useState<{ fullName: string | null; inspectionEmail: string | null } | null>(null);
  const [existingInspection, setExistingInspection] = useState<Inspection | null>(opening.draft);
  const [isSaving, setIsSaving] = useState(false);
  const [hasUnsavedChanges, setUnsavedState] = useState(opening.unsaved);
  // The unmount cleanup runs from the first render's closure, so it reads
  // these refs. The ref is updated inside the setter, not during render: a
  // save's `false` and the parent's unmount can land in the same batch.
  const unsavedRef = useRef(opening.unsaved);
  const setHasUnsavedChanges = (value: boolean) => {
    unsavedRef.current = value;
    setUnsavedState(value);
  };
  // Set once the form is completed or discarded: nothing may write the
  // backup again after that (late autosave, unmount, page hide).
  const finalizedRef = useRef(false);
  // Bumped by every manual save. An autosave still in flight when the user
  // saves must not write the device backup back afterwards (that backup
  // would then raise a false "resume inspection" prompt).
  const manualSaveSeqRef = useRef(0);
  const [showCloseWarning, setShowCloseWarning] = useState(false);
  const [accountBranding, setAccountBranding] = useState<{ company_name?: string; logo_url?: string }>({});
  const [lastAutoSave, setLastAutoSave] = useState<Date | null>(null);
  const [isAutoSaving, setIsAutoSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const [uploadingPhotos, setUploadingPhotos] = useState<Record<string, boolean>>({});
  const [recentDescriptions, setRecentDescriptions] = useState<InspectionDescriptionHistory>(() => readDescriptionHistory(descriptionHistoryKey));
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const responsesRef = useRef(responses);
  responsesRef.current = responses;
  const existingInspectionIdRef = useRef<string | null>(opening.draft?.id ?? null);
  existingInspectionIdRef.current = existingInspection?.id ?? null;

  const saveToLocalStorage = useCallback((latest: InspectionResponse[] = responses) => {
    if (finalizedRef.current) return;
    try {
      const draftData = {
        responses: latest,
        generalComments,
        facilityId: facility.id,
        facilityName: facility.name,
        timestamp: new Date().toISOString(),
        userId,
        accountId: accountId || userId,
        // Lets Survey Mode skip the recovery prompt once this inspection is completed.
        inspectionId: existingInspectionIdRef.current,
      };
      localStorage.setItem(localStorageKey, JSON.stringify(draftData));
      console.log('[InspectionForm] Saved to localStorage', {
        facilityId: facility.id,
        responseCount: latest.length,
        timestamp: draftData.timestamp
      });
    } catch (error) {
      console.error('[InspectionForm] Failed to save to localStorage:', error);
    }
  }, [responses, generalComments, facility.id, facility.name, userId, accountId, localStorageKey]);


  useEffect(() => {
    console.log('[InspectionForm] Component mounted', {
      facilityId: facility.id,
      facilityName: facility.name,
      userId,
      accountId,
      teamNumber,
      hasOnClose: !!onClose,
      timestamp: new Date().toISOString()
    });

    loadTemplate();
    loadExistingInspection();
    loadAccountBranding();

    return () => {
      console.log('[InspectionForm] Component unmounting', {
        facilityId: facility.id,
        hasUnsavedChanges: unsavedRef.current,
        timestamp: new Date().toISOString()
      });
      // Save the CURRENT answers (not the ones from when the form opened) if
      // there are unsaved changes. Skipped after Complete/Discard.
      if (!finalizedRef.current && unsavedRef.current && responsesRef.current.length > 0) {
        saveToLocalStorage(responsesRef.current);
      }
      // Clear auto-save timer
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [facility.id]);

  useEffect(() => {
    let cancelled = false;
    const loadTodayDescriptions = async () => {
      const local = readDescriptionHistory(descriptionHistoryKey);
      setRecentDescriptions(local);
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      try {
        const { data, error } = await supabase
          .from('inspections')
          .select('responses, updated_at')
          .eq('account_id', templateScope)
          .gte('updated_at', startOfToday.toISOString())
          .order('updated_at', { ascending: false })
          .limit(100);
        if (error) throw error;
        if (cancelled) return;
        const seeded = collectInspectionDescriptionHistory(data ?? []);
        const merged = mergeInspectionDescriptionHistory(local, Object.entries(seeded).flatMap(([questionId, entries]) =>
          entries.map(entry => ({ questionId, text: entry.text, usedAt: entry.usedAt })),
        ));
        setRecentDescriptions(merged);
        localStorage.setItem(descriptionHistoryKey, JSON.stringify(merged));
      } catch (error) {
        console.warn('[InspectionForm] Could not load today\'s recent descriptions:', error);
      }
    };
    loadTodayDescriptions();
    return () => { cancelled = true; };
  }, [descriptionHistoryKey, templateScope]);

  // Add beforeunload protection
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedChanges) {
        e.preventDefault();
        e.returnValue = 'You have unsaved changes. Are you sure you want to leave?';
        // Save to localStorage before potential page unload
        saveToLocalStorage();
        return e.returnValue;
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [hasUnsavedChanges, saveToLocalStorage]);

  // Show answers in the form, or hold them until a template is available.
  const applyResponses = (source: InspectionResponse[] | null) => {
    const current = templateRef.current;
    if (!current) {
      pendingResponsesRef.current = source;
      return;
    }
    setResponses(alignResponses(current.questions, source, blankResponse));
  };

  const applyTemplate = (fresh: InspectionTemplate) => {
    const current = templateRef.current;
    if (current && current.id === fresh.id && JSON.stringify(current.questions) === JSON.stringify(fresh.questions)) return;
    templateRef.current = fresh;
    setTemplate(fresh);
    const pending = pendingResponsesRef.current;
    pendingResponsesRef.current = null;
    setResponses(prev => alignResponses(fresh.questions, prev.length > 0 ? prev : pending, blankResponse));
  };

  const loadTemplate = async () => {
    setLoadError(null);
    try {
      applyTemplate(await fetchInspectionTemplate(templateScope));
    } catch (err: any) {
      // With a device copy the form is already usable; keep it.
      if (templateRef.current) {
        console.warn('[InspectionForm] Template refresh failed; using device copy:', err);
        return;
      }
      console.error('[InspectionForm] Error loading template:', err);
      setLoadError(err.message || 'Failed to load inspection template. Please try again.');
    }
  };

  useEffect(() => {
    if (!profileId) return;
    loadSignature(profileId);
    loadInspectionIdentity(profileId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, accountId]);

  // A signature is personal: use the one saved for this workspace, or else the
  // newest one saved in any other workspace (copied here so Settings in this
  // workspace shows it too). Reads a list so duplicate rows can't break it.
  // Hydrates from IndexedDB cache first so offline completions always have the
  // user's signature available without waiting for the network.
  const loadSignature = async (profileId: string) => {
    const effectiveAccountId = accountId || userId;
    let foundCached = false;
    try {
      const cachedRows = await getCachedUserSignatures(profileId);
      if (cachedRows && cachedRows.length > 0) {
        const here = cachedRows.find(row => row.account_id === effectiveAccountId);
        const chosen = here ?? cachedRows[0] ?? null;
        if (chosen) {
          setSignature(chosen);
          setSignatureChecked(true);
          foundCached = true;
        }
      }
    } catch {
      // Cache read is best-effort.
    }

    if (isOfflineNow()) {
      setSignatureChecked(true);
      return;
    }

    try {
      const { data, error } = await supabase
        .from('user_signatures')
        .select('*')
        .eq('user_id', profileId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      const rows = (data || []) as UserSignature[];
      void cacheUserSignatures(profileId, rows);
      const here = rows.find(row => row.account_id === effectiveAccountId);
      const chosen = here ?? rows[0] ?? null;
      setSignature(chosen);

      if (chosen && !here && effectiveAccountId) {
        const { error: copyError } = await supabase.from('user_signatures').insert({
          user_id: profileId,
          account_id: effectiveAccountId,
          signature_name: chosen.signature_name,
          signature_data: chosen.signature_data,
        });
        if (copyError) console.warn('[InspectionForm] Could not copy signature into this workspace:', copyError);
      }
    } catch (err) {
      if (!foundCached) console.error('Error loading signature:', err);
    } finally {
      setSignatureChecked(true);
    }
  };

  const loadInspectionIdentity = async (profileId: string) => {
    try {
      const cached = await getCachedInspectionIdentity(profileId);
      if (cached) setInspectionIdentity(cached);
    } catch {
      // ignore cache errors
    }

    if (isOfflineNow()) return;

    try {
      const { data, error } = await supabase
        .from('users')
        .select('full_name, inspection_email')
        .eq('id', profileId)
        .maybeSingle();
      if (error) throw error;
      const identity = data ? {
        fullName: data.full_name,
        inspectionEmail: data.inspection_email,
      } : null;
      setInspectionIdentity(identity);
      if (identity) void cacheInspectionIdentity(profileId, identity);
    } catch (error) {
      console.error('Error loading inspection profile:', error);
    }
  };

  const loadPhotosForInspection = async (inspectionId: string) => {
    const mergeAndApply = (serverOrCached: InspectionPhoto[], queuedLocal: InspectionPhoto[]) => {
      const byId = new Map<string, InspectionPhoto>();
      for (const p of serverOrCached) byId.set(p.id, p);
      for (const p of queuedLocal) byId.set(p.id, p);

      const photosByQuestion: Record<string, InspectionPhoto[]> = {};
      Array.from(byId.values())
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .forEach(photo => {
          if (!photosByQuestion[photo.question_id]) {
            photosByQuestion[photo.question_id] = [];
          }
          photosByQuestion[photo.question_id].push(photo);
        });

      setResponses(prev =>
        prev.map(r => ({
          ...r,
          photos: photosByQuestion[r.question_id] || r.photos || [],
        }))
      );
    };

    try {
      const [cachedPhotos, queuedPhotos] = await Promise.all([
        getCachedInspectionPhotosMeta(inspectionId),
        getQueuedInspectionPhotosForInspection(inspectionId),
      ]);
      if (cachedPhotos.length > 0 || queuedPhotos.length > 0) {
        mergeAndApply(cachedPhotos, queuedPhotos);
      }

      if (isOfflineNow()) return;

      const { data, error } = await supabase
        .from('inspection_photos')
        .select('*')
        .eq('inspection_id', inspectionId)
        .order('created_at', { ascending: false });

      if (error) throw error;

      const freshServer = (data || []) as InspectionPhoto[];
      void cacheInspectionPhotosMeta(inspectionId, freshServer);
      const latestQueued = await getQueuedInspectionPhotosForInspection(inspectionId);
      mergeAndApply(freshServer, latestQueued);
    } catch (err) {
      console.error('Error loading photos:', err);
    }
  };

  // Background check for the facility's latest draft. Opens it when it is
  // newer than what the form is showing and the user hasn't started typing;
  // otherwise just links to it so saves update that draft, not a duplicate.
  const loadExistingInspection = async () => {
    if (isOfflineNow()) return;
    try {
      const { data, error } = await supabase
        .from('inspections')
        .select('*')
        .eq('facility_id', facility.id)
        .eq('status', 'draft')
        // Several drafts made maybeSingle() error, so no draft opened at all.
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data) return;

      const serverSavedAt = new Date(data.updated_at).getTime();
      if (!userEditedRef.current && !clonedResponses && serverSavedAt > shownAtRef.current) {
        shownAtRef.current = serverSavedAt;
        applyResponses(data.responses);
        setHasUnsavedChanges(false);
        setOpenedDraft({ startedBy: draftStarterName(data), startedAt: data.created_at, savedAt: data.updated_at, deviceOnly: false });
        clearFacilityBackups(facility.id);
      } else if (!clonedResponses) {
        setOpenedDraft(prev => prev && { ...prev, startedBy: draftStarterName(data), startedAt: data.created_at, deviceOnly: false });
      }
      setExistingInspection(data);
    } catch (err) {
      // The form is already open on whatever was available locally.
      console.error('[InspectionForm] Error loading existing inspection:', err);
    }
  };

  // Photos live in their own table; merge them in once a draft and template exist.
  useEffect(() => {
    if (existingInspection?.id && template) loadPhotosForInspection(existingInspection.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingInspection?.id, template?.id]);

  const loadAccountBranding = async () => {
    const effectiveAccountId = accountId || userId;
    try {
      const cached = await getCachedAccountBranding(effectiveAccountId);
      if (cached) setAccountBranding(cached);
    } catch {
      // ignore cache errors
    }

    if (isOfflineNow()) return;

    try {
      const { data, error } = await supabase
        .from('accounts')
        .select('company_name, logo_url')
        .eq('id', effectiveAccountId)
        .maybeSingle();

      if (error) throw error;
      const branding = data || {};
      setAccountBranding(branding);
      void cacheAccountBranding(effectiveAccountId, branding);
    } catch (err) {
      console.error('Error loading account branding:', err);
    }
  };

  const buildLocalInspectionSnapshot = (
    inspectionId: string,
    status: 'draft' | 'completed',
    inspectionData: Record<string, unknown>,
  ): Inspection => {
    const nowIso = (inspectionData.updated_at as string) || new Date().toISOString();
    return {
      id: inspectionId,
      facility_id: facility.id,
      user_id: existingInspection?.user_id || userId,
      account_id: (inspectionData.account_id as string) || accountId || userId,
      team_number: teamNumber,
      template_id: (inspectionData.template_id as string) || template?.id || '',
      inspector_name: (inspectionData.inspector_name as string) || 'Draft',
      inspector_email: (inspectionData.inspector_email as string | null) ?? null,
      conducted_at: existingInspection?.conducted_at || (inspectionData.conducted_at as string) || nowIso,
      responses: (inspectionData.responses as InspectionResponse[]) || [],
      signature_data: (inspectionData.signature_data as string | null) ?? null,
      status,
      flagged_items_count: Number(inspectionData.flagged_items_count ?? 0),
      actions_count: Number(inspectionData.actions_count ?? 0),
      created_at: existingInspection?.created_at || nowIso,
      updated_at: nowIso,
    };
  };

  const autoSaveDraft = useCallback(async () => {
    if (!template || responses.length === 0 || isSaving) return;

    setIsAutoSaving(true);
    const manualSaveSeqAtStart = manualSaveSeqRef.current;
    const backupIfStillCurrent = () => {
      if (manualSaveSeqRef.current === manualSaveSeqAtStart) saveToLocalStorage();
    };
    try {
      const { flaggedCount, actionsCount } = calculateCounts();
      const effectiveAccountId = accountId || userId;

      const resolvedIdentity = inspectionAuthorship(
        'draft',
        resolveInspectionIdentity(inspectionIdentity, signature?.signature_name),
        existingInspection,
      );
      const nowIso = new Date().toISOString();
      const inspectionData = {
        facility_id: facility.id,
        account_id: effectiveAccountId,
        team_number: teamNumber,
        template_id: template.id,
        inspector_name: resolvedIdentity.inspectorName,
        inspector_email: resolvedIdentity.inspectorEmail,
        conducted_at: existingInspection?.conducted_at || nowIso,
        responses,
        signature_data: null,
        status: 'draft' as const,
        flagged_items_count: flaggedCount,
        actions_count: actionsCount,
        updated_at: nowIso,
      };

      const queueDraftOffline = async () => {
        const localId = existingInspection?.id ?? generateOfflineUuid();
        const snapshot = buildLocalInspectionSnapshot(localId, 'draft', inspectionData);
        await enqueueInspectionSave({
          accountId: effectiveAccountId,
          userId,
          facilityId: facility.id,
          facilityName: facility.name,
          inspectionId: localId,
          inspectionData,
          snapshotInspection: snapshot,
          status: 'draft',
        });
        setExistingInspection(snapshot);
        backupIfStillCurrent();
        setLastAutoSave(new Date());
      };

      if (isOfflineNow()) {
        await queueDraftOffline();
        return;
      }

      try {
        if (existingInspection) {
          // Only ever update a row that is still a draft: if a stale list
          // linked an inspection someone has since completed, autosave must
          // not turn it back into a draft and clear its signature.
          const { error } = await supabase
            .from('inspections')
            .update(inspectionData)
            .eq('id', existingInspection.id)
            .eq('status', 'draft');
          if (error) throw error;
        } else {
          const { data, error } = await supabase
            .from('inspections')
            .insert(inspectionData)
            .select()
            .single();
          if (error) throw error;

          if (data) {
            setExistingInspection(data);
          }
        }
      } catch (networkErr) {
        if (isOfflineOrNetworkError(networkErr)) {
          await queueDraftOffline();
          return;
        }
        throw networkErr;
      }

      // Also save to localStorage as backup
      backupIfStillCurrent();

      setLastAutoSave(new Date());
      console.log('[InspectionForm] Auto-save completed', {
        facilityId: facility.id,
        responseCount: responses.length,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('[InspectionForm] Auto-save failed:', error);
      // Still save to localStorage even if database save fails
      backupIfStillCurrent();
    } finally {
      setIsAutoSaving(false);
    }
  }, [template, responses, isSaving, facility.id, facility.name, accountId, userId, teamNumber, signature, inspectionIdentity, existingInspection, saveToLocalStorage]);

  // Auto-save effect - triggers 30 seconds after changes
  useEffect(() => {
    if (hasUnsavedChanges && responses.length > 0) {
      // Clear existing timer
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }

      // Set new timer for 30 seconds
      autoSaveTimerRef.current = window.setTimeout(() => {
        autoSaveDraft();
      }, 30000);
    }

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [hasUnsavedChanges, responses, autoSaveDraft]);

  // Save to localStorage immediately when app loses focus
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden && hasUnsavedChanges) {
        console.log('[InspectionForm] App hidden, saving to localStorage');
        saveToLocalStorage();
      }
    };

    const handlePageHide = () => {
      if (hasUnsavedChanges) {
        console.log('[InspectionForm] Page hiding, saving to localStorage');
        saveToLocalStorage();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [hasUnsavedChanges, saveToLocalStorage]);

  const updateResponse = (questionId: string, updates: Partial<InspectionResponse>) => {
    setResponses(prev =>
      prev.map(r => {
        if (r.question_id === questionId) {
          const updatedResponse = { ...r, ...updates };

          // Action Required is only shown (and only means anything) for "No".
          if (updates.answer !== undefined && updates.answer !== 'no') {
            updatedResponse.action_required = false;
          }

          return updatedResponse;
        }
        return r;
      })
    );
    userEditedRef.current = true;
    setHasUnsavedChanges(true);
  };

  const updateEvent = (questionId: string, eventId: string, description: string) => {
    setResponses(prev => prev.map(r => r.question_id === questionId
      ? { ...r, events: (r.events ?? []).map(e => e.id === eventId ? { ...e, description } : e) }
      : r));
    userEditedRef.current = true;
    setHasUnsavedChanges(true);
  };

  const rememberDescription = (questionId: string, description: string) => {
    if (!description.trim()) return;
    setRecentDescriptions(current => {
      const next = rememberInspectionDescription(current, questionId, description);
      try {
        localStorage.setItem(descriptionHistoryKey, JSON.stringify(next));
      } catch (error) {
        console.error('[InspectionForm] Failed to save recent description:', error);
      }
      return next;
    });
  };

  const applyRecentDescription = (questionId: string, eventId: string | null, description: string) => {
    if (eventId) updateEvent(questionId, eventId, description);
    else updateResponse(questionId, { comments: description });
    rememberDescription(questionId, description);
  };

  const addEvent = (questionId: string) => {
    setResponses(prev => prev.map(r => r.question_id === questionId
      ? { ...r, events: [...(r.events ?? []), createInspectionEvent()] }
      : r));
    userEditedRef.current = true;
    setHasUnsavedChanges(true);
  };

  const removeEvent = async (questionId: string, eventId: string | null, eventNumber: number, photos: InspectionPhoto[]) => {
    const response = responses.find(r => r.question_id === questionId);
    const promotesNext = eventId === null && Boolean(response?.events?.length);
    const photoText = photos.length > 0
      ? ` and its ${photos.length} photo${photos.length === 1 ? '' : 's'}`
      : '';
    const message = `Delete Event ${eventNumber}${photoText}?${promotesNext ? ' Event 2 will become Event 1.' : ''}`;
    if (!confirm(message)) return;
    for (const photo of photos) {
      if (!(await handlePhotoDelete(questionId, photo, { skipConfirm: true }))) return;
    }
    setResponses(prev => prev.map(r => r.question_id === questionId
      ? deleteInspectionEvent(r, eventId)
      : r));
    userEditedRef.current = true;
    setHasUnsavedChanges(true);
  };

  const photoKey = (questionId: string, eventId: string | null) => `${questionId}:${eventId ?? 'first'}`;

  // No per-question cap: an event can hold as many photos as it needs.
  const handlePhotoUpload = async (questionId: string, files: FileList, eventId: string | null = null) => {
    if (!existingInspection) {
      alert('Please save the inspection as a draft before adding photos.');
      return;
    }

    const uploadKey = photoKey(questionId, eventId);
    setUploadingPhotos(prev => ({ ...prev, [uploadKey]: true }));

    try {
      const uploadedPhotos: InspectionPhoto[] = [];
      const filesArray = Array.from(files);
      const batchStartedAt = Date.now();

      for (let i = 0; i < filesArray.length; i++) {
        const file = filesArray[i];

        console.log('[Photo Upload] Processing file:', {
          name: file.name,
          type: file.type,
          size: file.size,
        });

        // Convert image to JPEG for consistent handling (especially for HEIC/HEIF from iPhone)
        let processedFile: File | Blob = file;

        const imageUrl = URL.createObjectURL(file);
        try {
          // Create an image element to load the file
          const img = new Image();

          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = imageUrl;
          });

          // Create a canvas to convert the image to JPEG
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');

          if (!ctx) {
            console.warn('[Photo Upload] Canvas context not available, using original file');
          } else {
            // Resize if image is too large (max 1920px width/height)
            let width = img.width;
            let height = img.height;
            const maxDimension = 1920;

            if (width > maxDimension || height > maxDimension) {
              if (width > height) {
                height = (height / width) * maxDimension;
                width = maxDimension;
              } else {
                width = (width / height) * maxDimension;
                height = maxDimension;
              }
            }

            canvas.width = width;
            canvas.height = height;
            ctx.drawImage(img, 0, 0, width, height);

            // Convert to JPEG blob
            const blob = await new Promise<Blob | null>((resolve) => {
              canvas.toBlob(resolve, 'image/jpeg', 0.85);
            });

            if (blob) {
              processedFile = blob;
              console.log('[Photo Upload] Converted to JPEG, size:', blob.size);
            }
          }
        } catch (conversionError) {
          console.warn('[Photo Upload] Image conversion failed, using original file:', conversionError);
        } finally {
          URL.revokeObjectURL(imageUrl);
        }

        if (processedFile.size > 5 * 1024 * 1024) {
          console.warn(`Photo "${file.name}" is too large even after conversion. Skipping.`);
          continue;
        }

        const createdAtIso = photoCreatedAtForBatch(batchStartedAt, i);
        const effectiveAccountId = accountId || userId;

        const queuePhotoOffline = async () => {
          const { photo } = await enqueueInspectionPhoto({
            accountId: effectiveAccountId,
            facilityId: facility.id,
            facilityName: facility.name,
            inspectionId: existingInspection.id,
            questionId,
            eventId,
            fileName: file.name,
            fileSize: processedFile.size || file.size,
            blob: processedFile,
            createdAtIso,
          });
          uploadedPhotos.push(photo);
        };

        if (isOfflineNow()) {
          await queuePhotoOffline();
          continue;
        }

        const fileName = `${existingInspection.id}/${questionId}/${Date.now()}_${i}.jpg`;
        console.log('[Photo Upload] Uploading to:', fileName);

        try {
          const { error: uploadError } = await supabase.storage
            .from('inspection-photos')
            .upload(fileName, processedFile, {
              contentType: 'image/jpeg',
            });

          if (uploadError) throw uploadError;

          console.log('[Photo Upload] Upload successful');

          const { data: photoData, error: insertError } = await supabase
            .from('inspection_photos')
            .insert({
              inspection_id: existingInspection.id,
              question_id: questionId,
              photo_url: fileName,
              file_name: file.name,
              file_size: file.size,
              created_at: photoCreatedAtForBatch(batchStartedAt, i),
            })
            .select()
            .single();

          if (insertError) throw insertError;

          console.log('[Photo Upload] Database insert successful');
          uploadedPhotos.push(photoData);
        } catch (photoErr) {
          if (isOfflineOrNetworkError(photoErr)) {
            console.warn('[Photo Upload] Network error; queueing photo offline:', photoErr);
            await queuePhotoOffline();
            continue;
          }
          console.error('[Photo Upload] Upload/insert error:', photoErr);
          continue;
        }
      }

      if (uploadedPhotos.length > 0) {
        const next = responsesRef.current.map(r =>
          r.question_id === questionId
            ? {
                ...r,
                photos: prependPhotoBatch(r.photos || [], uploadedPhotos),
                ...(eventId ? { events: claimPhotosForEvent(r.events, eventId, uploadedPhotos.map(p => p.id)) } : {}),
              }
            : r
        );
        setResponses(next);
        userEditedRef.current = true;
        setHasUnsavedChanges(true);
        // Which event a photo belongs to lives in the responses JSON; save it
        // now rather than at the next autosave so a closed form can't drop it.
        if (eventId) {
          const updatedAt = new Date().toISOString();
          const queueEventClaimOffline = async () => {
            const effectiveAccountId = accountId || userId;
            const author = inspectionAuthorship(
              existingInspection.status,
              resolveInspectionIdentity(inspectionIdentity, signature?.signature_name),
              existingInspection,
            );
            const flaggedCount = next.filter(r => r.answer === 'no').length;
            const actionsCount = next.filter(r => r.answer === 'no' && r.action_required).length;
            const inspectionData = {
              facility_id: facility.id,
              account_id: effectiveAccountId,
              team_number: teamNumber,
              template_id: template?.id,
              inspector_name: author.inspectorName,
              inspector_email: author.inspectorEmail,
              conducted_at: existingInspection.conducted_at || updatedAt,
              responses: next,
              signature_data: existingInspection.signature_data ?? null,
              status: existingInspection.status,
              flagged_items_count: flaggedCount,
              actions_count: actionsCount,
              updated_at: updatedAt,
            };
            const snapshot = buildLocalInspectionSnapshot(existingInspection.id, existingInspection.status, inspectionData);
            await enqueueInspectionSave({
              accountId: effectiveAccountId,
              userId,
              facilityId: facility.id,
              facilityName: facility.name,
              inspectionId: existingInspection.id,
              inspectionData,
              snapshotInspection: snapshot,
              status: existingInspection.status,
            });
          };
          if (isOfflineNow()) {
            await queueEventClaimOffline();
          } else {
            try {
              const { error: linkError } = await supabase
                .from('inspections')
                .update({ responses: next, updated_at: updatedAt })
                .eq('id', existingInspection.id);
              if (linkError) throw linkError;
            } catch (linkErr) {
              if (isOfflineOrNetworkError(linkErr)) {
                await queueEventClaimOffline();
              } else {
                console.error('[Photo Upload] Could not save event photos:', linkErr);
              }
            }
          }
        }
      } else {
        console.error('No photos were uploaded successfully');
        alert('Failed to upload photos. Please check file format and try again.');
      }
    } catch (err: any) {
      console.error('Error uploading photo:', err);
      alert('Failed to upload photo: ' + (err.message || 'Unknown error'));
    } finally {
      setUploadingPhotos(prev => ({ ...prev, [uploadKey]: false }));
    }
  };

  const handlePhotoDelete = async (questionId: string, photo: InspectionPhoto, { skipConfirm = false } = {}) => {
    if (!skipConfirm && !confirm('Are you sure you want to delete this photo?')) {
      return false;
    }

    const applyLocalPhotoRemoval = () => {
      setResponses(prev =>
        prev.map(r =>
          r.question_id === questionId
            ? { ...r, photos: (r.photos || []).filter(p => p.id !== photo.id), events: releasePhoto(r.events, photo.id) }
            : r
        )
      );
      userEditedRef.current = true;
      setHasUnsavedChanges(true);
    };

    try {
      // photo_url is the storage path; older rows may hold a full public URL.
      const fileName = photo.photo_url.includes('/inspection-photos/')
        ? photo.photo_url.split('/inspection-photos/')[1]
        : photo.photo_url;

      if (isOfflineNow()) {
        await enqueueInspectionPhotoDelete({
          accountId: accountId || userId,
          facilityId: facility.id,
          inspectionId: photo.inspection_id || existingInspection?.id || '',
          photoId: photo.id,
          storagePath: fileName,
          fileName: photo.file_name,
        });
        applyLocalPhotoRemoval();
        return true;
      }

      const { error: deleteError } = await supabase
        .from('inspection_photos')
        .delete()
        .eq('id', photo.id);

      if (deleteError) throw deleteError;

      await supabase.storage
        .from('inspection-photos')
        .remove([fileName]);

      applyLocalPhotoRemoval();
      return true;
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        const fileName = photo.photo_url.includes('/inspection-photos/')
          ? photo.photo_url.split('/inspection-photos/')[1]
          : photo.photo_url;
        await enqueueInspectionPhotoDelete({
          accountId: accountId || userId,
          facilityId: facility.id,
          inspectionId: photo.inspection_id || existingInspection?.id || '',
          photoId: photo.id,
          storagePath: fileName,
          fileName: photo.file_name,
        });
        applyLocalPhotoRemoval();
        return true;
      }
      console.error('Error deleting photo:', err);
      alert('Failed to delete photo: ' + (err.message || 'Unknown error'));
      return false;
    }
  };

  const handleClose = () => {
    if (hasUnsavedChanges) {
      setShowCloseWarning(true);
    } else {
      onClose?.();
    }
  };

  const confirmClose = () => {
    setShowCloseWarning(false);
    // "Discard Changes" must not come back as a restored backup next time,
    // including from the unmount cleanup or an autosave still in flight.
    setHasUnsavedChanges(false);
    finalizedRef.current = true;
    clearFacilityBackups(facility.id);
    onClose?.();
  };

  const calculateCounts = () => {
    const flaggedCount = responses.filter(r => r.answer === 'no').length;
    const actionsCount = responses.filter(r => r.answer === 'no' && r.action_required).length;
    return { flaggedCount, actionsCount };
  };

  // Helper function to perform the actual save operation
  const completeSave = async (status: 'draft' | 'completed', responsesToSave = responses) => {
    setIsSaving(true);

    try {
      // Recalculate counts with the responses being saved
      const flaggedCount = responsesToSave.filter(r => r.answer === 'no').length;
      const actionsCount = responsesToSave.filter(r => r.answer === 'no' && r.action_required).length;

      const effectiveAccountId = accountId || userId;
      // Whoever submits signs it and is the inspector of record.
      const resolvedIdentity = inspectionAuthorship(
        status,
        resolveInspectionIdentity(inspectionIdentity, signature?.signature_name),
        existingInspection,
      );
      const nowIso = new Date().toISOString();
      const inspectionData = {
        facility_id: facility.id,
        account_id: effectiveAccountId,
        team_number: teamNumber,
        template_id: template?.id,
        inspector_name: resolvedIdentity.inspectorName,
        inspector_email: resolvedIdentity.inspectorEmail,
        conducted_at: existingInspection?.conducted_at || nowIso,
        responses: responsesToSave,
        signature_data: status === 'completed' ? signature?.signature_data ?? null : null,
        status,
        flagged_items_count: flaggedCount,
        actions_count: actionsCount,
        updated_at: nowIso,
      };

      const finishSave = async (savedInspection: Inspection, savedOffline: boolean) => {
        setExistingInspection(savedInspection);
        manualSaveSeqRef.current += 1;
        // Before clearing: the unmount cleanup must not write it back.
        setHasUnsavedChanges(false);
        if (status === 'completed') finalizedRef.current = true;

        try {
          clearFacilityBackups(facility.id);
          console.log('[InspectionForm] Cleared localStorage backup after save');
        } catch (error) {
          console.error('[InspectionForm] Failed to clear localStorage:', error);
        }

        if (status === 'completed') {
          if (onInspectionCompletedWithFacility) {
            await onInspectionCompletedWithFacility(facility, savedInspection.id);
          }
          if (onSaved) onSaved();
          if (savedOffline) {
            alert('Inspection completed offline and queued for sync! It will upload automatically when you reconnect.');
          }
          if (onClose) onClose();
        } else {
          setLastAutoSave(new Date());
          alert(
            savedOffline
              ? 'Draft saved offline! You can continue adding photos — everything will sync automatically when you reconnect.'
              : 'Draft saved successfully! You can continue uploading photos.'
          );
        }
      };

      const queueOfflineAndFinish = async () => {
        const localId = existingInspection?.id ?? generateOfflineUuid();
        const snapshot = buildLocalInspectionSnapshot(localId, status, inspectionData);
        await enqueueInspectionSave({
          accountId: effectiveAccountId,
          userId,
          facilityId: facility.id,
          facilityName: facility.name,
          inspectionId: localId,
          inspectionData,
          snapshotInspection: snapshot,
          status,
        });
        await finishSave(snapshot, true);
      };

      if (isOfflineNow()) {
        await queueOfflineAndFinish();
        return;
      }

      let savedInspection: Inspection;
      try {
        if (existingInspection) {
          const { data, error } = await supabase
            .from('inspections')
            .update(inspectionData)
            .eq('id', existingInspection.id)
            .select('*')
            .single();

          if (error) throw error;
          savedInspection = data as Inspection;
        } else {
          const { data, error } = await supabase
            .from('inspections')
            .insert(inspectionData)
            .select('*')
            .single();

          if (error) throw error;
          savedInspection = data as Inspection;
        }
      } catch (writeErr) {
        if (isOfflineOrNetworkError(writeErr)) {
          console.warn('[InspectionForm] Network error on save; queueing offline:', writeErr);
          await queueOfflineAndFinish();
          return;
        }
        throw writeErr;
      }

      await finishSave(savedInspection, false);
    } catch (err) {
      console.error('[InspectionForm] Error saving inspection:', err);
      alert('Failed to save inspection. Your progress has been saved locally.');
      // Save to localStorage as backup
      saveToLocalStorage();
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async (status: 'draft' | 'completed') => {
    if (!template) return;
    if (status === 'completed') {
      if (!signature) {
        alert('Please set up your signature in Settings > Team Management before completing inspections. Your signature will be automatically applied to all inspections you complete.');
        return;
      }

      // Only check required questions (not optional/comment-only questions)
      const unanswered = responses.filter(r => {
        const question = template.questions.find((q) => q.id === r.question_id);
        const isOptional = question?.type === 'comment' || question?.optional;
        return !isOptional && !r.answer;
      });

      if (unanswered.length > 0) {
        // Check if ALL questions are unanswered (empty survey)
        const allUnanswered = responses.every(r => {
          const question = template.questions.find((q) => q.id === r.question_id);
          const isOptional = question?.type === 'comment' || question?.optional;
          if (isOptional) return true; // Skip optional questions
          return !r.answer;
        });

        if (allUnanswered) {
          // Special case: No questions answered at all
          const confirmed = window.confirm(
            'No questions have been answered. Do you want to complete this inspection with all questions marked as "Yes" (100% passed)?'
          );

          if (confirmed) {
            // Auto-fill all required questions with 'yes'
            const updatedResponses: InspectionResponse[] = responses.map(r => {
              const question = template.questions.find((q) => q.id === r.question_id);
              const isOptional = question?.type === 'comment' || question?.optional;

              if (isOptional) {
                return r; // Keep optional questions as is
              }

              // Fill with 'yes' for all required questions
              return {
                ...r,
                answer: 'yes' as const,
                action_required: false,
                comments: r.comments || ''
              };
            });

            // Update the responses state before saving
            setResponses(updatedResponses);

            // Continue with save using updated responses
            await completeSave(status, updatedResponses);
            return;
          } else {
            // User cancelled - don't save
            return;
          }
        } else {
          // Some questions answered, some not - show error
          alert('Please answer all required questions before completing the inspection');
          return;
        }
      }
    }

    // Normal save path (no auto-fill needed)
    await completeSave(status);
  };

  if (loadError) {
    return (
      <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4 sm:p-8">
        <div className="max-w-md w-full">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl overflow-hidden transition-colors">
            <div className="bg-red-50 dark:bg-red-900/20 border-b-2 border-red-200 dark:border-red-800 p-4">
              <div className="flex items-center gap-3">
                <AlertTriangle className="w-8 h-8 text-red-600 dark:text-red-400 flex-shrink-0" />
                <h3 className="text-lg font-bold text-red-900 dark:text-red-200">Failed to Load Inspection Form</h3>
              </div>
            </div>
            <div className="p-6">
              <p className="text-red-800 dark:text-red-300 mb-6">{loadError}</p>
              <div className="flex gap-3">
                <button
                  onClick={() => {
                    setLoadError(null);
                    loadTemplate();
                  }}
                  className="flex-1 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors font-medium"
                >
                  Try Again
                </button>
                <button
                  onClick={onClose}
                  className="flex-1 px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-white rounded-lg hover:bg-gray-300 dark:hover:bg-gray-600 transition-colors font-medium"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!template) {
    return (
      <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4 sm:p-8">
        <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-8 max-w-md w-full transition-colors">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
            <p className="text-gray-700 dark:text-gray-200 text-lg font-medium">Loading inspection form...</p>
            <p className="text-gray-500 dark:text-gray-400 text-sm mt-2">Preparing your inspection template...</p>
            {onClose && (
              <button
                onClick={onClose}
                className="mt-4 text-sm text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-white underline"
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const { flaggedCount, actionsCount } = calculateCounts();

  const formContent = (
    <div className="fixed inset-0 bg-white dark:bg-gray-900 flex flex-col overflow-hidden" style={{ zIndex: 99999 }}>
      <div className="flex-shrink-0 bg-gradient-to-r from-blue-600 to-blue-700 text-white px-4 pb-3 pt-3 sm:p-4 z-[101]">
        {accountBranding.logo_url && (
          <div className="relative flex justify-center mb-3 bg-white dark:bg-gray-800 rounded-lg p-1.5 sm:mb-4 sm:p-2">
            <button
              onClick={handleClose}
              className="absolute left-2 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-blue-500 hover:bg-blue-50 hover:text-blue-700 active:bg-blue-100 sm:hidden"
              aria-label="Back"
              data-testid="inspection-mobile-back-in-brand"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <img
              src={accountBranding.logo_url}
              alt="Company Logo"
              className="h-11 w-auto object-contain sm:h-12"
            />
          </div>
        )}
        <div className={`${accountBranding.logo_url ? 'hidden sm:flex' : 'flex'} items-center justify-between mb-3`}>
          <button
            onClick={handleClose}
            className="p-2 hover:bg-white/20 rounded-md transition-colors sm:hidden"
            aria-label="Back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <button
            onClick={handleClose}
            className="hidden sm:block p-2 hover:bg-white/20 rounded-md transition-colors"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-xl font-bold">{template.name}</h2>
            <p className="text-sm text-blue-100 mt-1">{facility.name}</p>
          </div>
          <div className="text-right text-sm">
            <p className="font-semibold">
              {resolveInspectionIdentity(inspectionIdentity, signature?.signature_name).inspectorName}
            </p>
            <p className="text-blue-100">{new Date().toLocaleDateString()}</p>
          </div>
        </div>
        <div className="flex gap-4 mt-3 text-sm">
          <span className="flex items-center gap-1">
            <AlertTriangle className="w-4 h-4" />
            Flagged: {flaggedCount}
          </span>
          <span className="flex items-center gap-1">
            <FileText className="w-4 h-4" />
            Actions: {actionsCount}
          </span>
          {isAutoSaving && (
            <span className="flex items-center gap-1 text-blue-200">
              <Clock className="w-4 h-4 animate-pulse" />
              Saving...
            </span>
          )}
          {lastAutoSave && !isAutoSaving && (
            <span className="flex items-center gap-1 text-blue-200">
              <CheckCircle className="w-4 h-4" />
              Saved {new Date().getTime() - lastAutoSave.getTime() < 60000 ? 'just now' : `${Math.round((new Date().getTime() - lastAutoSave.getTime()) / 60000)}m ago`}
            </span>
          )}
        </div>
      </div>

      {openedDraft && (
        <div className="flex-shrink-0 flex items-center gap-1.5 border-b border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-200">
          <Clock className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate">
            {openedDraft.deviceOnly
              ? `Unsaved answers restored from this device · ${formatDraftTimestamp(openedDraft.savedAt)}`
              : [
                  openedDraft.startedBy ? `Started by ${openedDraft.startedBy}` : 'Draft started',
                  openedDraft.startedAt ? formatDraftTimestamp(openedDraft.startedAt) : null,
                  `Last saved ${formatDraftTimestamp(lastAutoSave ?? openedDraft.savedAt)}`,
                ].filter(Boolean).join(' · ')}
          </span>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3 sm:space-y-4 max-w-full">
        <InspectionSignage
          inspectionId={existingInspection?.id}
          accountId={accountId || userId}
          facilityId={facility.id}
          canEdit
        />
        {template.questions.map((question: any, index: number) => {
          const response = responses.find(r => r.question_id === question.id);
          if (!response) return null;

          const isCommentOnly = question.type === 'comment' || question.optional;

          return (
            <div
              key={question.id}
              className={`p-3 sm:p-4 border-2 rounded-lg transition-colors ${response.answer === 'no' ? 'border-red-300 bg-red-50 dark:bg-red-900/10 dark:border-red-800' : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800'
                }`}
            >
              <div className="flex items-start gap-2 sm:gap-3">
                <span className="flex-shrink-0 w-7 h-7 sm:w-8 sm:h-8 bg-blue-100 text-blue-700 rounded-full flex items-center justify-center font-semibold text-xs sm:text-sm whitespace-nowrap">
                  {index + 1}
                </span>
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-gray-900 dark:text-white mb-2 sm:mb-3 text-sm sm:text-base">
                    {question.text}
                    {isCommentOnly && (
                      <span className="ml-2 text-xs text-gray-500 font-normal">(Optional)</span>
                    )}
                  </p>

                  {!isCommentOnly && (
                    <div className="flex gap-2 mb-2 sm:mb-3">
                      <button
                        onClick={() => updateResponse(question.id, { answer: 'yes' })}
                        className={`flex-1 py-2 px-2 sm:px-4 rounded-md font-medium transition-colors ${response.answer === 'yes'
                          ? 'bg-green-600 text-white'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                      >
                        <CheckCircle className="w-4 h-4 sm:w-5 sm:h-5 mx-auto" />
                        <span className="text-xs mt-1 block">Yes</span>
                      </button>
                      <button
                        onClick={() => updateResponse(question.id, { answer: 'no' })}
                        className={`flex-1 py-2 px-2 sm:px-4 rounded-md font-medium transition-colors ${response.answer === 'no'
                          ? 'bg-red-600 text-white'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                      >
                        <XCircle className="w-4 h-4 sm:w-5 sm:h-5 mx-auto" />
                        <span className="text-xs mt-1 block">No</span>
                      </button>
                      <button
                        onClick={() => updateResponse(question.id, { answer: 'na' })}
                        className={`flex-1 py-2 px-2 sm:px-4 rounded-md font-medium transition-colors ${response.answer === 'na'
                          ? 'bg-gray-600 text-white'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                          }`}
                      >
                        <span className="text-sm">N/A</span>
                      </button>
                    </div>
                  )}

                  {(() => {
                    const groups = groupResponseEvents(response, response.photos || []);
                    const numbered = groups.length > 1;
                    return (
                      <div className="space-y-2">
                        {groups.map((group, eventIndex) => {
                          const key = photoKey(question.id, group.eventId);
                          return (
                            <div
                              key={group.eventId ?? 'first'}
                              className={numbered ? 'rounded-md border border-gray-200 dark:border-gray-700 bg-white/60 dark:bg-gray-800/60 p-2' : ''}
                            >
                              {numbered && (
                                <div className="mb-1 flex items-center justify-between">
                                  <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">Event {eventIndex + 1}</span>
                                  <button
                                    type="button"
                                    onClick={() => removeEvent(question.id, group.eventId, eventIndex + 1, group.photos)}
                                    className="p-1 text-gray-400 hover:text-red-600 rounded"
                                    aria-label={`Delete event ${eventIndex + 1}`}
                                    title={`Delete Event ${eventIndex + 1}`}
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              )}
                              {response.answer === 'no' && (recentDescriptions[question.id]?.length ?? 0) > 0 && (
                                <label className="mb-2 block">
                                  <span className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">
                                    Recent descriptions for this question
                                  </span>
                                  <select
                                    value=""
                                    onChange={(event) => applyRecentDescription(question.id, group.eventId, event.target.value)}
                                    className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 focus:border-blue-500 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
                                    aria-label={`Recent descriptions for question ${index + 1}`}
                                  >
                                    <option value="" disabled>Choose a recent description...</option>
                                    {recentDescriptions[question.id].map(entry => (
                                      <option key={`${entry.usedAt}:${entry.text}`} value={entry.text}>{entry.text}</option>
                                    ))}
                                  </select>
                                </label>
                              )}
                              <textarea
                                value={group.description}
                                onChange={(e) => group.eventId
                                  ? updateEvent(question.id, group.eventId, e.target.value)
                                  : updateResponse(question.id, { comments: e.target.value })}
                                onBlur={() => rememberDescription(question.id, group.description)}
                                placeholder={numbered ? 'Describe what is happening in these photos...' : 'Add comments...'}
                                className="form-textarea mb-2 w-full bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 dark:text-white rounded-md focus:border-blue-500 focus:ring-blue-500"
                                rows={2}
                              />
                              <input
                                ref={el => fileInputRefs.current[key] = el}
                                type="file"
                                accept="image/*"
                                multiple
                                className="hidden"
                                onChange={(e) => {
                                  const files = e.target.files;
                                  if (files && files.length > 0) {
                                    handlePhotoUpload(question.id, files, group.eventId);
                                  }
                                  e.target.value = '';
                                }}
                              />
                              <button
                                type="button"
                                onClick={() => fileInputRefs.current[key]?.click()}
                                disabled={uploadingPhotos[key] || !existingInspection}
                                className="flex items-center gap-2 px-3 py-2 bg-blue-100 text-blue-700 rounded-md hover:bg-blue-200 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
                              >
                                <Camera className="w-4 h-4" />
                                {uploadingPhotos[key] ? 'Uploading...' : 'Add Photo'}
                                {group.photos.length > 0 && (
                                  <span className="ml-1 px-2 py-0.5 bg-blue-600 text-white rounded-full text-xs whitespace-nowrap">
                                    {group.photos.length}
                                  </span>
                                )}
                              </button>
                              {group.photos.length > 0 && (
                                <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2">
                                  {group.photos.map((photo) => (
                                    <PhotoPreview
                                      key={photo.id}
                                      photo={photo}
                                      onDelete={() => handlePhotoDelete(question.id, photo)}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {!existingInspection && (
                          <p className="text-xs text-gray-500">Save as draft to add photos</p>
                        )}
                        <button
                          type="button"
                          onClick={() => addEvent(question.id)}
                          className="flex items-center gap-1.5 text-sm font-medium text-blue-700 dark:text-blue-300 hover:underline"
                        >
                          <Plus className="w-4 h-4" />
                          Add event
                        </button>
                      </div>
                    );
                  })()}

                  {response.answer === 'no' && (
                    <div className="mt-3 p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-700 rounded-md">
                      <label className="flex items-center gap-2 mb-2">
                        <input
                          type="checkbox"
                          checked={response.action_required}
                          onChange={(e) =>
                            updateResponse(question.id, { action_required: e.target.checked })
                          }
                          className="w-3 h-3 rounded border-gray-300 dark:border-gray-600 dark:bg-gray-700 text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-sm font-medium text-yellow-900 dark:text-yellow-200">Action Required</span>
                      </label>
                      {response.action_required && (
                        <textarea
                          value={response.action_notes}
                          onChange={(e) =>
                            updateResponse(question.id, { action_notes: e.target.value })
                          }
                          placeholder="Describe required action..."
                          className="form-textarea w-full bg-white dark:bg-gray-700 border-yellow-300 dark:border-yellow-600 dark:text-white rounded-md focus:border-yellow-500 focus:ring-yellow-500/20"
                          rows={2}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {signatureChecked && !signature && (
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-300 dark:border-yellow-700 rounded-lg p-4 mb-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-yellow-600 dark:text-yellow-500 flex-shrink-0 mt-0.5" />
              <div>
                <h4 className="font-semibold text-yellow-900 dark:text-yellow-200 mb-1">Signature Required</h4>
                <p className="text-sm text-yellow-800 dark:text-yellow-300 mb-2">
                  You need to set up your signature before you can complete inspections. Your signature will be automatically applied to all inspections you complete.
                </p>
                <p className="text-sm text-yellow-800 dark:text-yellow-300">
                  Go to <strong>Settings → Team Management</strong> to create your signature.
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="flex-shrink-0 bg-white dark:bg-gray-800 border-t-2 border-gray-200 dark:border-gray-700 p-4 transition-colors">
        <div className="flex gap-2">
          <button
            onClick={() => handleSave('draft')}
            disabled={isSaving}
            className="flex-1 py-3 px-4 bg-gray-600 text-white rounded-md hover:bg-gray-700 disabled:bg-gray-400 font-medium"
          >
            Save Draft
          </button>
          <button
            onClick={() => handleSave('completed')}
            disabled={isSaving || !signature}
            className="flex-1 py-3 px-4 bg-green-600 text-white rounded-md hover:bg-green-700 disabled:bg-gray-400 font-medium"
          >
            <Save className="w-5 h-5 inline mr-2" />
            Complete
          </button>
        </div>
      </div>

      {showCloseWarning && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[110] p-4">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full p-6 transition-colors">
            <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-4">Unsaved Changes</h3>
            <p className="text-gray-600 dark:text-gray-300 mb-6">
              You have unsaved changes. Are you sure you want to close without saving?
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setShowCloseWarning(false)}
                className="flex-1 px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-white rounded-md hover:bg-gray-300 dark:hover:bg-gray-600 font-medium transition-colors"
              >
                Continue Editing
              </button>
              <button
                onClick={confirmClose}
                className="flex-1 px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium transition-colors"
              >
                Discard Changes
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return createPortal(formContent, document.body);
}
