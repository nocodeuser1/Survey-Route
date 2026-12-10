import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, AlertTriangle, CheckCircle, Clock, ShieldCheck, Edit2, ClipboardList, MapPin, Camera, Droplets, Ruler, Calendar, FileText, Plus, Droplet, Trash2, Copy, Check, ChevronDown } from 'lucide-react';
import { Facility, FacilityStatus, SPCCPlan, MAX_BERMS_PER_FACILITY, supabase } from '../lib/supabase';
import {
  FACILITY_STATUS_OPTIONS,
  normalizeFacilityStatus,
  buildFacilityStatusPatch,
} from '../utils/facilityStatus';
import { useDarkMode } from '../contexts/DarkModeContext';
import SiteVisitChecklist from './SiteVisitChecklist';
import { getSPCCPlanStatus, getSPCCWorkflowBadgeConfig, getStatusBadgeConfig, formatDayCount, type SPCCPlanStatus, type SPCCWorkflowStatus } from '../utils/spccStatus';
import { formatDate, nowInAccountTimeZone } from '../utils/dateUtils';
import { sortPlansByBermIndex, nextBermIndex, getUnassignedWells, getBermShortLabel, parseVisitTimeInput, formatVisitTimeDisplay, saveFieldVisitTime } from '../utils/spccPlans';
import BermPlanCard from './BermPlanCard';
import BermWellAssignmentModal from './BermWellAssignmentModal';
import LDARSitePlanSection from './LDARSitePlanSection';
import LDARObservationPathSection from './LDARObservationPathSection';
import PhotoHistoryManager from './PhotoHistoryManager';
import {
  cacheFacilitySpccPlans,
  enqueueFacilityPatch,
  enqueueSpccPlanPatch,
  getCachedFacilitySpccPlans,
  isOfflineNow,
  isOfflineOrNetworkError,
  mergeSpccPlansWithOfflineQueue,
} from '../lib/offlineSyncEngine';

interface SPCCPlanDetailModalProps {
  facility: Facility;
  onClose: () => void;
  onFacilitiesChange: () => void;
  onPhotoHistoryChange?: () => void | Promise<void>;
  onViewInspectionDetails?: () => void;
  onViewFacilityDetails?: () => void;
}

const statusIconMap = {
  check: CheckCircle,
  clock: Clock,
  alert: AlertTriangle,
  file: FileText,
};

