import { useState } from 'react';
import { CheckCircle2, FileText, ExternalLink, RefreshCcw, Circle, Loader2, Download, Trash2 } from 'lucide-react';
import { supabase, type Facility } from '../lib/supabase';
import { formatDate } from '../utils/dateUtils';
import { buildLdarSitePlanFilename, getLdarPlanDocumentDate, getLdarPlanFileHref } from '../utils/ldar';
import { extractStoragePathFromPublicUrl } from '../utils/spccPlans';
import {
  enqueueFacilityPatch,
  isOfflineNow,
  isOfflineOrNetworkError,
} from '../lib/offlineSyncEngine';
import InlineLDARSitePlanUpload from './InlineLDARSitePlanUpload';

/**
 * "LDAR Site Plan" panel — facility-level completion tracking + optional file
 * upload. Lives alongside the SPCC plan UI but is intentionally independent:
 * marking the LDAR side complete does NOT touch any spcc_* column.
 *
 * Two interaction paths:
 *   1. **Upload a file.** Drops/picks a PDF → uses InlineLDARSitePlanUpload
 *      (the tested-and-true fork of InlineSPCCPlanUpload) → file lands in
 *      `ldar-site-plans` bucket, facility row gets the URL + filename, and
 *      ldar_site_plan_completed is auto-set to true.
 *   2. **Mark completed without a file.** Clicks the "Mark as Completed"
 *      toggle. Sets ldar_site_plan_completed=true with no file. Israel
 *      explicitly called out that an upload is optional ("some completed
 *      that will not be uploaded").
 *
 * The toggle can also un-complete the LDAR (e.g. if it was marked by mistake).
 * Un-completing does NOT delete the uploaded file, on the assumption that
 * the user will likely re-complete shortly; the file is still accessible
 * via the stored URL.
 */

interface LDARSitePlanSectionProps {
  facility: Facility;
  darkMode: boolean;
  onChange: () => void;
}

