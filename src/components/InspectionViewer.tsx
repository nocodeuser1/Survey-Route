import InspectionSignage from './InspectionSignage';
import { X, CheckCircle, XCircle, MinusCircle, FileText, Copy, Calendar, User, Image as ImageIcon, Edit3, Edit2, RotateCcw, Clock, Save, AlertTriangle as AlertTriangleIcon, ShieldCheck, MapPin, Trash2 } from 'lucide-react';
import { Inspection, Facility, InspectionTemplate, InspectionPhoto, InspectionResponse, supabase } from '../lib/supabase';
import { groupResponseEvents, reportableEvents, assignAddedPhotosToEvents, deleteInspectionEvent, releasePhoto } from '../utils/inspectionEvents';
import { useState, useEffect } from 'react';
import { isInspectionValid } from '../utils/inspectionUtils';
import { getDisplayTimestamp, hasManualTimestamp, validateTimestamp } from '../utils/inspectionTimestamp';
import { formatInspectionTimestamp } from '../utils/timestampFormatter';
import { instantToZonedParts, zonedPartsToInstant } from '../utils/dateUtils';
import { useAuth } from '../contexts/AuthContext';
import { useAccount } from '../contexts/AccountContext';
import { readCachedInspectionTemplate } from '../utils/inspectionTemplateCache';
import {
  cacheAccountBranding,
  cacheInspectionPhotosMeta,
  enqueueInspectionEdit,
  enqueueInspectionPhoto,
  enqueueInspectionPhotoDelete,
  enqueueInspectionTimestamp,
  getCachedAccountBranding,
  getCachedInspectionPhotosMeta,
  getQueuedInspectionPhotosForInspection,
  getQueuedMediaBlobUrl,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';

function PhotoThumbnail({ photo, onClick }: { photo: InspectionPhoto; onClick: (url: string) => void }) {
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [isQueuedLocal, setIsQueuedLocal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    const loadPhoto = async () => {
      try {
        const localUrl = await getQueuedMediaBlobUrl(photo.id);
        if (!active) return;
        if (localUrl) {
          setIsQueuedLocal(true);
          setPhotoUrl(localUrl);
          return;
        }
        setIsQueuedLocal(false);

        if (isOfflineNow()) {
          setError(true);
          return;
        }

        console.log('[PhotoThumbnail] Loading photo:', photo.id, photo.photo_url);
        const { data, error } = await supabase.storage
          .from('inspection-photos')
          .createSignedUrl(photo.photo_url, 3600);

        if (!active) return;
        if (error) {
          console.error('[PhotoThumbnail] Error creating signed URL:', error);
          setError(true);
        } else if (data?.signedUrl) {
          console.log('[PhotoThumbnail] Signed URL created successfully');
          setPhotoUrl(data.signedUrl);
        } else {
          console.error('[PhotoThumbnail] No signed URL returned');
          setError(true);
        }
      } catch (err) {
        console.error('[PhotoThumbnail] Exception loading photo:', err);
        if (active) setError(true);
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadPhoto();
    return () => { active = false; };
  }, [photo.id, photo.photo_url]);

  if (loading) {
    return (
      <div className="w-full h-24 bg-gray-100 dark:bg-gray-700 rounded-md border border-gray-300 dark:border-gray-600 flex items-center justify-center">
        <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
      </div>
    );
  }

  if (error || !photoUrl) {
    return (
      <div className="w-full h-24 bg-gray-100 dark:bg-gray-700 rounded-md border border-gray-300 dark:border-gray-600 flex items-center justify-center px-2 text-center">
        <div className="text-gray-400 text-xs">
          {isOfflineNow() ? 'Saved on server (offline)' : 'Failed to load'}
        </div>
      </div>
    );
  }

  return (
    <div className="relative group cursor-pointer">
      <img
        src={photoUrl}
        alt={photo.file_name}
        className="w-full h-24 object-cover rounded-md border border-gray-300 dark:border-gray-600 hover:border-blue-500 transition-colors"
        onClick={() => onClick(photoUrl)}
      />
      {isQueuedLocal && (
        <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-amber-500/95 text-white text-[10px] font-semibold shadow">
          Queued
        </span>
      )}
      <div className="absolute bottom-0 left-0 right-0 bg-black/50 text-white text-xs p-1 rounded-b-md truncate">
        {photo.file_name}
      </div>
    </div>
  );
}

interface InspectionViewerProps {
  inspection: Inspection;
  facility: Facility;
  onClose: () => void;
  onClone: () => void;
  canClone?: boolean;
  userId?: string;
  accountId?: string;
  onViewSPCCPlan?: () => void;
  onViewFacilityDetails?: () => void;
}

export default function InspectionViewer({ inspection, facility, onClose, onClone, canClone = true, userId, accountId, onViewSPCCPlan, onViewFacilityDetails }: InspectionViewerProps) {
  const { user: authUser, supabaseUser } = useAuth();
  const { accountRole, isAgencyAdmin } = useAccount();
  const [template, setTemplate] = useState<InspectionTemplate | null>(null);
  const [accountBranding, setAccountBranding] = useState<{ company_name?: string; logo_url?: string }>({});
  const [hideReportTimestamps, setHideReportTimestamps] = useState(false);
  const [photos, setPhotos] = useState<Record<string, InspectionPhoto[]>>({});
  const [selectedPhoto, setSelectedPhoto] = useState<string | null>(null);
  const [showTimestampEditor, setShowTimestampEditor] = useState(false);
  const [editedDate, setEditedDate] = useState('');
  const [editedTime, setEditedTime] = useState('');
  const [savingTimestamp, setSavingTimestamp] = useState(false);
  const [canEditTimestamp, setCanEditTimestamp] = useState(false);
  const [canEditReport, setCanEditReport] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editedResponses, setEditedResponses] = useState<InspectionResponse[]>([]);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [localInspection, setLocalInspection] = useState<Inspection>(inspection);
  const [photosToDelete, setPhotosToDelete] = useState<string[]>([]);
  // New photos per question, each aimed at an event (null = event 1).
  const [newPhotos, setNewPhotos] = useState<Record<string, { file: File; eventId: string | null }[]>>({});
  const [uploadingPhotos, setUploadingPhotos] = useState(false);
  const conductedDate = new Date(getDisplayTimestamp(localInspection));

  useEffect(() => {
    console.log('[InspectionViewer] Component mounted, userId:', userId);
    console.log('[InspectionViewer] Inspection:', inspection);
    loadTemplate();
    loadAccountBranding();
    loadPhotos();
    checkEditPermissions();
    loadReportSettings();
  }, []);

  useEffect(() => {
    checkEditPermissions();
  }, [userId, authUser?.id, supabaseUser?.id, accountRole, isAgencyAdmin, inspection.account_id, inspection.user_id]);

  const checkEditPermissions = async () => {
    const contextAdmin = Boolean(isAgencyAdmin || authUser?.isAgencyOwner || accountRole === 'account_admin');
    const candidateUserIds = Array.from(new Set([userId, authUser?.id, supabaseUser?.id].filter(Boolean))) as string[];

    if (candidateUserIds.length === 0 && !contextAdmin) {
      setCanEditTimestamp(false);
      setCanEditReport(false);
      return;
    }

    try {
      let dbAdmin = false;
      if (!contextAdmin && candidateUserIds.length > 0 && inspection.account_id) {
        const { data, error } = await supabase
          .from('account_users')
          .select('role')
          .in('user_id', candidateUserIds)
          .eq('account_id', inspection.account_id);

        if (!error && data) {
          dbAdmin = data.some(r => r.role === 'account_admin');
        }
      }

      const isAdmin = contextAdmin || dbAdmin;
      const isOwner = Boolean(inspection.user_id && candidateUserIds.includes(inspection.user_id));

      setCanEditTimestamp(isAdmin || isOwner);
      setCanEditReport(isAdmin);
    } catch (err) {
      console.error('[InspectionViewer] Error checking permissions:', err);
      setCanEditTimestamp(contextAdmin);
      setCanEditReport(contextAdmin);
    }
  };

  const loadReportSettings = async () => {
    if (!accountId) return;

    try {
      const { data, error } = await supabase
        .from('user_settings')
        .select('hide_report_timestamps')
        .eq('account_id', accountId)
        .maybeSingle();

      if (error) throw error;
      if (data?.hide_report_timestamps !== undefined) {
        setHideReportTimestamps(data.hide_report_timestamps);
      }
    } catch (err) {
      console.error('[InspectionViewer] Error loading report settings:', err);
    }
  };

  const loadTemplate = async () => {
    const templateScope = accountId || inspection.account_id || userId || '';
    const cachedTemplate = templateScope ? readCachedInspectionTemplate(templateScope) : null;
    if (cachedTemplate) setTemplate(cachedTemplate);
    if (isOfflineNow()) return;

    try {
      const { data, error } = await supabase
        .from('inspection_templates')
        .select('*')
        .eq('id', inspection.template_id)
        .maybeSingle();

      if (error) throw error;
      if (data) setTemplate(data);
    } catch (err) {
      console.error('Error loading template:', err);
    }
  };

  const loadAccountBranding = async () => {
    const effectiveAccountId = accountId || inspection.account_id;
    if (effectiveAccountId) {
      const cached = await getCachedAccountBranding(effectiveAccountId);
      if (cached) setAccountBranding(cached);
    }
    if (isOfflineNow()) return;

    try {
      const { data, error } = await supabase
        .from('inspections')
        .select('account_id')
        .eq('id', inspection.id)
        .maybeSingle();

      if (error) throw error;
      const targetAccountId = data?.account_id || effectiveAccountId;
      if (!targetAccountId) return;

      const { data: branding, error: brandingError } = await supabase
        .from('accounts')
        .select('company_name, logo_url')
        .eq('id', targetAccountId)
        .maybeSingle();

      if (brandingError) throw brandingError;
      setAccountBranding(branding || {});
      if (branding) void cacheAccountBranding(targetAccountId, branding);
    } catch (err) {
      console.error('Error loading account branding:', err);
    }
  };

  const loadPhotos = async () => {
    const applyPhotos = (list: InspectionPhoto[]) => {
      const photosByQuestion: Record<string, InspectionPhoto[]> = {};
      for (const photo of list) {
        if (!photosByQuestion[photo.question_id]) {
          photosByQuestion[photo.question_id] = [];
        }
        photosByQuestion[photo.question_id].push(photo);
      }
      setPhotos(photosByQuestion);
    };

    const mergePhotoLists = (primary: InspectionPhoto[], extra: InspectionPhoto[]) => {
      const byId = new Map<string, InspectionPhoto>();
      for (const p of primary) byId.set(p.id, p);
      for (const p of extra) byId.set(p.id, p);
      return Array.from(byId.values()).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
    };

    try {
      const [cachedPhotos, queuedPhotos] = await Promise.all([
        getCachedInspectionPhotosMeta(inspection.id),
        getQueuedInspectionPhotosForInspection(inspection.id),
      ]);
      const embeddedPhotos = (localInspection.responses || []).flatMap(r => r.photos || []);
      const localMerged = mergePhotoLists(mergePhotoLists(embeddedPhotos, cachedPhotos), queuedPhotos);
      if (localMerged.length > 0) applyPhotos(localMerged);

      if (isOfflineNow()) return;

      console.log('[InspectionViewer] Loading photos for inspection:', inspection.id);

      const { data, error } = await supabase
        .from('inspection_photos')
        .select('*')
        .eq('inspection_id', inspection.id)
        .order('created_at', { ascending: false });

      if (error) {
        console.error('[InspectionViewer] Error loading photos from DB:', error);
        throw error;
      }

      console.log('[InspectionViewer] Found photos:', data?.length || 0);
      const serverPhotos = (data || []) as InspectionPhoto[];
      void cacheInspectionPhotosMeta(inspection.id, serverPhotos);
      const latestQueued = await getQueuedInspectionPhotosForInspection(inspection.id);
      applyPhotos(mergePhotoLists(serverPhotos, latestQueued));
    } catch (err) {
      console.error('[InspectionViewer] Error loading photos:', err);
    }
  };

  const handleOpenTimestampEditor = () => {
    const zoned = instantToZonedParts(getDisplayTimestamp(localInspection));
    setEditedDate(zoned.date);
    setEditedTime(zoned.time);
    setShowTimestampEditor(true);
  };

  const handleSaveManualTimestamp = async () => {
    if (!editedDate || !editedTime) {
      alert('Please enter both date and time');
      return;
    }

    const instant = zonedPartsToInstant(editedDate, editedTime);
    if (isNaN(instant.getTime())) {
      alert('Invalid date or time.');
      return;
    }
    const newTimestamp = instant.toISOString();

    if (!validateTimestamp(newTimestamp)) {
      alert('Invalid timestamp. Please ensure the date is not in the future and is valid.');
      return;
    }

    setSavingTimestamp(true);
    try {
      if (isOfflineNow()) {
        await enqueueInspectionTimestamp({
          accountId: accountId || inspection.account_id,
          facilityName: facility.name,
          inspectionId: inspection.id,
          manualTimestamp: newTimestamp,
        });
        setLocalInspection({ ...localInspection, manual_timestamp: newTimestamp });
        setShowTimestampEditor(false);
        return;
      }

      const { error } = await supabase
        .from('inspections')
        .update({ manual_timestamp: newTimestamp })
        .eq('id', inspection.id);

      if (error) throw error;

      setLocalInspection({ ...localInspection, manual_timestamp: newTimestamp });
      setShowTimestampEditor(false);
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueInspectionTimestamp({
          accountId: accountId || inspection.account_id,
          facilityName: facility.name,
          inspectionId: inspection.id,
          manualTimestamp: newTimestamp,
        });
        setLocalInspection({ ...localInspection, manual_timestamp: newTimestamp });
        setShowTimestampEditor(false);
        return;
      }
      console.error('Error saving manual timestamp:', err);
      alert('Failed to save timestamp: ' + err.message);
    } finally {
      setSavingTimestamp(false);
    }
  };

  const handleRestoreOriginalTimestamp = async () => {
    if (!confirm('Are you sure you want to restore the original timestamp?')) {
      return;
    }

    setSavingTimestamp(true);
    try {
      if (isOfflineNow()) {
        await enqueueInspectionTimestamp({
          accountId: accountId || inspection.account_id,
          facilityName: facility.name,
          inspectionId: inspection.id,
          manualTimestamp: null,
        });
        setLocalInspection({ ...localInspection, manual_timestamp: null });
        setShowTimestampEditor(false);
        return;
      }

      const { error } = await supabase
        .from('inspections')
        .update({ manual_timestamp: null })
        .eq('id', inspection.id);

      if (error) throw error;

      setLocalInspection({ ...localInspection, manual_timestamp: null });
      setShowTimestampEditor(false);
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        await enqueueInspectionTimestamp({
          accountId: accountId || inspection.account_id,
          facilityName: facility.name,
          inspectionId: inspection.id,
          manualTimestamp: null,
        });
        setLocalInspection({ ...localInspection, manual_timestamp: null });
        setShowTimestampEditor(false);
        return;
      }
      console.error('Error restoring original timestamp:', err);
      alert('Failed to restore timestamp: ' + err.message);
    } finally {
      setSavingTimestamp(false);
    }
  };

  const handleEnterEditMode = () => {
    setEditedResponses([...localInspection.responses]);
    setIsEditMode(true);
  };

  const handleCancelEdit = () => {
    if (confirm('Are you sure you want to cancel? All changes will be lost.')) {
      setIsEditMode(false);
      setEditedResponses([]);
      setNewPhotos({});
      if (photosToDelete.length > 0) {
        setPhotosToDelete([]);
        loadPhotos();
      }
    }
  };

  const handleResponseChange = (questionId: string, field: keyof InspectionResponse, value: any) => {
    setEditedResponses(prev =>
      prev.map(r => {
        if (r.question_id !== questionId) return r;
        const updated = { ...r, [field]: value };
        if (field === 'answer' && value !== 'no') {
          updated.action_required = false;
        }
        return updated;
      })
    );
  };

  const handleEventChange = (questionId: string, eventId: string, description: string) => {
    setEditedResponses(prev =>
      prev.map(r =>
        r.question_id === questionId
          ? { ...r, events: (r.events ?? []).map(e => e.id === eventId ? { ...e, description } : e) }
          : r
      )
    );
  };

  const handleAddPhotos = (questionId: string, files: FileList, eventId: string | null = null) => {
    const added = Array.from(files).map(file => ({ file, eventId }));
    setNewPhotos(prev => ({
      ...prev,
      [questionId]: [...(prev[questionId] || []), ...added]
    }));
  };

  const handleRemoveExistingPhoto = (photoId: string) => {
    setPhotosToDelete(prev => [...prev, photoId]);
    // A deleted photo must not stay claimed by an event.
    setEditedResponses(prev => prev.map(r => (r.events?.length ? { ...r, events: releasePhoto(r.events, photoId) } : r)));
    setPhotos(prev => {
      const updated = { ...prev };
      Object.keys(updated).forEach(questionId => {
        updated[questionId] = updated[questionId].filter(p => p.id !== photoId);
      });
      return updated;
    });
  };

  const handleRemoveNewPhoto = (questionId: string, index: number) => {
    setNewPhotos(prev => ({
      ...prev,
      [questionId]: prev[questionId].filter((_, i) => i !== index)
    }));
  };

  const handleDeleteEvent = (questionId: string, eventId: string | null, eventNumber: number) => {
    const response = editedResponses.find(r => r.question_id === questionId);
    if (!response) return;
    const eventPhotos = groupResponseEvents(response, photos[questionId] || [])
      .find(group => group.eventId === eventId)?.photos ?? [];
    const stagedCount = (newPhotos[questionId] || []).filter(photo => photo.eventId === eventId).length;
    const photoCount = eventPhotos.length + stagedCount;
    const promotesNext = eventId === null && Boolean(response.events?.length);
    const photoText = photoCount > 0 ? ` and its ${photoCount} photo${photoCount === 1 ? '' : 's'}` : '';
    if (!confirm(`Delete Event ${eventNumber}${photoText}?${promotesNext ? ' Event 2 will become Event 1.' : ''}`)) return;

    for (const photo of eventPhotos) handleRemoveExistingPhoto(photo.id);
    setNewPhotos(prev => ({
      ...prev,
      [questionId]: (prev[questionId] || []).filter(photo => photo.eventId !== eventId),
    }));
    setEditedResponses(prev => prev.map(r => r.question_id === questionId
      ? deleteInspectionEvent(r, eventId)
      : r));
  };

  const handleSaveEdit = async () => {
    if (!confirm('Save changes to this inspection report? The original timestamp will not be changed.')) {
      return;
    }

    setIsSavingEdit(true);
    setUploadingPhotos(true);
    const effectiveAccountId = accountId || inspection.account_id;
    const queueEditOffline = async () => {
      for (const photoId of photosToDelete) {
        const allKnown = Object.values(photos).flat();
        const found = allKnown.find(p => p.id === photoId);
        await enqueueInspectionPhotoDelete({
          accountId: effectiveAccountId,
          facilityId: facility.id,
          inspectionId: inspection.id,
          photoId,
          storagePath: found?.photo_url || '',
          fileName: found?.file_name,
        });
      }

      const addedPhotos: { questionId: string; eventId: string | null; photoId: string }[] = [];
      for (const [questionId, additions] of Object.entries(newPhotos)) {
        for (const { file, eventId } of additions) {
          const { photo } = await enqueueInspectionPhoto({
            accountId: effectiveAccountId,
            facilityId: facility.id,
            facilityName: facility.name,
            inspectionId: inspection.id,
            questionId,
            eventId,
            fileName: file.name,
            fileSize: file.size,
            blob: file,
            createdAtIso: new Date().toISOString(),
          });
          addedPhotos.push({ questionId, eventId, photoId: photo.id });
        }
      }

      const savedResponses = assignAddedPhotosToEvents(editedResponses, addedPhotos);
      const flaggedCount = savedResponses.filter(r => r.answer === 'no').length;
      const actionsCount = savedResponses.filter(r => r.answer === 'no' && r.action_required).length;
      const editedAt = new Date().toISOString();
      const nextEditCount = (localInspection.edit_count || 0) + 1;
      const changes = {
        before: localInspection.responses,
        after: savedResponses,
        timestamp: editedAt,
        photosDeleted: photosToDelete.length,
        photosAdded: Object.values(newPhotos).reduce((sum, additions) => sum + additions.length, 0),
      };

      await enqueueInspectionEdit({
        accountId: effectiveAccountId,
        userId,
        facilityName: facility.name,
        inspectionId: inspection.id,
        responses: savedResponses,
        flaggedCount,
        actionsCount,
        editCount: nextEditCount,
        changesSummary: changes,
        editedAt,
      });

      setEditedResponses(savedResponses);
      setLocalInspection({
        ...localInspection,
        responses: savedResponses,
        flagged_items_count: flaggedCount,
        actions_count: actionsCount,
        last_edited_by: userId,
        last_edited_at: editedAt,
        edit_count: nextEditCount,
      });
      setPhotosToDelete([]);
      setNewPhotos({});
      await loadPhotos();
      setIsEditMode(false);
      alert('Inspection edits saved offline and queued for sync!');
    };

    try {
      if (isOfflineNow()) {
        await queueEditOffline();
        return;
      }

      for (const photoId of photosToDelete) {
        const { data: photoData } = await supabase
          .from('inspection_photos')
          .select('photo_url')
          .eq('id', photoId)
          .single();

        if (photoData?.photo_url) {
          await supabase.storage
            .from('inspection-photos')
            .remove([photoData.photo_url]);
        }

        await supabase
          .from('inspection_photos')
          .delete()
          .eq('id', photoId);
      }

      const addedPhotos: { questionId: string; eventId: string | null; photoId: string }[] = [];
      for (const [questionId, additions] of Object.entries(newPhotos)) {
        for (const { file, eventId } of additions) {
          const fileExt = file.name.split('.').pop();
          const fileName = `${inspection.id}/${questionId}/${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`;

          const { error: uploadError } = await supabase.storage
            .from('inspection-photos')
            .upload(fileName, file);

          if (uploadError) throw uploadError;

          const { data: insertedPhoto, error: dbError } = await supabase
            .from('inspection_photos')
            .insert({
              inspection_id: inspection.id,
              question_id: questionId,
              photo_url: fileName,
              file_name: file.name,
              // file_size is NOT NULL; there is no uploaded_by column.
              file_size: file.size,
            })
            .select('id')
            .single();

          if (dbError) throw dbError;
          if (insertedPhoto?.id) addedPhotos.push({ questionId, eventId, photoId: insertedPhoto.id });
        }
      }

      // Photos added to a later event are claimed by it; event 1 needs nothing.
      const savedResponses = assignAddedPhotosToEvents(editedResponses, addedPhotos);

      const flaggedCount = savedResponses.filter(r => r.answer === 'no').length;
      const actionsCount = savedResponses.filter(r => r.answer === 'no' && r.action_required).length;

      const changes = {
        before: localInspection.responses,
        after: savedResponses,
        timestamp: new Date().toISOString(),
        photosDeleted: photosToDelete.length,
        photosAdded: Object.values(newPhotos).reduce((sum, additions) => sum + additions.length, 0)
      };

      const { error: inspectionError } = await supabase
        .from('inspections')
        .update({
          responses: savedResponses,
          flagged_items_count: flaggedCount,
          actions_count: actionsCount,
          last_edited_by: userId,
          last_edited_at: new Date().toISOString(),
          edit_count: (localInspection.edit_count || 0) + 1
        })
        .eq('id', inspection.id);

      if (inspectionError) throw inspectionError;

      const { error: auditError } = await supabase
        .from('inspection_edits')
        .insert({
          inspection_id: inspection.id,
          edited_by: userId,
          changes_summary: changes,
          edit_reason: 'Agency owner edit'
        });

      if (auditError) throw auditError;

      setEditedResponses(savedResponses);
      setLocalInspection({
        ...localInspection,
        responses: savedResponses,
        flagged_items_count: flaggedCount,
        actions_count: actionsCount,
        last_edited_by: userId,
        last_edited_at: new Date().toISOString(),
        edit_count: (localInspection.edit_count || 0) + 1
      });

      setPhotosToDelete([]);
      setNewPhotos({});
      await loadPhotos();

      setIsEditMode(false);
      alert('Inspection report updated successfully!');
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        try {
          await queueEditOffline();
          return;
        } catch {
          // fall through to alert
        }
      }
      console.error('Error saving inspection edit:', err);
      alert('Failed to save changes: ' + err.message);
    } finally {
      setIsSavingEdit(false);
      setUploadingPhotos(false);
    }
  };

  const getAnswerDisplay = (answer: string | null) => {
    if (answer === 'yes') {
      return (
        <div className="flex items-center gap-2 text-green-700">
          <CheckCircle className="w-5 h-5" />
          <span className="font-medium">Yes</span>
        </div>
      );
    } else if (answer === 'no') {
      return (
        <div className="flex items-center gap-2 text-red-700">
          <XCircle className="w-5 h-5" />
          <span className="font-medium">No</span>
        </div>
      );
    } else if (answer === 'na') {
      return (
        <div className="flex items-center gap-2 text-gray-600 dark:text-gray-400">
          <MinusCircle className="w-5 h-5" />
          <span className="font-medium">N/A</span>
        </div>
      );
    }
    return <span className="text-gray-400 dark:text-gray-500 italic">Not answered</span>;
  };

  const groupedQuestions = template?.questions.reduce((acc: any, question: any) => {
    if (!acc[question.category]) {
      acc[question.category] = [];
    }
    acc[question.category].push(question);
    return acc;
  }, {}) || {};

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-[1000000] p-0 md:p-4"
      onClick={onClose}
    >
      <div
        className="relative bg-white dark:bg-gray-800 md:rounded-lg shadow-xl max-w-4xl w-full h-full md:h-[90vh] flex flex-col overflow-hidden transition-colors duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex-shrink-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 pr-14 transition-colors duration-200">
          <button
            onClick={onClose}
            className="absolute top-4 right-4 w-10 h-10 flex items-center justify-center text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors z-10"
          >
            <X className="w-6 h-6" />
          </button>
          {accountBranding.logo_url && (
            <div className="flex justify-center mb-4">
              <img
                src={accountBranding.logo_url}
                alt="Company Logo"
                className="h-16 w-auto object-contain"
              />
            </div>
          )}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h2 className="text-2xl font-bold text-gray-900 dark:text-white">Inspection Details</h2>
              <p className="text-sm text-gray-900 dark:text-white font-bold mt-1">{facility.name}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onViewFacilityDetails && !isEditMode && (
                <button
                  onClick={() => {
                    onClose();
                    onViewFacilityDetails();
                  }}
                  className="flex items-center gap-2 px-3 py-2 sm:px-4 sm:py-2 border border-blue-600 text-blue-600 dark:border-blue-500 dark:text-blue-500 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors text-sm sm:text-base"
                >
                  <MapPin className="w-3 h-3 sm:w-4 sm:h-4" />
                  <span className="hidden sm:inline">Facility Overview</span>
                  <span className="sm:hidden">Overview</span>
                </button>
              )}
              {canEditReport && !isEditMode && inspection.status === 'completed' && (
                <button
                  onClick={handleEnterEditMode}
                  className="flex items-center gap-2 px-3 py-2 sm:px-4 sm:py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 transition-colors text-sm sm:text-base"
                >
                  <Edit3 className="w-3 h-3 sm:w-4 sm:h-4" />
                  <span className="hidden sm:inline">Edit Report</span>
                  <span className="sm:hidden">Edit</span>
                </button>
              )}
              {isEditMode && (
                <>
                  <button
                    onClick={handleCancelEdit}
                    disabled={isSavingEdit}
                    className="flex items-center gap-2 px-3 py-2 sm:px-4 sm:py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors text-sm sm:text-base disabled:opacity-50"
                  >
                    <X className="w-3 h-3 sm:w-4 sm:h-4" />
                    <span className="hidden sm:inline">Cancel</span>
                  </button>
                  <button
                    onClick={handleSaveEdit}
                    disabled={isSavingEdit || uploadingPhotos}
                    className="flex items-center gap-2 px-3 py-2 sm:px-4 sm:py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors text-sm sm:text-base disabled:opacity-50"
                  >
                    {(isSavingEdit || uploadingPhotos) ? (
                      <div className="animate-spin rounded-full h-3 w-3 sm:h-4 sm:w-4 border-2 border-white border-t-transparent"></div>
                    ) : (
                      <Save className="w-3 h-3 sm:w-4 sm:h-4" />
                    )}
                    <span className="hidden sm:inline">
                      {uploadingPhotos ? 'Uploading Photos...' : isSavingEdit ? 'Saving...' : 'Save Changes'}
                    </span>
                    <span className="sm:hidden">
                      {uploadingPhotos ? 'Uploading...' : isSavingEdit ? 'Saving...' : 'Save'}
                    </span>
                  </button>
                </>
              )}
              {canClone && !isEditMode && (
                <button
                  onClick={onClone}
                  className="flex items-center gap-2 px-3 py-2 sm:px-4 sm:py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm sm:text-base"
                >
                  <Copy className="w-3 h-3 sm:w-4 sm:h-4" />
                  <span className="hidden sm:inline">Clone Inspection</span>
                  <span className="sm:hidden">Clone</span>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {isEditMode && (
            <div className="bg-orange-50 border border-orange-200 rounded-lg px-6 py-3 mb-6">
              <div className="flex items-start gap-3">
                <AlertTriangleIcon className="w-5 h-5 text-orange-600 flex-shrink-0 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-semibold text-orange-900">Edit Mode Active</p>
                  <p className="text-xs text-orange-700 mt-1">
                    You are editing this completed inspection. The original inspection date ({formatInspectionTimestamp(conductedDate, hideReportTimestamps)}) will not be changed.
                  </p>
                </div>
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            <div className="bg-gray-50 dark:bg-gray-700 rounded-lg p-4 transition-colors">
              <div className="flex items-center gap-2 text-gray-600 dark:text-gray-300 mb-1">
                <User className="w-4 h-4" />
                <span className="text-sm font-medium">Inspector</span>
              </div>
              <p className="text-gray-900 dark:text-white font-semibold">{inspection.inspector_name}</p>
              {inspection.inspector_email && (
                <p className="mt-1 break-all text-sm text-gray-500 dark:text-gray-400">{inspection.inspector_email}</p>
              )}
            </div>

            <div className="bg-gray-50 dark:bg-gray-700 rounded-lg p-4 transition-colors">
              <div className="flex items-center justify-between gap-2 text-gray-600 dark:text-gray-300 mb-1">
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4" />
                  <span className="text-sm font-medium">Date & Time</span>
                  {hasManualTimestamp(localInspection) && (
                    <span
                      className="text-xs px-2 py-0.5 bg-blue-100 text-blue-700 rounded"
                      title="Custom timestamp (original preserved)"
                    >
                      Custom
                    </span>
                  )}
                </div>
                {canEditTimestamp && (
                  <button
                    onClick={handleOpenTimestampEditor}
                    className="p-1 text-gray-400 hover:text-blue-600 transition-colors"
                    title="Edit timestamp"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                )}
              </div>
              <p className="text-gray-900 dark:text-white font-semibold">
                {formatInspectionTimestamp(conductedDate, hideReportTimestamps)}
              </p>
            </div>

            <div className="bg-gray-50 dark:bg-gray-700 rounded-lg p-4 transition-colors">
              <div className="flex items-center gap-2 text-gray-600 dark:text-gray-300 mb-1">
                <FileText className="w-4 h-4" />
                <span className="text-sm font-medium">Status</span>
              </div>
              <p className={`font-semibold ${isInspectionValid(inspection) ? 'text-green-600' : 'text-orange-600'}`}>
                {isInspectionValid(inspection) ? 'Valid' : 'Expired'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4 mb-6">
            <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/30 rounded-lg p-4 transition-colors">
              <p className="text-sm text-red-600 dark:text-red-400 font-medium mb-1">Flagged Items</p>
              <p className="text-3xl font-bold text-red-700 dark:text-red-300">{localInspection.flagged_items_count}</p>
            </div>
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800/30 rounded-lg p-4 transition-colors">
              <p className="text-sm text-blue-600 dark:text-blue-400 font-medium mb-1">Action Items</p>
              <p className="text-3xl font-bold text-blue-700 dark:text-blue-300">{localInspection.actions_count}</p>
            </div>
          </div>

          {inspection.signature_data && (
            <div className="mb-6 bg-gray-50 dark:bg-gray-700 rounded-lg p-4 transition-colors">
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-3">Inspector Signature</p>
              <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded p-3 inline-block">
                <img
                  src={inspection.signature_data}
                  alt="Signature"
                  className="h-16"
                />
              </div>
            </div>
          )}

          <InspectionSignage inspectionId={inspection.id} canEdit={canEditReport && !isEditMode} />

          <div className="space-y-6">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white border-b border-gray-200 dark:border-gray-700 pb-2">Inspection Responses</h3>

            {Object.entries(groupedQuestions).map(([category, questions]: [string, any]) => (
              <div key={category} className="space-y-3">
                <h4 className="font-semibold text-gray-800 dark:text-white bg-gray-100 dark:bg-gray-700 px-3 py-2 rounded transition-colors">
                  {category}
                </h4>

                {(questions as any[]).map((question: any) => {
                  const responses = isEditMode ? editedResponses : localInspection.responses;
                  const response = responses.find(r => r.question_id === question.id);

                  return (
                    <div key={question.id} className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg p-4 transition-colors">
                      <div className="flex items-start justify-between gap-4 mb-3">
                        <p className="text-gray-900 dark:text-white font-medium flex-1">{question.text}</p>
                        {question.type === 'comment' ? null : !isEditMode ? (
                          getAnswerDisplay(response?.answer || null)
                        ) : (
                          <div className="flex gap-2">
                            {['yes', 'no', 'na'].map(val => (
                              <button
                                key={val}
                                onClick={() => handleResponseChange(question.id, 'answer', val)}
                                className={`px-3 py-1 rounded text-sm font-medium transition-colors ${response?.answer === val
                                    ? val === 'yes' ? 'bg-green-600 text-white'
                                      : val === 'no' ? 'bg-red-600 text-white'
                                        : 'bg-gray-600 text-white'
                                    : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600'
                                  }`}
                              >
                                {val.toUpperCase()}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {!isEditMode ? (
                        // Each event: its description with its photos underneath.
                        (() => {
                          const groups = reportableEvents(groupResponseEvents(response, photos[question.id] || []));
                          const numbered = groups.length > 1;
                          return groups.map((group, eventIndex) => (
                            (numbered || group.description || group.photos.length > 0) && (
                              <div key={group.eventId ?? 'first'} className={numbered ? 'mt-3 border-l-2 border-blue-200 dark:border-blue-800 pl-3' : 'mt-3'}>
                                {numbered && (
                                  <p className="text-xs font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-300 mb-1">Event {eventIndex + 1}</p>
                                )}
                                {group.description && (
                                  <div className="bg-gray-50 dark:bg-gray-700/50 rounded p-3">
                                    {!numbered && <p className="text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">Comments:</p>}
                                    <p className="text-sm text-gray-800 dark:text-gray-100 whitespace-pre-wrap">{group.description}</p>
                                  </div>
                                )}
                                {group.photos.length > 0 && (
                                  <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                                    {group.photos.map(photo => (
                                      <PhotoThumbnail key={photo.id} photo={photo} onClick={setSelectedPhoto} />
                                    ))}
                                  </div>
                                )}
                              </div>
                            )
                          ));
                        })()
                      ) : (
                        <div className="mt-3 space-y-2">
                          <div>
                            <div className="mb-1 flex items-center justify-between">
                              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                                {response?.events?.length ? 'Event 1:' : 'Comments:'}
                              </label>
                              {response?.events?.length ? (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteEvent(question.id, null, 1)}
                                  className="rounded p-1 text-gray-400 hover:text-red-600"
                                  aria-label="Delete event 1"
                                  title="Delete Event 1"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              ) : null}
                            </div>
                            <textarea
                              value={response?.comments || ''}
                              onChange={(e) => handleResponseChange(question.id, 'comments', e.target.value)}
                              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded text-sm focus:ring-2 focus:ring-blue-500"
                              rows={2}
                            />
                          </div>
                          {response?.events?.map((event, eventIndex) => (
                            <div key={event.id}>
                              <div className="mb-1 flex items-center justify-between">
                                <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">Event {eventIndex + 2}:</label>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteEvent(question.id, event.id, eventIndex + 2)}
                                  className="rounded p-1 text-gray-400 hover:text-red-600"
                                  aria-label={`Delete event ${eventIndex + 2}`}
                                  title={`Delete Event ${eventIndex + 2}`}
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </div>
                              <textarea
                                value={event.description}
                                onChange={(e) => handleEventChange(question.id, event.id, e.target.value)}
                                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded text-sm focus:ring-2 focus:ring-blue-500"
                                rows={2}
                              />
                            </div>
                          ))}
                        </div>
                      )}

                      {!isEditMode ? (
                        response?.answer === 'no' && response?.action_required && (
                          <div className="mt-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded p-3">
                            <p className="text-xs font-medium text-amber-800 dark:text-amber-300 mb-1">Action Required</p>
                            {response.action_notes && (
                              <p className="text-sm text-amber-900 dark:text-amber-100 whitespace-pre-wrap">{response.action_notes}</p>
                            )}
                          </div>
                        )
                      ) : response?.answer === 'no' ? (
                        <div className="mt-3 space-y-2">
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={response?.action_required || false}
                              onChange={(e) => handleResponseChange(question.id, 'action_required', e.target.checked)}
                              className="rounded border-gray-300 dark:border-gray-600"
                            />
                            <span className="text-sm font-medium text-gray-700 dark:text-gray-200">Action Required</span>
                          </label>
                          {response?.action_required && (
                            <textarea
                              value={response?.action_notes || ''}
                              onChange={(e) => handleResponseChange(question.id, 'action_notes', e.target.value)}
                              placeholder="Action notes..."
                              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-gray-900 dark:text-white rounded text-sm focus:ring-2 focus:ring-blue-500"
                              rows={2}
                            />
                          )}
                        </div>
                      ) : null}

                      {isEditMode && (photos[question.id]?.length > 0 || newPhotos[question.id]?.length > 0) && (
                        <div className="mt-3">
                          <div className="flex items-center gap-2 mb-2">
                            <ImageIcon className="w-4 h-4 text-gray-600" />
                            <p className="text-xs font-medium text-gray-600">
                              Photos ({(photos[question.id]?.length || 0) + (newPhotos[question.id]?.length || 0)})
                            </p>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                            {photos[question.id]?.map((photo) => (
                              <div key={photo.id} className="relative group">
                                <PhotoThumbnail
                                  photo={photo}
                                  onClick={setSelectedPhoto}
                                />
                                {isEditMode && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleRemoveExistingPhoto(photo.id);
                                    }}
                                    className="absolute top-0.5 right-0.5 bg-red-600 text-white p-1.5 rounded-full shadow-lg opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-red-700 z-10"
                                    aria-label="Remove photo"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            ))}
                            {isEditMode && newPhotos[question.id]?.map(({ file, eventId }, index) => (
                              <div key={`new-${index}`} className="relative group" data-new-photo-event={eventId ?? 'event-1'}>
                                <div className="w-full h-24 bg-gray-100 rounded-md border-2 border-dashed border-blue-400 flex flex-col items-center justify-center p-2">
                                  <ImageIcon className="w-6 h-6 text-blue-600 mb-1" />
                                  <span className="text-xs text-gray-700 text-center truncate w-full px-1">
                                    {file.name}
                                  </span>
                                  {response?.events?.length ? (
                                    <span className="text-[10px] font-semibold text-blue-700">
                                      Event {eventId ? (response.events.findIndex(e => e.id === eventId) + 2) : 1}
                                    </span>
                                  ) : null}
                                </div>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleRemoveNewPhoto(question.id, index);
                                  }}
                                  className="absolute top-0.5 right-0.5 bg-red-600 text-white p-1.5 rounded-full shadow-lg opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-red-700 z-10"
                                  aria-label="Remove photo"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {isEditMode && (
                        // One Add Photos control per event; a question without
                        // events keeps the single control (photos go to event 1).
                        <div className="mt-3 flex flex-wrap gap-2">
                          {[null, ...(response?.events ?? []).map(e => e.id)].map((eventId, eventIndex) => (
                            <label
                              key={eventId ?? 'event-1'}
                              className="flex items-center gap-2 px-4 py-2 bg-blue-50 text-blue-700 rounded cursor-pointer hover:bg-blue-100 transition-colors border border-blue-200"
                            >
                              <ImageIcon className="w-4 h-4" />
                              <span className="text-sm font-medium">
                                {response?.events?.length ? `Add Photos to Event ${eventIndex + 1}` : 'Add Photos'}
                              </span>
                              <input
                                type="file"
                                accept="image/*"
                                multiple
                                onChange={(e) => {
                                  if (e.target.files) handleAddPhotos(question.id, e.target.files, eventId);
                                  e.target.value = '';
                                }}
                                className="hidden"
                              />
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        {(onViewFacilityDetails || onViewSPCCPlan) && !isEditMode && (
          <div className="border-t border-gray-200 dark:border-gray-700 px-6 py-3 flex gap-2">
            {onViewFacilityDetails && (
              <button
                onClick={() => {
                  onClose();
                  onViewFacilityDetails();
                }}
                className="flex-1 flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium rounded-lg transition-colors border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Edit2 className="w-3.5 h-3.5" />
                Facility Overview
              </button>
            )}
            {onViewSPCCPlan && (
              <button
                onClick={() => {
                  onClose();
                  onViewSPCCPlan();
                }}
                className="flex-1 flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium rounded-lg transition-colors border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                SPCC Plan
              </button>
            )}
          </div>
        )}
      </div>

      {selectedPhoto && (
        <div
          className="fixed inset-0 bg-black/90 z-[1000001] flex items-center justify-center p-4"
          onClick={() => setSelectedPhoto(null)}
        >
          <button
            onClick={() => setSelectedPhoto(null)}
            className="absolute top-4 right-4 p-2 bg-white dark:bg-gray-800 rounded-full text-gray-800 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700"
          >
            <X className="w-6 h-6" />
          </button>
          <img
            src={selectedPhoto}
            alt="Full size"
            className="max-w-full max-h-full object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {showTimestampEditor && (
        <div
          className="fixed inset-0 bg-black/50 z-[1000001] flex items-center justify-center p-4"
          onClick={() => setShowTimestampEditor(false)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Edit Inspection Timestamp</h3>
              <button
                onClick={() => setShowTimestampEditor(false)}
                className="p-1 text-gray-400 hover:text-gray-600 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Date
                </label>
                <input
                  type="date"
                  value={editedDate}
                  onChange={(e) => setEditedDate(e.target.value)}
                  max={new Date().toISOString().split('T')[0]}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 dark:bg-gray-700 dark:text-white"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Time
                </label>
                <input
                  type="time"
                  value={editedTime}
                  onChange={(e) => setEditedTime(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 dark:bg-gray-700 dark:text-white"
                />
              </div>

              {hasManualTimestamp(localInspection) && (
                <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-3">
                  <div className="flex items-start gap-2">
                    <Clock className="w-4 h-4 text-blue-600 dark:text-blue-400 flex-shrink-0 mt-0.5" />
                    <div className="text-sm text-blue-800 dark:text-blue-200">
                      <p className="font-medium mb-1">Original Timestamp</p>
                      <p>
                        {formatInspectionTimestamp(new Date(inspection.conducted_at), hideReportTimestamps)}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex gap-2 pt-4 border-t border-gray-200 dark:border-gray-700">
                {hasManualTimestamp(localInspection) && (
                  <button
                    onClick={handleRestoreOriginalTimestamp}
                    disabled={savingTimestamp}
                    className="flex-1 px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    <RotateCcw className="w-4 h-4" />
                    Restore Original
                  </button>
                )}
                <button
                  onClick={handleSaveManualTimestamp}
                  disabled={savingTimestamp}
                  className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
                >
                  {savingTimestamp ? 'Saving...' : 'Save Timestamp'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