function FieldOperationsSection({
  facility,
  singlePlan,
  darkMode,
  onFacilitiesChange,
}: {
  facility: Facility;
  /** When the facility has exactly one berm, photos_taken / field_visit_date
   *  are written to THIS plan row instead of the facility row. The mirror
   *  trigger then reflects the value back onto facilities.* — keeping the
   *  source of truth on the per-berm row that the per-berm UI also edits.
   *  Null only on the brief race where plans haven't loaded yet. */
  singlePlan: SPCCPlan | null;
  darkMode: boolean;
  onFacilitiesChange: () => void;
}) {
  // Optimistic local state - updates instantly on tap
  const [photosTaken, setPhotosTaken] = useState(facility.photos_taken || false);
  // Visit date is edited as free-form text in mm/dd/yy or mm/dd/yyyy format,
  // matching the IP / PE date editors in this modal. The underlying value on
  // the facility row is still ISO YYYY-MM-DD; we display + parse via the
  // formatDateDisplay / parseDateInput helpers from this file.
  // Why not <input type="date">: Chrome's native date picker commits partial
  // year input on tab/blur — typing "2025" and tabbing can land you on year
  // "0202", which is what the user hit before this fix.
  const [visitDateInput, setVisitDateInput] = useState(
    facility.field_visit_date ? formatDateDisplay(facility.field_visit_date) : ''
  );
  // Visit time is facility-level even when the date lives on a berm row —
  // spcc_plans has no field_visit_time column, because a visit happens at one
  // time regardless of how many berms got photographed. Stored as HH:MM:SS,
  // typed and displayed as "2:15 PM" (same free-text treatment as the visit
  // date right below it, for the same reason: native pickers commit partial
  // input on blur).
  const [visitTimeInput, setVisitTimeInput] = useState(
    formatVisitTimeDisplay(facility.field_visit_time)
  );

  // Sync with parent if facility prop changes
  useEffect(() => {
    setPhotosTaken(facility.photos_taken || false);
    setVisitDateInput(facility.field_visit_date ? formatDateDisplay(facility.field_visit_date) : '');
    setVisitTimeInput(formatVisitTimeDisplay(facility.field_visit_time));
  }, [facility.photos_taken, facility.field_visit_date, facility.field_visit_time]);

  // Commit on blur or Enter, mirroring commitVisitDate. Unparseable input is
  // left in the field with a red border rather than discarded.
  const commitVisitTime = async () => {
    const trimmed = visitTimeInput.trim();
    const parsed = trimmed ? parseVisitTimeInput(trimmed) : null;

    if (trimmed === '') {
      if (!facility.field_visit_time) return; // nothing to clear
      try {
        await saveFieldVisitTime(facility.id, null, null, facility.account_id || '');
        facility.field_visit_time = null;
        onFacilitiesChange();
      } catch (err) {
        console.error('Error clearing field_visit_time:', err);
        setVisitTimeInput(formatVisitTimeDisplay(facility.field_visit_time));
      }
      return;
    }

    // Invalid — leave it for the user to fix; the red border flags it.
    if (!parsed) return;

    // Re-display canonically so a typed "215p" comes back as "2:15 PM".
    setVisitTimeInput(formatVisitTimeDisplay(parsed));
    if (parsed === facility.field_visit_time?.slice(0, 5)) return;

    try {
      await saveFieldVisitTime(
        facility.id,
        facility.field_visit_date || (visitDateInput ? parseDateInput(visitDateInput) : null),
        parsed,
        facility.account_id || '',
      );
      facility.field_visit_time = parsed;
      onFacilitiesChange();
    } catch (err) {
      console.error('Error updating field_visit_time:', err);
      setVisitTimeInput(formatVisitTimeDisplay(facility.field_visit_time));
    }
  };

  const handleTogglePhotos = async () => {
    const newVal = !photosTaken;
    const today = nowInAccountTimeZone().date;

    // Photos Taken seeds the visit date with today's date ONLY when there's
    // no date already on file. Don't clobber a date the user already typed.
    const existingIso =
      facility.field_visit_date || (visitDateInput ? parseDateInput(visitDateInput) : null);
    const seedDate = newVal && !existingIso ? today : null;

    // Update UI instantly (optimistic)
    setPhotosTaken(newVal);
    if (seedDate) setVisitDateInput(formatDateDisplay(seedDate));

    // Save to DB in background. When a single plan row exists, write to it
    // (the trigger mirrors back to facility.*); otherwise fall back to
    // updating the facility directly to avoid losing the toggle on a
    // not-yet-backfilled facility.
    const updateData: any = { photos_taken: newVal };
    if (seedDate) updateData.field_visit_date = seedDate;

    const queueToggleOffline = async () => {
      if (singlePlan) {
        await enqueueSpccPlanPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          planId: singlePlan.id,
          patch: updateData,
          label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
        });
      } else {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: updateData,
          label: `${newVal ? 'Mark photos taken' : 'Clear photos taken'} · ${facility.name}`,
        });
      }
      facility.photos_taken = newVal;
      if (seedDate) facility.field_visit_date = seedDate;
      onFacilitiesChange();
    };

    try {
      if (isOfflineNow()) {
        await queueToggleOffline();
        return;
      }
      const { error } = singlePlan
        ? await supabase.from('spcc_plans').update(updateData).eq('id', singlePlan.id)
        : await supabase.from('facilities').update(updateData).eq('id', facility.id);
      if (error) throw error;
      onFacilitiesChange();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await queueToggleOffline();
        return;
      }
      console.error('Error toggling photos_taken:', err);
      // Revert on failure
      setPhotosTaken(!newVal);
      if (seedDate) {
        setVisitDateInput(facility.field_visit_date ? formatDateDisplay(facility.field_visit_date) : '');
      }
    }
  };

  // Commit visit date on blur or Enter. Saves immediately AND toggles Photos
  // Taken on as a side effect (per spec: "Once the visit date has changed, it
  // needs to immediately save to the database and immediately toggle on the
  // photos taken"). Invalid input is left in the field with a red border —
  // we don't save garbage, but we don't lose what the user typed either.
  const commitVisitDate = async () => {
    const trimmed = visitDateInput.trim();
    const parsedIso = trimmed ? parseDateInput(trimmed) : null;

    // Empty input → clear the date if one was set, but don't touch photos.
    if (trimmed === '') {
      if (!facility.field_visit_date) return; // nothing to save
      const queueClearOffline = async () => {
        if (singlePlan) {
          await enqueueSpccPlanPatch({
            accountId: facility.account_id || '',
            facilityId: facility.id,
            facilityName: facility.name,
            planId: singlePlan.id,
            patch: { field_visit_date: null },
            label: `Clear visit date · ${facility.name}`,
          });
        } else {
          await enqueueFacilityPatch({
            accountId: facility.account_id || '',
            facilityId: facility.id,
            facilityName: facility.name,
            patch: { field_visit_date: null },
            label: `Clear visit date · ${facility.name}`,
          });
        }
        facility.field_visit_date = null;
        onFacilitiesChange();
      };
      try {
        if (isOfflineNow()) {
          await queueClearOffline();
          return;
        }
        const { error } = singlePlan
          ? await supabase
              .from('spcc_plans')
              .update({ field_visit_date: null })
              .eq('id', singlePlan.id)
          : await supabase
              .from('facilities')
              .update({ field_visit_date: null })
              .eq('id', facility.id);
        if (error) throw error;
        onFacilitiesChange();
      } catch (err) {
        if (isOfflineOrNetworkError(err)) {
          await queueClearOffline();
          return;
        }
        console.error('Error clearing visit date:', err);
        setVisitDateInput(facility.field_visit_date ? formatDateDisplay(facility.field_visit_date) : '');
      }
      return;
    }

    // Invalid format → leave value in field for user to fix; the red border
    // (driven off `parseDateInput(visitDateInput)` in the JSX) signals it.
    if (!parsedIso) return;

    // No-op when the parsed value matches what's already saved.
    if (parsedIso === facility.field_visit_date && photosTaken) {
      // Normalize the displayed text in case they typed a 2-digit year.
      setVisitDateInput(formatDateDisplay(parsedIso));
      return;
    }

    // Optimistic UI update — re-display in canonical format and flip Photos Taken.
    setVisitDateInput(formatDateDisplay(parsedIso));
    const wasPhotosOn = photosTaken;
    if (!wasPhotosOn) setPhotosTaken(true);

    // ALWAYS write photos_taken = true alongside the date. User reported
    // photos_taken flipping OFF after correcting a date — making the
    // write atomic (date + photos in a single update) prevents any race
    // where a stale local state could leave photos_taken off in the DB.
    // See matching fix in BermPlanCard.commitVisitDate.
    const updateData: Record<string, any> = {
      field_visit_date: parsedIso,
      photos_taken: true,
    };

    const queueDateOffline = async () => {
      if (singlePlan) {
        await enqueueSpccPlanPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          planId: singlePlan.id,
          patch: updateData,
          label: `Visit date · ${facility.name}`,
        });
      } else {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch: updateData,
          label: `Visit date · ${facility.name}`,
        });
      }
      facility.field_visit_date = parsedIso;
      facility.photos_taken = true;
      onFacilitiesChange();
    };

    try {
      if (isOfflineNow()) {
        await queueDateOffline();
        return;
      }
      const { error } = singlePlan
        ? await supabase.from('spcc_plans').update(updateData).eq('id', singlePlan.id)
        : await supabase.from('facilities').update(updateData).eq('id', facility.id);
      if (error) throw error;
      onFacilitiesChange();
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await queueDateOffline();
        return;
      }
      console.error('Error updating field_visit_date:', err);
      setVisitDateInput(facility.field_visit_date ? formatDateDisplay(facility.field_visit_date) : '');
      setPhotosTaken(facility.photos_taken || false);
    }
  };

  return (
    <div className={`rounded-xl border ${darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'}`}>
      <div className={`px-4 py-3 border-b ${darkMode ? 'border-gray-700' : 'border-gray-200'}`}>
        <h3 className={`text-sm font-semibold uppercase tracking-wider ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
          Field Operations
        </h3>
      </div>
      <div className="divide-y divide-gray-200 dark:divide-gray-700">
        {/* Photos Taken - Toggle Button */}
        <div className="px-4 py-3">
          <button
            onClick={handleTogglePhotos}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg border transition-all duration-200 ${
              photosTaken
                ? (darkMode ? 'border-green-600 bg-green-900/30' : 'border-green-500 bg-green-50')
                : (darkMode ? 'border-gray-600 bg-gray-700/50 hover:border-gray-500' : 'border-gray-300 bg-white hover:border-gray-400')
            }`}
          >
            {photosTaken ? (
              <CheckCircle className="w-6 h-6 text-green-600 dark:text-green-400 flex-shrink-0" />
            ) : (
              <Camera className="w-6 h-6 text-gray-400 flex-shrink-0" />
            )}
            <div className="flex-1 text-left">
              <div className={`text-sm font-semibold ${
                photosTaken
                  ? (darkMode ? 'text-green-400' : 'text-green-700')
                  : (darkMode ? 'text-gray-300' : 'text-gray-700')
              }`}>
                {photosTaken ? 'Photos Taken' : 'Mark Photos Taken'}
              </div>
              {photosTaken && (() => {
                const iso = parseDateInput(visitDateInput) || facility.field_visit_date;
                if (!iso) return null;
                return (
                  <div className={`text-xs mt-0.5 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`}>
                    Visited: {formatDate(iso)}
                    {facility.field_visit_time &&
                      ` at ${formatVisitTimeDisplay(facility.field_visit_time)}`}
                  </div>
                );
              })()}
            </div>
          </button>
        </div>

        {/* Field Visit Date - Editable */}
        <div className="px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Calendar className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
            <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Visit Date</span>
          </div>
          <input
            type="text"
            inputMode="numeric"
            placeholder="mm/dd/yy"
            value={visitDateInput}
            onChange={(e) => setVisitDateInput(e.target.value)}
            onBlur={commitVisitDate}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                (e.target as HTMLInputElement).blur();
              }
            }}
            className={`text-sm font-medium px-2 py-1 rounded border w-28 ${
              darkMode
                ? 'bg-gray-700 border-gray-600 text-white'
                : 'bg-white border-gray-300 text-gray-900'
            } ${visitDateInput && !parseDateInput(visitDateInput) ? 'border-red-400' : ''}`}
          />
        </div>

        {/* Field Visit Time - Editable. Same value the facility detail
            modal's "Time Taken" row edits; both write through
            saveFieldVisitTime so the event log stays in step either way. */}
        <div className="px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Clock className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
            <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Visit Time</span>
          </div>
          <input
            type="text"
            placeholder="h:mm am"
            value={visitTimeInput}
            onChange={(e) => setVisitTimeInput(e.target.value)}
            onBlur={commitVisitTime}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                (e.target as HTMLInputElement).blur();
              }
            }}
            className={`text-sm font-medium px-2 py-1 rounded border w-28 ${
              darkMode
                ? 'bg-gray-700 border-gray-600 text-white'
                : 'bg-white border-gray-300 text-gray-900'
            } ${visitTimeInput && !parseVisitTimeInput(visitTimeInput) ? 'border-red-400' : ''}`}
          />
        </div>

        {/* Estimated Oil Per Day */}
        {facility.estimated_oil_per_day != null && (
          <div className="px-4 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Droplets className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
              <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Est. Oil/Day</span>
            </div>
            <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
              {facility.estimated_oil_per_day} bbl
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function getStatusGradient(status: SPCCPlanStatus, darkMode: boolean): string {
  switch (status) {
    case 'valid':
    case 'recertified':
      return darkMode
        ? 'from-green-800 to-green-900'
        : 'from-green-600 to-green-700';
    case 'expiring':
    case 'renewal_due':
    case 'initial_due':
      return darkMode
        ? 'from-amber-800 to-amber-900'
        : 'from-amber-500 to-amber-600';
    case 'expired':
    case 'initial_overdue':
      return darkMode
        ? 'from-red-800 to-red-900'
        : 'from-red-600 to-red-700';
    case 'awaiting_pe_stamp':
    case 'no_plan':
      return darkMode
        ? 'from-blue-800 to-blue-900'
        : 'from-blue-600 to-blue-700';
    case 'no_ip_date':
      return darkMode
        ? 'from-gray-700 to-gray-800'
        : 'from-gray-500 to-gray-600';
  }
}

function getStatusRingColor(status: SPCCPlanStatus, darkMode: boolean): string {
  switch (status) {
    case 'valid':
    case 'recertified':
      return darkMode ? 'ring-green-500/30' : 'ring-green-400/30';
    case 'expiring':
    case 'renewal_due':
    case 'initial_due':
      return darkMode ? 'ring-amber-500/30' : 'ring-amber-400/30';
    case 'expired':
    case 'initial_overdue':
      return darkMode ? 'ring-red-500/30' : 'ring-red-400/30';
    case 'awaiting_pe_stamp':
    case 'no_plan':
      return darkMode ? 'ring-blue-500/30' : 'ring-blue-400/30';
    case 'no_ip_date':
      return darkMode ? 'ring-gray-500/30' : 'ring-gray-400/30';
  }
}

/** Parse mm/dd/yy or mm/dd/yyyy into YYYY-MM-DD, returns null if invalid */
function parseDateInput(input: string): string | null {
  const trimmed = input.trim();
  // Accept mm/dd/yy or mm/dd/yyyy with / or - separators
  const match = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (!match) return null;
  const month = parseInt(match[1], 10);
  const day = parseInt(match[2], 10);
  let year = parseInt(match[3], 10);
  if (year < 100) year += 2000; // 2-digit year: 25 -> 2025
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Convert YYYY-MM-DD to mm/dd/yy for display */
function formatDateDisplay(isoDate: string): string {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return isoDate;
  const year = parseInt(match[1], 10) % 100;
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  return `${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/${String(year).padStart(2, '0')}`;
}

export default function SPCCPlanDetailModal({ facility, onClose, onFacilitiesChange, onPhotoHistoryChange, onViewInspectionDetails, onViewFacilityDetails }: SPCCPlanDetailModalProps) {
  const { darkMode } = useDarkMode();
  const [editingIpDate, setEditingIpDate] = useState(false);
  const [ipDateValue, setIpDateValue] = useState(facility.first_prod_date ? formatDateDisplay(facility.first_prod_date) : '');
  const [editingPeDate, setEditingPeDate] = useState(false);
  const [peDateValue, setPeDateValue] = useState(facility.spcc_pe_stamp_date ? formatDateDisplay(facility.spcc_pe_stamp_date) : '');
  const [editingRecertDate, setEditingRecertDate] = useState(false);
  const [recertDateValue, setRecertDateValue] = useState(facility.recertified_date ? formatDateDisplay(facility.recertified_date) : '');
  // tri-state override so an explicit clear-to-null displays immediately
  // (undefined = no override; null = cleared; string = newly saved date).
  const [savedRecertDate, setSavedRecertDate] = useState<string | null | undefined>(undefined);
  const [workflowStatus, setWorkflowStatus] = useState<SPCCWorkflowStatus | ''>(facility.spcc_workflow_status || '');
  const [savingWorkflow, setSavingWorkflow] = useState(false);
  const [facilityStatus, setFacilityStatus] = useState<FacilityStatus>(() =>
    normalizeFacilityStatus(facility.status),
  );
  const [savingFacilityStatus, setSavingFacilityStatus] = useState(false);
  const [facilityStatusError, setFacilityStatusError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedIpDate, setSavedIpDate] = useState<string | null>(null);
  const [savedPeDate, setSavedPeDate] = useState<string | null>(null);
  // Click-to-copy state for the facility name in the header. Pulses a brief
  // "Copied!" badge so the user gets visible feedback that the click did
  // something (vs. silently writing to the OS clipboard).
  const [nameCopied, setNameCopied] = useState(false);
  // Click-to-copy state for the lat/long line under the facility name in the
  // SPCC modal header. Same UX as the name copy: brief "Copied" pill replaces
  // the inline copy hint icon for 1.5s.
  const [coordsCopied, setCoordsCopied] = useState(false);

  // Multi-berm plan state — backed by the `spcc_plans` table. On mount we
  // fetch every plan for this facility and subscribe to realtime changes so
  // any mutation from the berm cards or another tab updates the UI live.
  const [plans, setPlans] = useState<SPCCPlan[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [plansError, setPlansError] = useState<string | null>(null);

  // Well-assignment modal state. `mode` is either null (closed), "reassign"
  // (rebalance existing berms), or "add-berm" (creating berm N+1 with an
  // initial wells set).
  const [wellAssignmentMode, setWellAssignmentMode] = useState<
    | { kind: 'add-berm'; newBermIndex: number }
    | { kind: 'reassign' }
    | null
  >(null);

  const refetchPlans = useCallback(async () => {
    try {
      const cached = await getCachedFacilitySpccPlans(facility.id);
      if (cached.length > 0 || isOfflineNow()) {
        const mergedLocal = await mergeSpccPlansWithOfflineQueue(facility.account_id || '', cached);
        setPlans(mergedLocal);
        setPlansError(null);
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
      setPlans(merged);
      void cacheFacilitySpccPlans(facility.id, merged);
      setPlansError(null);
    } catch (err: any) {
      console.error('Error loading SPCC plans:', err);
      const cached = await getCachedFacilitySpccPlans(facility.id);
      if (cached.length > 0) {
        setPlans(await mergeSpccPlansWithOfflineQueue(facility.account_id || '', cached));
        setPlansError(null);
      } else {
        setPlansError(err?.message || 'Could not load SPCC plans for this facility.');
      }
    } finally {
      setPlansLoading(false);
    }
  }, [facility.account_id, facility.id]);

  useEffect(() => {
    setFacilityStatus(normalizeFacilityStatus(facility.status));
    setFacilityStatusError(null);
  }, [facility.id, facility.status]);

  const handleFacilityStatusChange = async (newStatus: FacilityStatus) => {
    if (newStatus === facilityStatus || savingFacilityStatus) return;

    setSavingFacilityStatus(true);
    setFacilityStatusError(null);
    const patch = buildFacilityStatusPatch(newStatus);

    const applyLocal = () => {
      facility.status = patch.status;
      facility.sold_at = patch.sold_at;
      setFacilityStatus(newStatus);
      onFacilitiesChange();
    };

    try {
      if (isOfflineNow()) {
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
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
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `Update status · ${facility.name}`,
        });
        applyLocal();
        return;
      }
      console.error('[SPCCPlanDetailModal] Error updating facility status:', err);
      setFacilityStatusError(err?.message || 'Failed to update facility status');
    } finally {
      setSavingFacilityStatus(false);
    }
  };

  useEffect(() => {
    setPlansLoading(true);
    refetchPlans();

    // Realtime subscription — any change to this facility's plan rows refetches.
    const channel = supabase
      .channel(`spcc_plans_${facility.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'spcc_plans',
          filter: `facility_id=eq.${facility.id}`,
        },
        () => {
          refetchPlans();
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [facility.id, refetchPlans]);

  const sortedPlans = sortPlansByBermIndex(plans);
  const unassignedWells = getUnassignedWells(facility, sortedPlans);
  const singlePlan = sortedPlans.length === 1 ? sortedPlans[0] : null;
  const canAddBerm = !plansLoading && sortedPlans.length < MAX_BERMS_PER_FACILITY;

  // Sync local state when facility prop updates from parent refetch
  useEffect(() => {
    setIpDateValue(facility.first_prod_date ? formatDateDisplay(facility.first_prod_date) : '');
    setSavedIpDate(null);
  }, [facility.first_prod_date]);

  useEffect(() => {
    setPeDateValue(facility.spcc_pe_stamp_date ? formatDateDisplay(facility.spcc_pe_stamp_date) : '');
    setSavedPeDate(null);
  }, [facility.spcc_pe_stamp_date]);

  useEffect(() => {
    setRecertDateValue(facility.recertified_date ? formatDateDisplay(facility.recertified_date) : '');
    setSavedRecertDate(undefined);
  }, [facility.recertified_date]);

  useEffect(() => {
    setWorkflowStatus(facility.spcc_workflow_status || '');
  }, [facility.spcc_workflow_status]);

  // Escape closes the modal — but only when focus is NOT inside an inline
  // editor. The IP/PE/Recert date editors handle their own Escape (cancel
  // the edit), so deferring to them when focused gives the expected
  // "Escape cancels edit, second Escape closes modal" behavior.
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return;
      onClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  // Resolved recertified date for display: respects an in-flight clear (null)
  // or a newly saved value (string) before the parent refetch lands.
  const effectiveRecertDate =
    savedRecertDate !== undefined ? savedRecertDate : facility.recertified_date ?? null;

  // Use optimistic values so status/badge update immediately after save.
  // savedIpDate / savedPeDate take priority over the facility prop — the prop
  // can lag behind by 100s of ms while the parent refetch round-trips, and a
  // freshly-saved value should win until the next [facility.X] useEffect resets
  // it back to undefined/null (which lets the prop take over again).
  const effectiveFacility = {
    ...facility,
    first_prod_date: savedIpDate || facility.first_prod_date || undefined,
    spcc_pe_stamp_date: savedPeDate || facility.spcc_pe_stamp_date || undefined,
    recertified_date: effectiveRecertDate,
  };
  const status = getSPCCPlanStatus(effectiveFacility);
  const badgeConfig = getStatusBadgeConfig(status.status);
  const workflowConfig = workflowStatus ? getSPCCWorkflowBadgeConfig(workflowStatus) : null;
  const StatusIcon = statusIconMap[badgeConfig.icon];

  const handleSaveIpDate = async () => {
    const isoDate = ipDateValue ? parseDateInput(ipDateValue) : null;
    if (ipDateValue && !isoDate) return; // invalid format, don't save
    setSaving(true);
    try {
      const { error } = await supabase
        .from('facilities')
        .update({ first_prod_date: isoDate })
        .eq('id', facility.id);
      if (error) throw error;
      setSavedIpDate(isoDate);
      setEditingIpDate(false);
      onFacilitiesChange();
    } catch (err) {
      console.error('Error saving IP date:', err);
    } finally {
      setSaving(false);
    }
  };

  // When there's a single berm, the top-level PE Stamp Date edits the plan
  // row (the trigger mirrors it back to the facility). When there are 2+
  // berms, the top-level date is a read-only aggregate and editing is done
  // per-berm in the BermPlanCard. This guard keeps the writes consistent so
  // the mirror trigger doesn't later overwrite a direct facility edit.
  const handleSavePeDate = async () => {
    const isoDate = peDateValue ? parseDateInput(peDateValue) : null;
    if (peDateValue && !isoDate) return; // invalid format, don't save
    if (!singlePlan) return; // guard: UI disables the editor in multi-berm mode
    setSaving(true);
    try {
      // Keep the workflow-status side-effect that existed in the old facility
      // write — now applied to the single plan row. The mirror trigger will
      // propagate both fields back to facilities.spcc_*.
      const nextWorkflowStatus = isoDate
        ? (singlePlan.workflow_status === 'completed_uploaded' ? 'completed_uploaded' : 'pe_stamped')
        : (singlePlan.workflow_status === 'pe_stamped' ? null : singlePlan.workflow_status ?? null);

      const { error } = await supabase
        .from('spcc_plans')
        .update({
          pe_stamp_date: isoDate,
          workflow_status: nextWorkflowStatus,
        })
        .eq('id', singlePlan.id);
      if (error) throw error;
      setSavedPeDate(isoDate);
      setWorkflowStatus(nextWorkflowStatus || '');
      setEditingPeDate(false);
      await refetchPlans();
      onFacilitiesChange();
    } catch (err) {
      console.error('Error saving PE stamp date:', err);
    } finally {
      setSaving(false);
    }
  };

  // Recertified date editor. Writes to every spcc_plans row for the facility
  // (single- and multi-berm both supported — the mirror trigger keeps
  // facilities.recertified_date in sync). Saving an empty value clears the
  // date AND clears recertification_pdf_generated_at, since that signal only
  // makes sense when there's a real recertification on file. Israel needs
  // this to fix backfill noise where recertified_date got copied from the
  // initial PE stamp on facilities that were never actually recertified.
  //
  // `rawValue` is parameterized so the trash-icon clear path can pass `''`
  // directly without racing the React state update for `recertDateValue`.
  const handleSaveRecertDate = async (rawValue: string = recertDateValue) => {
    const isoDate = rawValue ? parseDateInput(rawValue) : null;
    if (rawValue && !isoDate) return; // invalid format, leave editor open
    setSaving(true);
    try {
      const update: Record<string, unknown> = { recertified_date: isoDate };
      if (isoDate === null) update.recertification_pdf_generated_at = null;
      const { error } = await supabase
        .from('spcc_plans')
        .update(update)
        .eq('facility_id', facility.id);
      if (error) throw error;
      setSavedRecertDate(isoDate);
      setRecertDateValue(rawValue);
      setEditingRecertDate(false);
      await refetchPlans();
      onFacilitiesChange();
    } catch (err) {
      console.error('Error saving recertified date:', err);
    } finally {
      setSaving(false);
    }
  };

  // Same pattern as PE date — single berm routes to the plan row (trigger
  // mirrors). Multi-berm UI disables this dropdown so writes always flow
  // through the plan row.
  const handleWorkflowStatusChange = async (nextStatus: string) => {
    if (!singlePlan) return; // UI disables the dropdown in multi-berm mode
    const normalizedStatus = (nextStatus || null) as SPCCWorkflowStatus | null;
    setWorkflowStatus((nextStatus as SPCCWorkflowStatus) || '');
    setSavingWorkflow(true);
    try {
      const { error } = await supabase
        .from('spcc_plans')
        .update({
          workflow_status: normalizedStatus,
          workflow_status_overridden: true,
        })
        .eq('id', singlePlan.id);
      if (error) throw error;
      await refetchPlans();
      onFacilitiesChange();
    } catch (err) {
      console.error('Error saving SPCC workflow status:', err);
      setWorkflowStatus(facility.spcc_workflow_status || '');
    } finally {
      setSavingWorkflow(false);
    }
  };

  // --- Add / remove / reassign berm handlers ------------------------------

  const handleAddBerm = () => {
    if (!canAddBerm) return;
    setWellAssignmentMode({
      kind: 'add-berm',
      newBermIndex: nextBermIndex(sortedPlans),
    });
  };

  const handleRemoveBerm = async (plan: SPCCPlan) => {
    const ok = window.confirm(
      `Remove ${getBermShortLabel(plan)} from this facility? ` +
        `The plan record will be deleted. Wells previously assigned to it will become unassigned ` +
        `(you can move them to another berm afterwards).`
    );
    if (!ok) return;
    try {
      const { error } = await supabase.from('spcc_plans').delete().eq('id', plan.id);
      if (error) throw error;
      await refetchPlans();
      onFacilitiesChange();
    } catch (err: any) {
      console.error('Error removing berm:', err);
      alert(err?.message || 'Could not remove this berm. Please try again.');
    }
  };

  // Single save handler used by both "add berm" (mode.kind === 'add-berm') and
  // "reassign" flows. The modal passes back a complete `assignments` map of
  // wellIndex → bermIndex covering every well on the facility; we split that
  // back out into per-plan `assigned_well_indices` arrays and write them.
  const handleWellAssignmentSave = async ({
    assignments,
    newBermIndex,
  }: {
    assignments: Record<number, number>;
    newBermIndex?: number;
  }) => {
    // Build wellsForBerm: { [bermIndex]: number[] }
    const wellsForBerm: Record<number, number[]> = {};
    for (const [wellIdxStr, bermIdx] of Object.entries(assignments)) {
      const wellIdx = Number(wellIdxStr);
      if (!wellsForBerm[bermIdx]) wellsForBerm[bermIdx] = [];
      wellsForBerm[bermIdx].push(wellIdx);
    }
    // Sort so the integer[] is deterministic (nicer in the DB, easier to diff).
    for (const k of Object.keys(wellsForBerm)) {
      wellsForBerm[Number(k)].sort((a, b) => a - b);
    }

    // If we're adding a new berm, ensure the new index has an entry (even if empty)
    if (newBermIndex != null && !wellsForBerm[newBermIndex]) {
      wellsForBerm[newBermIndex] = [];
    }

    // 1. Update each existing plan with its new assigned_well_indices.
    for (const plan of sortedPlans) {
      const next = wellsForBerm[plan.berm_index] ?? [];
      // Skip the write if unchanged — cheaper and avoids noisy realtime churn.
      const same =
        next.length === plan.assigned_well_indices.length &&
        next.every((v, i) => v === plan.assigned_well_indices[i]);
      if (same) continue;
      const { error } = await supabase
        .from('spcc_plans')
        .update({ assigned_well_indices: next })
        .eq('id', plan.id);
      if (error) throw error;
    }

    // 2. If adding a new berm, insert the new row AFTER existing updates so
    //    the mirror trigger only sees the aggregate once everything lands.
    if (newBermIndex != null) {
      const { error } = await supabase.from('spcc_plans').insert({
        facility_id: facility.id,
        berm_index: newBermIndex,
        berm_label: null,
        plan_url: null,
        pe_stamp_date: null,
        workflow_status: null,
        workflow_status_overridden: false,
        assigned_well_indices: wellsForBerm[newBermIndex] ?? [],
      });
      if (error) throw error;
    }

    await refetchPlans();
    onFacilitiesChange();
  };

  const modalContent = (
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-start justify-center overflow-y-auto p-4"
      style={{ zIndex: 999999 }}
      onClick={onClose}
    >
      <div
        className={`w-full max-w-lg my-8 rounded-2xl shadow-2xl overflow-hidden ring-1 ${getStatusRingColor(status.status, darkMode)} ${darkMode ? 'bg-gray-900' : 'bg-white'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with status gradient */}
        <div className={`bg-gradient-to-r ${getStatusGradient(status.status, darkMode)} text-white p-5`}>
          <div className="flex items-start justify-between">
            <div className="flex-1 min-w-0">
              <div className="flex items-center flex-wrap gap-2 mb-1">
                <ShieldCheck className="w-5 h-5 flex-shrink-0 opacity-80" />
                <span className="text-xs font-medium uppercase tracking-wider opacity-80">SPCC Plan</span>
                {(() => {
                  const pillClasses =
                    facilityStatus === 'shut_in'
                      ? 'bg-amber-400/25 border-amber-300/70 text-amber-50 hover:bg-amber-400/35'
                      : facilityStatus === 'sold'
                        ? 'bg-gray-100 border-gray-300 text-gray-800 hover:bg-gray-200'
                        : 'bg-white/15 border-white/30 text-white hover:bg-white/25';
                  const dotClass =
                    facilityStatus === 'shut_in'
                      ? 'bg-amber-300'
                      : facilityStatus === 'sold'
                        ? 'bg-gray-500'
                        : 'bg-emerald-300';
                  return (
                    <div className="relative inline-flex items-center ml-1">
                      <span
                        className={`pointer-events-none absolute left-2 w-1.5 h-1.5 rounded-full ${dotClass}`}
                        aria-hidden="true"
                      />
                      <select
                        aria-label="Facility status"
                        title="Change facility status (applies across all modes)"
                        value={facilityStatus}
                        disabled={savingFacilityStatus}
                        onChange={(e) => handleFacilityStatusChange(e.target.value as FacilityStatus)}
                        className={`appearance-none cursor-pointer rounded-full border pl-5 pr-6 py-0.5 text-[11px] font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-white/60 disabled:opacity-60 ${pillClasses}`}
                      >
                        {FACILITY_STATUS_OPTIONS.map((opt) => (
                          <option
                            key={opt.value}
                            value={opt.value}
                            className="text-gray-900 bg-white dark:bg-gray-800 dark:text-gray-100"
                          >
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <ChevronDown
                        className="pointer-events-none absolute right-1.5 w-3 h-3 opacity-80"
                        aria-hidden="true"
                      />
                    </div>
                  );
                })()}
                {facilityStatusError && (
                  <span className="text-[11px] text-red-200 font-medium">{facilityStatusError}</span>
                )}
              </div>
              {/* Facility name. Click does TWO things at once:
                    1. Copy the full name to the OS clipboard.
                    2. Toggle truncated <-> wrapped display so the user can
                       see the full string when it would otherwise be cut off.
                  Visual feedback: a brief inline "Copied!" pill that fades
                  back to a subtle copy hint. */}
              <h2
                className="text-xl font-bold cursor-pointer select-text inline-flex items-center gap-2 group max-w-full hover:text-white/90 transition-colors"
                title={`${facility.name}\n(click to copy)`}
                onClick={async (e) => {
                  // Toggle the truncate behavior on the heading element so the
                  // full name shows even when it would otherwise be cut off.
                  const el = e.currentTarget;
                  // Truncation lives on the child span: the h2 is an
                  // inline-flex container and text-overflow does not apply
                  // to one, so an ellipsis there never renders.
                  const nameEl = el.querySelector('[data-facility-name]');
                  if (nameEl) {
                    if (nameEl.classList.contains('truncate')) {
                      nameEl.classList.remove('truncate');
                      nameEl.classList.add('whitespace-normal', 'break-words');
                    } else {
                      nameEl.classList.add('truncate');
                      nameEl.classList.remove('whitespace-normal', 'break-words');
                    }
                  }
                  // Copy the full facility name to the OS clipboard. We
                  // intentionally don't await before toggling truncate above
                  // so the visual response is immediate even if the clipboard
                  // permission prompt blocks the write.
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
              {/* Lat/long under the facility name. Click copies the
                  "lat, long" string (six decimals each, comma-space) to the
                  OS clipboard — convenient for pasting into Google Maps,
                  Apple Maps, or any "Go to coordinates" field. Same Copy
                  → "Copied" pill affordance as the facility name above. */}
              {facility.latitude != null && facility.longitude != null && Number.isFinite(Number(facility.latitude)) && Number.isFinite(Number(facility.longitude)) ? (
                <button
                  type="button"
                  onClick={async () => {
                    const coords = `${Number(facility.latitude).toFixed(6)}, ${Number(facility.longitude).toFixed(6)}`;
                    try {
                      await navigator.clipboard.writeText(coords);
                      setCoordsCopied(true);
                      setTimeout(() => setCoordsCopied(false), 1500);
                    } catch (err) {
                      console.error('Failed to copy coordinates:', err);
                    }
                  }}
                  title={`${Number(facility.latitude).toFixed(6)}, ${Number(facility.longitude).toFixed(6)}\n(click to copy)`}
                  className="text-sm opacity-80 hover:opacity-100 mt-0.5 inline-flex items-center gap-1.5 cursor-pointer transition-opacity group select-text"
                >
                  <span>
                    {Number(facility.latitude).toFixed(6)}, {Number(facility.longitude).toFixed(6)}
                  </span>
                  {coordsCopied ? (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/30 text-[11px] font-semibold whitespace-nowrap">
                      <Check className="w-2.5 h-2.5" />
                      Copied
                    </span>
                  ) : (
                    <Copy className="w-3 h-3 opacity-50 group-hover:opacity-100 transition-opacity" />
                  )}
                </button>
              ) : (
                <span className="text-xs opacity-70 mt-0.5 block">No coordinates set</span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              {onViewFacilityDetails && (
                <button
                  onClick={() => {
                    onClose();
                    onViewFacilityDetails();
                  }}
                  className="px-3 py-1.5 bg-white/20 hover:bg-white/30 rounded-lg transition-colors text-sm font-medium flex items-center gap-1.5 text-white"
                >
                  <MapPin className="w-4 h-4" />
                  <span className="hidden sm:inline">Facility Overview</span>
                </button>
              )}
              <button
                onClick={onClose}
                className="w-10 h-10 flex items-center justify-center hover:bg-white/10 rounded-full transition-colors flex-shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Status hero badge */}
          <div className="mt-4 flex items-center gap-3">
            <div className="p-2.5 bg-white/15 rounded-xl backdrop-blur-sm">
              <StatusIcon className="w-7 h-7" />
            </div>
            <div>
              <div className="text-lg font-bold">{badgeConfig.label}</div>
              <div className="text-sm opacity-90">{status.message}</div>
            </div>
          </div>

          <div className="mt-4 rounded-xl bg-white/10 p-3 backdrop-blur-sm">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider opacity-80">Workflow Status</div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  {workflowConfig ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-xs font-medium text-white whitespace-nowrap">
                      {workflowConfig.label}
                    </span>
                  ) : (
                    <span className="text-sm opacity-80">Not set</span>
                  )}
                  {sortedPlans.length >= 2 && (
                    <span className="text-xs opacity-80 italic">
                      (least-advanced berm shown — edit per berm below)
                    </span>
                  )}
                </div>
              </div>
              {/* Dropdown edits the single-plan row; the mirror trigger then
                  propagates to facilities.spcc_workflow_status. When there
                  are 2+ berms, the aggregate is read-only and the user
                  edits individual berms in their card below. */}
              {singlePlan ? (
                <select
                  value={workflowStatus}
                  onChange={(e) => handleWorkflowStatusChange(e.target.value)}
                  disabled={savingWorkflow}
                  className="rounded-lg border border-white/20 bg-white/10 px-3 py-2 text-sm text-white outline-none transition disabled:opacity-60"
                >
                  <option value="" className="text-gray-900">Workflow Status - None</option>
                  <option value="awaiting_pe_stamp" className="text-gray-900">Awaiting PE Stamp</option>
                  <option value="pe_stamped" className="text-gray-900">PE Stamped</option>
                  <option value="completed_uploaded" className="text-gray-900">Completed / Uploaded</option>
                </select>
              ) : null}
            </div>
          </div>
        </div>

        {/* Body */}
        <div className={`p-5 space-y-4 ${darkMode ? 'text-gray-200' : 'text-gray-800'}`}>
          {/* Opened expanded here: reaching this modal is a deliberate "work
              this site" action, unlike the SPCC tab where it's one of several
              sections competing for the top of the page. */}
          <SiteVisitChecklist facility={facility} defaultOpen onChange={onFacilitiesChange} />

          {/* No IP Date alert */}
          {status.status === 'no_ip_date' && (
            <div className={`p-4 rounded-xl border-2 border-dashed flex items-start gap-3 ${darkMode
              ? 'border-amber-700 bg-amber-900/20'
              : 'border-amber-300 bg-amber-50'
              }`}>
              <AlertTriangle className={`w-5 h-5 flex-shrink-0 mt-0.5 ${darkMode ? 'text-amber-400' : 'text-amber-600'}`} />
              <div>
                <p className={`font-semibold text-sm ${darkMode ? 'text-amber-300' : 'text-amber-800'}`}>
                  Initial Production Date Required
                </p>
                <p className={`text-sm mt-1 ${darkMode ? 'text-amber-400/80' : 'text-amber-700'}`}>
                  An IP date is needed to determine SPCC plan compliance status and deadlines.
                </p>
              </div>
            </div>
          )}

          {/* Overdue alert */}
          {(status.status === 'initial_overdue' || status.status === 'expired') && (
            <div className={`p-4 rounded-xl flex items-start gap-3 ${darkMode
              ? 'bg-red-900/30 border border-red-800'
              : 'bg-red-50 border border-red-200'
              }`}>
              <AlertTriangle className={`w-5 h-5 flex-shrink-0 mt-0.5 ${darkMode ? 'text-red-400' : 'text-red-600'}`} />
              <div>
                <p className={`font-semibold text-sm ${darkMode ? 'text-red-300' : 'text-red-800'}`}>
                  {status.status === 'expired' ? 'Plan Recertification Overdue' : 'Initial Plan Overdue'}
                </p>
                <p className={`text-sm mt-1 ${darkMode ? 'text-red-400/80' : 'text-red-700'}`}>
                  {status.status === 'expired'
                    ? `The SPCC plan expired ${formatDayCount(status.daysUntilDue!)} ago. A renewed plan with a new PE stamp is required.`
                    : `The initial SPCC plan was due ${formatDayCount(status.daysUntilDue!)} ago (6 months after IP date).`
                  }
                </p>
              </div>
            </div>
          )}

          {/* Expiring soon alert */}
          {(status.status === 'expiring' || status.status === 'initial_due') && (
            <div className={`p-4 rounded-xl flex items-start gap-3 ${darkMode
              ? 'bg-amber-900/30 border border-amber-800'
              : 'bg-amber-50 border border-amber-200'
              }`}>
              <Clock className={`w-5 h-5 flex-shrink-0 mt-0.5 ${darkMode ? 'text-amber-400' : 'text-amber-600'}`} />
              <div>
                <p className={`font-semibold text-sm ${darkMode ? 'text-amber-300' : 'text-amber-800'}`}>
                  {status.status === 'expiring' ? 'Recertification Coming Up' : 'Initial Plan Due Soon'}
                </p>
                <p className={`text-sm mt-1 ${darkMode ? 'text-amber-400/80' : 'text-amber-700'}`}>
                  {formatDayCount(status.daysUntilDue!)} remaining until {status.status === 'expiring' ? '5-year recertification' : 'initial plan deadline'}.
                </p>
              </div>
            </div>
          )}

          {/* Key dates section */}
          <div className={`rounded-xl border ${darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'}`}>
            <div className={`px-4 py-3 border-b ${darkMode ? 'border-gray-700' : 'border-gray-200'}`}>
              <h3 className={`text-sm font-semibold uppercase tracking-wider ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                Key Dates
              </h3>
            </div>
            <div className="divide-y divide-gray-200 dark:divide-gray-700">
              {/* IP Date */}
              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Calendar className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                  <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Initial Production</span>
                </div>
                {editingIpDate ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="mm/dd/yy"
                      value={ipDateValue}
                      onChange={(e) => setIpDateValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSaveIpDate();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingIpDate(false);
                          setIpDateValue(facility.first_prod_date ? formatDateDisplay(facility.first_prod_date) : '');
                        }
                      }}
                      className={`text-sm px-2 py-1 rounded border w-28 ${darkMode
                        ? 'bg-gray-700 border-gray-600 text-white'
                        : 'bg-white border-gray-300 text-gray-900'
                        } ${ipDateValue && !parseDateInput(ipDateValue) ? 'border-red-400' : ''}`}
                      autoFocus
                    />
                    <button
                      onClick={handleSaveIpDate}
                      disabled={saving || (!!ipDateValue && !parseDateInput(ipDateValue))}
                      className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => { setEditingIpDate(false); setIpDateValue(facility.first_prod_date ? formatDateDisplay(facility.first_prod_date) : ''); }}
                      className={`px-2 py-1 text-xs rounded ${darkMode ? 'bg-gray-600 text-gray-200 hover:bg-gray-500' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}`}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    {(() => {
                      const effectiveDate = savedIpDate || facility.first_prod_date;
                      return (
                        <span className={`text-sm font-medium ${effectiveDate
                          ? (darkMode ? 'text-white' : 'text-gray-900')
                          : (darkMode ? 'text-gray-500 italic' : 'text-gray-400 italic')
                          }`}>
                          {effectiveDate
                            ? formatDate(effectiveDate)
                            : 'Not set'
                          }
                        </span>
                      );
                    })()}
                    <button
                      onClick={() => setEditingIpDate(true)}
                      className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${darkMode ? 'hover:bg-gray-600 text-gray-400' : 'hover:bg-gray-200 text-gray-400'}`}
                      title="Edit IP date"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* PE Stamp Date */}
              <div className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <ShieldCheck className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                  <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>PE Stamp Date</span>
                </div>
                {editingPeDate ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="mm/dd/yy"
                      value={peDateValue}
                      onChange={(e) => setPeDateValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSavePeDate();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingPeDate(false);
                          setPeDateValue(facility.spcc_pe_stamp_date ? formatDateDisplay(facility.spcc_pe_stamp_date) : '');
                        }
                      }}
                      className={`text-sm px-2 py-1 rounded border w-28 ${darkMode
                        ? 'bg-gray-700 border-gray-600 text-white'
                        : 'bg-white border-gray-300 text-gray-900'
                        } ${peDateValue && !parseDateInput(peDateValue) ? 'border-red-400' : ''}`}
                      autoFocus
                    />
                    <button
                      onClick={handleSavePeDate}
                      disabled={saving || (!!peDateValue && !parseDateInput(peDateValue))}
                      className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => { setEditingPeDate(false); setPeDateValue(facility.spcc_pe_stamp_date ? formatDateDisplay(facility.spcc_pe_stamp_date) : ''); }}
                      className={`px-2 py-1 text-xs rounded ${darkMode ? 'bg-gray-600 text-gray-200 hover:bg-gray-500' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}`}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    {(() => {
                      const effectiveDate = savedPeDate || facility.spcc_pe_stamp_date;
                      return (
                        <span className={`text-sm font-medium ${effectiveDate
                          ? (darkMode ? 'text-white' : 'text-gray-900')
                          : (darkMode ? 'text-gray-500 italic' : 'text-gray-400 italic')
                          }`}>
                          {effectiveDate
                            ? sortedPlans.length >= 2
                              ? `earliest: ${formatDate(effectiveDate)}`
                              : formatDate(effectiveDate)
                            : 'Not set'
                          }
                        </span>
                      );
                    })()}
                    {/* Only allow inline-edit when there's one berm. When
                        multi-berm, the top-level date is a read-only
                        aggregate (earliest PE date across berms); users edit
                        per berm below. */}
                    {(plansLoading || singlePlan) && (
                      <button
                        onClick={() => setEditingPeDate(true)}
                        disabled={plansLoading}
                        className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${darkMode ? 'hover:bg-gray-600 text-gray-400' : 'hover:bg-gray-200 text-gray-400'} disabled:opacity-0`}
                        title="Edit PE stamp date"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Recertification Date (computed). Hidden when no PE stamp
                  date — without an initial stamp there's no 5-year clock to
                  count down from, so showing this row would be misleading. */}
              {status.recertificationDate && (savedPeDate || facility.spcc_pe_stamp_date) && (
                <div className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Clock className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                    <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>5-Year Recertification</span>
                  </div>
                  <span className={`text-sm font-medium ${status.status === 'expired'
                    ? (darkMode ? 'text-red-400' : 'text-red-600')
                    : status.status === 'expiring'
                      ? (darkMode ? 'text-amber-400' : 'text-amber-600')
                      : (darkMode ? 'text-white' : 'text-gray-900')
                    }`}>
                    {status.recertificationDate.toLocaleDateString('en-US')}
                    {status.daysUntilDue !== null && (
                      <span className="ml-1.5 opacity-75 text-xs">
                        ({status.daysUntilDue > 0 ? `${formatDayCount(status.daysUntilDue)} remaining` : `${formatDayCount(status.daysUntilDue)} overdue`})
                      </span>
                    )}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Recertification editing now lives per-berm inside each
              BermPlanCard rendered further down. The facility-level rollup
              that used to sit here is redundant in this modal — keep the
              per-berm cards as the single source of truth. The Facilities
              tab and FacilityDetailModal still show the rollup summary. */}

          {/* Compliance Tracking */}
          {(facility.initial_inspection_completed || facility.company_signature_date || effectiveRecertDate || (savedPeDate || facility.spcc_pe_stamp_date)) && (
            <div className={`rounded-xl border ${darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'}`}>
              <div className={`px-4 py-3 border-b ${darkMode ? 'border-gray-700' : 'border-gray-200'}`}>
                <h3 className={`text-sm font-semibold uppercase tracking-wider ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                  Compliance
                </h3>
              </div>
              <div className="divide-y divide-gray-200 dark:divide-gray-700">
                {facility.initial_inspection_completed && (
                  <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CheckCircle className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                      <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Initial Inspection</span>
                    </div>
                    <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                      {formatDate(facility.initial_inspection_completed)}
                    </span>
                  </div>
                )}
                {facility.company_signature_date && (
                  <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Edit2 className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                      <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Company Signature</span>
                    </div>
                    <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                      {formatDate(facility.company_signature_date)}
                    </span>
                  </div>
                )}
                <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ShieldCheck className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                    <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Recertified</span>
                  </div>
                  {editingRecertDate ? (
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        placeholder="mm/dd/yy"
                        value={recertDateValue}
                        onChange={(e) => setRecertDateValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveRecertDate();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditingRecertDate(false);
                            setRecertDateValue(effectiveRecertDate ? formatDateDisplay(effectiveRecertDate) : '');
                          }
                        }}
                        className={`text-sm px-2 py-1 rounded border w-28 ${darkMode
                          ? 'bg-gray-700 border-gray-600 text-white'
                          : 'bg-white border-gray-300 text-gray-900'
                          } ${recertDateValue && !parseDateInput(recertDateValue) ? 'border-red-400' : ''}`}
                        autoFocus
                      />
                      <button
                        onClick={() => handleSaveRecertDate('')}
                        disabled={saving}
                        className={`w-8 h-8 flex items-center justify-center rounded transition-colors disabled:opacity-50 ${darkMode ? 'text-red-400 hover:bg-red-900/30' : 'text-red-600 hover:bg-red-50'}`}
                        title="Clear recertified date"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleSaveRecertDate()}
                        disabled={saving || (!!recertDateValue && !parseDateInput(recertDateValue))}
                        className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button
                        onClick={() => {
                          setEditingRecertDate(false);
                          setRecertDateValue(effectiveRecertDate ? formatDateDisplay(effectiveRecertDate) : '');
                        }}
                        className={`px-2 py-1 text-xs rounded ${darkMode ? 'bg-gray-600 text-gray-200 hover:bg-gray-500' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'}`}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className={`text-sm font-medium ${effectiveRecertDate
                        ? (darkMode ? 'text-white' : 'text-gray-900')
                        : (darkMode ? 'text-gray-500 italic' : 'text-gray-400 italic')
                        }`}>
                        {effectiveRecertDate ? formatDate(effectiveRecertDate) : 'Not set'}
                      </span>
                      <button
                        onClick={() => setEditingRecertDate(true)}
                        className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${darkMode ? 'hover:bg-gray-600 text-gray-400' : 'hover:bg-gray-200 text-gray-400'}`}
                        title="Edit or clear recertified date (applies to all berms)"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                {/* "Recertification Due" used to render here as PE+5 — removed
                    because it duplicated the smarter "5-Year Recertification"
                    row in Key Dates above (which prefers recertified_date
                    when present, falling back to PE+5 otherwise). */}
              </div>
            </div>
          )}

          {/* Field Operations — facility-level Photos Taken / Visit Date.
              Only rendered when there's a single berm. Multi-berm facilities
              hide this section entirely; each BermPlanCard below renders its
              own per-berm toggle so you can mark photos taken for one berm
              without falsely implying both are done. The other rows
              (estimated oil) live on the facility regardless of berm count
              so we still surface them via a slim variant. */}
          {sortedPlans.length <= 1 && (
            <FieldOperationsSection
              facility={facility}
              singlePlan={singlePlan}
              darkMode={darkMode}
              onFacilitiesChange={() => {
                refetchPlans();
                onFacilitiesChange();
              }}
            />
          )}

          <PhotoHistoryManager facility={facility} onHistoryChange={onPhotoHistoryChange} />

          {/* Berm Measurements */}
          {(facility.berm_depth_inches != null || facility.berm_length != null || facility.berm_width != null) && (
            <div className={`rounded-xl border ${darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'}`}>
              <div className={`px-4 py-3 border-b ${darkMode ? 'border-gray-700' : 'border-gray-200'}`}>
                <h3 className={`text-sm font-semibold uppercase tracking-wider ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                  Berm Measurements
                </h3>
              </div>
              <div className="divide-y divide-gray-200 dark:divide-gray-700">
                {facility.berm_depth_inches != null && (
                  <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Ruler className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                      <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Depth / Height</span>
                    </div>
                    <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                      {facility.berm_depth_inches} in
                    </span>
                  </div>
                )}
                {facility.berm_length != null && (
                  <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Ruler className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                      <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Length</span>
                    </div>
                    <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                      {facility.berm_length}
                    </span>
                  </div>
                )}
                {facility.berm_width != null && (
                  <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Ruler className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                      <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>Width</span>
                    </div>
                    <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                      {facility.berm_width}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Location */}
          {facility.county && (
            <div className={`rounded-xl border ${darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'}`}>
              <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <MapPin className={`w-4 h-4 flex-shrink-0 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
                  <span className={`text-sm ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>County</span>
                </div>
                <span className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                  {facility.county}
                </span>
              </div>
            </div>
          )}

          {/* Plan Documents — one card per berm. One facility can have 1..6
              berms; each berm tracks its own PDF, PE stamp date, workflow
              status, and the subset of wells it covers. */}
          <div
            className={`rounded-xl border ${
              darkMode ? 'border-gray-700 bg-gray-800/50' : 'border-gray-200 bg-gray-50'
            }`}
          >
            <div
              className={`flex items-center justify-between gap-2 px-4 py-3 border-b ${
                darkMode ? 'border-gray-700' : 'border-gray-200'
              }`}
            >
              <h3
                className={`text-sm font-semibold uppercase tracking-wider ${
                  darkMode ? 'text-gray-400' : 'text-gray-500'
                }`}
              >
                {sortedPlans.length >= 2
                  ? `Plan Documents · ${sortedPlans.length} berms`
                  : 'Plan Document'}
              </h3>
              <button
                type="button"
                onClick={handleAddBerm}
                disabled={!canAddBerm}
                title={
                  canAddBerm
                    ? 'Add another berm'
                    : sortedPlans.length >= MAX_BERMS_PER_FACILITY
                      ? `Max ${MAX_BERMS_PER_FACILITY} berms per facility`
                      : 'Loading…'
                }
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                  canAddBerm
                    ? darkMode
                      ? 'bg-blue-900/40 text-blue-300 hover:bg-blue-900/60'
                      : 'bg-blue-50 text-blue-700 hover:bg-blue-100'
                    : darkMode
                      ? 'bg-gray-800 text-gray-600 cursor-not-allowed'
                      : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                Add Berm
              </button>
            </div>

            <div className="p-4 space-y-3">
              {plansLoading ? (
                <div
                  className={`text-center text-sm py-6 ${
                    darkMode ? 'text-gray-500' : 'text-gray-400'
                  }`}
                >
                  Loading plans…
                </div>
              ) : plansError ? (
                <div
                  className={`flex items-start gap-2 rounded-lg p-3 text-sm ${
                    darkMode ? 'bg-red-900/30 text-red-200' : 'bg-red-50 text-red-700'
                  }`}
                >
                  <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                  <div>{plansError}</div>
                </div>
              ) : (
                <>
                  {/* Soft alert: wells on the facility but not assigned to any
                      plan. Only meaningful when there are ≥2 plans — a single
                      plan is assumed to cover everything. */}
                  {unassignedWells.length > 0 && (
                    <div
                      className={`flex items-start gap-2 rounded-lg p-3 text-xs ${
                        darkMode ? 'bg-amber-900/30 text-amber-200' : 'bg-amber-50 text-amber-800'
                      }`}
                    >
                      <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                      <div className="flex-1">
                        <div className="font-semibold mb-0.5">Well(s) Unassigned</div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>
                            {unassignedWells.length === 1 ? 'This well is' : 'These wells are'} not
                            on any berm:
                          </span>
                          {unassignedWells.map((w) => (
                            <span
                              key={w.index}
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full ${
                                darkMode ? 'bg-amber-900/60' : 'bg-amber-100'
                              }`}
                            >
                              <Droplet className="w-3 h-3" />
                              {w.name}
                            </span>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setWellAssignmentMode({ kind: 'reassign' })}
                          className={`mt-1.5 underline text-xs ${
                            darkMode ? 'text-amber-200' : 'text-amber-800'
                          }`}
                        >
                          Reassign wells
                        </button>
                      </div>
                    </div>
                  )}

                  {sortedPlans.map((plan) => (
                    <BermPlanCard
                      key={plan.id}
                      plan={plan}
                      facility={facility}
                      darkMode={darkMode}
                      isOnlyBerm={sortedPlans.length === 1}
                      // Multi-berm facilities: each card shows its own Photos
                      // Taken toggle. Single-berm facilities keep the
                      // facility-level toggle in FieldOperationsSection.
                      showPhotosToggle={sortedPlans.length >= 2}
                      onPlanChange={() => {
                        refetchPlans();
                        onFacilitiesChange();
                      }}
                      onOpenWellAssignment={() =>
                        setWellAssignmentMode({ kind: 'reassign' })
                      }
                      onRemove={() => handleRemoveBerm(plan)}
                    />
                  ))}

                  {sortedPlans.length === 0 && (
                    <div
                      className={`text-center text-sm py-6 ${
                        darkMode ? 'text-gray-500' : 'text-gray-400'
                      }`}
                    >
                      No berms on file yet. Click{' '}
                      <span className="font-medium">+ Add Berm</span> to create one.
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* LDAR Site Plan — facility-level, parallel to (but independent of)
              the SPCC berm workflow above. See LDARSitePlanSection for full
              rationale. */}
          <LDARSitePlanSection
            facility={facility}
            darkMode={darkMode}
            onChange={onFacilitiesChange}
          />

          {/* LDAR Observation Path — the AI-assisted walking-path overlay
              that pairs with the LDAR Site Plan. Will use the uploaded LDAR
              PDF if present, otherwise pulls the Facility Site Plan figure
              out of the SPCC plan above. */}
          <LDARObservationPathSection
            facility={facility}
            darkMode={darkMode}
            onChange={onFacilitiesChange}
          />

          {/* Action buttons */}
          <div className="space-y-2">
            {onViewFacilityDetails && (
              <button
                onClick={() => {
                  onClose();
                  onViewFacilityDetails();
                }}
                className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl font-medium transition-colors text-sm ${darkMode
                  ? 'bg-gray-800 hover:bg-gray-700 text-gray-300 border border-gray-700'
                  : 'bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-200'
                  }`}
              >
                <Edit2 className="w-4 h-4" />
                Facility Overview
              </button>
            )}

            {onViewInspectionDetails && (
              <button
                onClick={() => {
                  onClose();
                  onViewInspectionDetails();
                }}
                className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl font-medium transition-colors text-sm ${darkMode
                  ? 'bg-gray-800 hover:bg-gray-700 text-gray-300 border border-gray-700'
                  : 'bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-200'
                  }`}
              >
                <ClipboardList className="w-4 h-4" />
                View Inspection Details
              </button>
            )}
          </div>
        </div>
      </div>

      {wellAssignmentMode && (
        <BermWellAssignmentModal
          facility={facility}
          existingPlans={sortedPlans}
          mode={wellAssignmentMode}
          darkMode={darkMode}
          onSave={handleWellAssignmentSave}
          onClose={() => setWellAssignmentMode(null)}
        />
      )}
    </div>
  );

  return createPortal(modalContent, document.body);
}