export default function LDARSitePlanSection({ facility, darkMode, onChange }: LDARSitePlanSectionProps) {
  const [isToggling, setIsToggling] = useState(false);
  const [showReupload, setShowReupload] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const isCompleted = !!facility.ldar_site_plan_completed;
  const hasFile = !!facility.ldar_site_plan_url;

  // Resolve the on-file PDF (prefer the baked/annotated version) + a
  // cache-busted URL. Shared by the view link and the canonical download.
  const annotatedUrl = facility.ldar_observation_path_data?.annotated_pdf_url ?? null;
  const sourceUrl = facility.ldar_site_plan_url ?? null;
  const fileHref = getLdarPlanFileHref(facility);
  const displayFilename = annotatedUrl
    ? `${facility.name || 'Facility'} — LDAR Observation Plan.pdf`
    : facility.ldar_site_plan_filename || 'Site Plan.pdf';

  // Download the PDF with the canonical filename (same convention as the SPCC
  // plans: "Name - Camino ID - LDAR Site Path (MM-DD-YY).pdf"). Fetch-to-blob
  // because the browser ignores the download attribute on cross-origin URLs.
  const handleDownload = async () => {
    if (!fileHref) return;
    setDownloading(true);
    try {
      const res = await fetch(fileHref);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = buildLdarSitePlanFilename(facility, annotatedUrl ? 'path' : 'plan');
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    } catch (e) {
      console.error('LDAR site plan download failed, opening in a tab:', e);
      window.open(fileHref, '_blank', 'noopener,noreferrer');
    } finally {
      setDownloading(false);
    }
  };

  // Delete the on-file site plan. Removes the source PDF (and the flattened
  // walking-path PDF, if any) from storage and clears the facility columns.
  // A walking path drawn on this plan is cleared too, since it was placed on
  // a page that no longer exists. The completion flag is left alone — it's
  // independent of whether a file is attached.
  const handleDelete = async () => {
    const pathData = facility.ldar_observation_path_data;
    const hasPath = !!pathData && ((pathData.stops?.length ?? 0) > 0 || !!pathData.annotated_pdf_url);
    const ok = window.confirm(
      `Delete the LDAR site plan for ${facility.name || 'this facility'}?` +
        (hasPath ? ' The walking path drawn on it will be deleted too.' : '') +
        ' This cannot be undone.',
    );
    if (!ok) return;
    setDeleting(true);
    setError(null);
    try {
      const toPath = (url: string | null | undefined) =>
        url && !url.startsWith('blob:') && !url.startsWith('offline://')
          ? extractStoragePathFromPublicUrl(url, 'ldar-site-plans')
          : null;
      const paths = [toPath(sourceUrl), toPath(annotatedUrl)].filter((p): p is string => !!p);
      if (paths.length) {
        const { error: rmErr } = await supabase.storage.from('ldar-site-plans').remove(paths);
        if (rmErr) console.warn('Could not remove LDAR site plan from storage:', rmErr);
      }
      const patch = {
        ldar_site_plan_url: null,
        ldar_site_plan_filename: null,
        ldar_site_plan_uploaded_at: null,
        ldar_site_plan_source_page: null,
        ...(pathData ? { ldar_observation_path_data: null } : {}),
      };
      const { error: updateError } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (updateError) throw updateError;
      Object.assign(facility, patch);
      setShowReupload(false);
      onChange();
    } catch (err: any) {
      console.error('Error deleting LDAR site plan:', err);
      setError(err.message || 'Failed to delete site plan');
    } finally {
      setDeleting(false);
    }
  };

  const handleToggleCompleted = async () => {
    setIsToggling(true);
    setError(null);
    const nowIso = new Date().toISOString();
    const buildPatch = (completedBy: string | null): Partial<Facility> =>
      isCompleted
        ? {
            ldar_site_plan_completed: false,
            ldar_site_plan_completed_at: null,
            ldar_site_plan_completed_by: null,
          }
        : {
            ldar_site_plan_completed: true,
            ldar_site_plan_completed_at: nowIso,
            ldar_site_plan_completed_by: completedBy,
          };

    try {
      if (isOfflineNow()) {
        const patch = buildPatch(null);
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `LDAR site plan status · ${facility.name}`,
        });
        Object.assign(facility, patch);
        onChange();
        return;
      }

      const { data: userData } = await supabase.auth.getUser();
      const completedBy = userData?.user?.id ?? null;
      const patch = buildPatch(completedBy);
      const { error: updateError } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', facility.id);
      if (updateError) throw updateError;
      Object.assign(facility, patch);
      onChange();
    } catch (err: any) {
      if (isOfflineOrNetworkError(err)) {
        const patch = buildPatch(null);
        await enqueueFacilityPatch({
          accountId: facility.account_id || '',
          facilityId: facility.id,
          facilityName: facility.name,
          patch,
          label: `LDAR site plan status · ${facility.name}`,
        });
        Object.assign(facility, patch);
        onChange();
        return;
      }
      console.error('Error toggling LDAR completion:', err);
      setError(err.message || 'Failed to update LDAR status');
    } finally {
      setIsToggling(false);
    }
  };

  return (
    <div
      className={`rounded-xl border ${
        darkMode ? 'border-gray-700 bg-gray-800/40' : 'border-gray-200 bg-white'
      }`}
    >
      {/* Header */}
      <div
        className={`flex items-center justify-between px-4 py-3 border-b ${
          darkMode ? 'border-gray-700' : 'border-gray-200'
        }`}
      >
        <div className="flex items-center gap-2">
          <FileText className={`w-4 h-4 ${darkMode ? 'text-blue-400' : 'text-blue-600'}`} />
          <h3 className={`text-sm font-semibold ${darkMode ? 'text-white' : 'text-gray-900'}`}>
            LDAR Site Plan
          </h3>
        </div>
        {isCompleted ? (
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
              darkMode ? 'bg-green-900/30 text-green-300' : 'bg-green-100 text-green-700'
            }`}
          >
            <CheckCircle2 className="w-3 h-3" />
            Completed
          </span>
        ) : (
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
              darkMode ? 'bg-gray-700 text-gray-400' : 'bg-gray-100 text-gray-500'
            }`}
          >
            <Circle className="w-3 h-3" />
            Not completed
          </span>
        )}
      </div>

      <div className="px-4 py-3 space-y-3">
        {/* Toggle row */}
        <button
          type="button"
          onClick={handleToggleCompleted}
          disabled={isToggling}
          className={`w-full flex items-center justify-between gap-3 p-3 rounded-lg border transition-colors ${
            isCompleted
              ? darkMode
                ? 'border-green-700/50 bg-green-900/10 hover:bg-green-900/20'
                : 'border-green-300 bg-green-50 hover:bg-green-100'
              : darkMode
                ? 'border-gray-700 bg-gray-900/40 hover:bg-gray-800'
                : 'border-gray-300 bg-gray-50 hover:bg-gray-100'
          } disabled:opacity-60 disabled:cursor-not-allowed`}
        >
          <div className="flex items-center gap-3 text-left">
            {isToggling ? (
              <Loader2 className={`w-5 h-5 animate-spin ${darkMode ? 'text-blue-400' : 'text-blue-600'}`} />
            ) : isCompleted ? (
              <CheckCircle2 className={`w-5 h-5 ${darkMode ? 'text-green-400' : 'text-green-600'}`} />
            ) : (
              <Circle className={`w-5 h-5 ${darkMode ? 'text-gray-500' : 'text-gray-400'}`} />
            )}
            <div>
              <p className={`text-sm font-medium ${darkMode ? 'text-white' : 'text-gray-900'}`}>
                {isCompleted ? 'Site Plan Completed' : 'Mark Site Plan as Completed'}
              </p>
              {isCompleted && facility.ldar_site_plan_completed_at ? (
                <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                  Completed {formatDate(facility.ldar_site_plan_completed_at)}
                </p>
              ) : (
                <p className={`text-xs mt-0.5 ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                  Upload below, or click here to mark complete without a file.
                </p>
              )}
            </div>
          </div>
          {isCompleted && (
            <span
              className={`text-xs font-medium px-2 py-1 rounded ${
                darkMode ? 'bg-gray-700 text-gray-300' : 'bg-white text-gray-600 border border-gray-200'
              }`}
            >
              Un-mark
            </span>
          )}
        </button>

        {/* File row — uploaded file display OR upload zone */}
        {hasFile && !showReupload ? (
          <div
            className={`group flex items-start justify-between gap-3 p-3 rounded-lg border ${
              darkMode ? 'border-gray-700 bg-gray-900/40' : 'border-gray-200 bg-gray-50'
            }`}
          >
            <div className="flex items-start gap-3 min-w-0 flex-1">
              <div className={`p-2 rounded flex-shrink-0 ${darkMode ? 'bg-blue-900/30 text-blue-400' : 'bg-blue-100 text-blue-600'}`}>
                <FileText className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                {/* View link (opens in a new tab). The annotated/baked PDF is
                    preferred over the raw source when present. */}
                <a
                  href={fileHref ?? '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`text-sm font-medium hover:underline break-words ${
                    darkMode ? 'text-blue-300' : 'text-blue-700'
                  }`}
                  title={
                    annotatedUrl
                      ? 'Flattened LDAR Observation Plan (walking path baked in)'
                      : 'Source site plan PDF'
                  }
                >
                  {displayFilename}
                  <ExternalLink className="inline-block align-text-bottom w-3 h-3 ml-1" />
                </a>
                {(() => {
                  // "Document date" = the date stamped on the plan (the editor's
                  // title-block date), not the file upload date.
                  const docDate = getLdarPlanDocumentDate(facility);
                  return docDate ? (
                    <p className={`text-xs ${darkMode ? 'text-gray-400' : 'text-gray-500'}`}>
                      Document date {docDate}
                    </p>
                  ) : null;
                })()}
              </div>
            </div>
            <div className="flex flex-shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleDownload}
                disabled={downloading || !fileHref}
                title="Download with the canonical filename (Name - Camino ID - LDAR Site Path (date).pdf)"
                className={`flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors disabled:opacity-60 ${
                  darkMode ? 'bg-gray-800 hover:bg-gray-700 text-gray-300' : 'bg-white hover:bg-gray-100 text-gray-700 border border-gray-200'
                }`}
              >
                {downloading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                Download
              </button>
              <button
                type="button"
                onClick={() => setShowReupload(true)}
                className={`flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                  darkMode ? 'bg-gray-800 hover:bg-gray-700 text-gray-300' : 'bg-white hover:bg-gray-100 text-gray-700 border border-gray-200'
                }`}
              >
                <RefreshCcw className="w-3 h-3" />
                Replace
              </button>
              {/* Small delete icon — only shows on hover (always visible on
                  touch screens, which have no hover). */}
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                title="Delete this site plan"
                aria-label="Delete this site plan"
                className={`p-1.5 rounded-lg transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-100 ${
                  darkMode ? 'text-gray-500 hover:text-red-400 hover:bg-red-900/30' : 'text-gray-400 hover:text-red-600 hover:bg-red-50'
                }`}
              >
                {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>
        ) : (
          <div>
            <InlineLDARSitePlanUpload
              facility={facility}
              darkMode={darkMode}
              onUploaded={() => {
                setShowReupload(false);
                onChange();
              }}
            />
            {showReupload && (
              <button
                type="button"
                onClick={() => setShowReupload(false)}
                className={`mt-2 text-xs ${darkMode ? 'text-gray-400 hover:text-gray-300' : 'text-gray-500 hover:text-gray-700'}`}
              >
                Cancel replace
              </button>
            )}
          </div>
        )}

        {error && <p className="text-xs text-red-500 dark:text-red-400">{error}</p>}
      </div>
    </div>
  );
}
