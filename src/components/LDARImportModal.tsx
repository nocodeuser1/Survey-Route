import { useState, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';
import {
  X,
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ArrowRight,
  Wind,
  Flame,
  ShieldCheck,
  RefreshCw,
  Building2,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import {
  supabase,
  type Facility,
  type LDARSurveyMethod,
  type LDARSurveyReason,
  type LDARLeakStatus,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import {
  LDAR_FREQUENCY_DAYS,
  addDaysToIso,
  calculateStrictestLeakDeadlines,
  estimateLeakEmissions,
  getTodayInAccountTimeZone,
} from '../utils/ldar';

interface LDARImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: string;
  facilities: Facility[];
  onImported: () => void;
}

type ImportDatasetKind = 'facilities' | 'surveys' | 'leaks' | 'equipment';

/** Source-system tag stored in external_source on imported rows. */
const EXTERNAL_SOURCE = 'LeakTracker Pro';

// Same placeholder owner FacilitiesManager uses when it creates facilities.
const DEMO_USER_ID = '00000000-0000-0000-0000-000000000001';

interface ParsedSheet {
  sheetName: string;
  kind: ImportDatasetKind | 'unknown';
  headers: string[];
  rows: Record<string, unknown>[];
}

function normalizeHeader(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeFacilityKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function getField(row: Record<string, unknown>, candidates: string[]): string {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    const normCand = normalizeHeader(cand);
    const exact = keys.find(k => normalizeHeader(k) === normCand);
    if (exact !== undefined) {
      const val = row[exact];
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
  }
  for (const cand of candidates) {
    const normCand = normalizeHeader(cand);
    const partial = keys.find(k => normalizeHeader(k).includes(normCand));
    if (partial !== undefined) {
      const val = row[partial];
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
  }
  return '';
}

function parseIsoDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
    // Excel serial date
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }
  const str = String(raw).trim();
  if (!str) return null;
  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }
  const usMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (usMatch) {
    const yr = usMatch[3].length === 2 ? `20${usMatch[3]}` : usMatch[3];
    return `${yr}-${usMatch[1].padStart(2, '0')}-${usMatch[2].padStart(2, '0')}`;
  }
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    return d.toISOString().slice(0, 10);
  }
  return null;
}

function parseOptionalNumber(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** "12/8/2017 9:30:00 AM" (or ISO) -> ISO timestamp in the browser's zone. */
function parseDateTime(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  const str = String(raw).trim();
  const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (m) {
    let hr = Number(m[4]);
    const ampm = (m[7] || '').toUpperCase();
    if (ampm === 'PM' && hr < 12) hr += 12;
    if (ampm === 'AM' && hr === 12) hr = 0;
    const d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]), hr, Number(m[5]), Number(m[6] || 0));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Map LeakTracker regulation text ("OOOOa, OOOOb Well Site ... (Quarterly OGI)")
 *  onto Survey Route's regulation codes. Unknown programs are dropped here
 *  but kept verbatim in source metadata / the regulation schedule. */
function mapRegulationCodes(raw: string): string[] {
  const out = new Set<string>();
  const v = raw.toLowerCase();
  if (/ooooa/.test(v)) out.add('EPA NSPS OOOOa');
  if (/oooob/.test(v)) out.add('EPA NSPS OOOOb');
  if (/ooooc/.test(v)) out.add('EPA EG OOOOc');
  if (/wdeq|wyoming/.test(v)) out.add('WY Chapter 6');
  return Array.from(out);
}

/** Survey cadence from LeakTracker regulation text. The OGI program sets
 *  the schedule when there is one; plain OOOOa is semi-annual. Keep this
 *  in step with the SQL in supabase/scripts/ldar_leaktracker_post_import.sql. */
function deriveLdarFrequency(text: string, deactivated: boolean): string | null {
  if (deactivated) return 'exempt';
  const v = text.toLowerCase();
  const ogi = v.match(/(weekly|monthly|bimonthly|bi-monthly|quarterly|semi-annual|semiannual|annual)\s+ogi/);
  const any = ogi || v.match(/(weekly|monthly|bimonthly|bi-monthly|quarterly|semi-annual|semiannual|annual)\s+(avo|method 21)/);
  const word = any?.[1];
  if (word) {
    if (word.startsWith('bi')) return 'bi_monthly';
    if (word.startsWith('semi')) return 'semi_annual';
    return word;
  }
  if (/ooooa/.test(v)) return 'semi_annual';
  return null;
}

/** Supabase caps a select at 1,000 rows; page through to get them all. */
async function fetchAllRows<T>(
  table: string,
  columns: string,
  accountId: string,
): Promise<T[]> {
  const out: T[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .eq('account_id', accountId)
      .range(from, from + page - 1);
    if (error) throw error;
    out.push(...((data || []) as T[]));
    if (!data || data.length < page) break;
  }
  return out;
}

function detectSheetKind(sheetName: string, headers: string[]): ImportDatasetKind | 'unknown' {
  const normName = normalizeHeader(sheetName);
  const normHeaders = headers.map(normalizeHeader);
  const joined = normHeaders.join(' | ');

  if (
    normHeaders.some(h => h.includes('leaktracker facility id') || h === 'startup date' || h === 'regulation 1') ||
    (normName.includes('facilit') && !normHeaders.some(h => h.includes('survey date') || h.includes('leak tag')))
  ) {
    return 'facilities';
  }

  if (
    normHeaders.some(h => h.includes('leak tag') || h === 'tag id' || h === 'leak id' || h.includes('component type')) ||
    normName.includes('leak') ||
    normName.includes('dor')
  ) {
    return 'leaks';
  }
  if (
    normHeaders.some(h => h.includes('serial number') || h.includes('expiration date') || h.includes('calibration')) &&
    !normHeaders.some(h => h.includes('survey date') || h.includes('facility'))
  ) {
    return 'equipment';
  }
  if (normName.includes('equip') || normName.includes('camera') || normName.includes('cert')) {
    return 'equipment';
  }
  if (
    normHeaders.some(h => h.includes('survey date') || h.includes('inspection date') || h.includes('inspector') || h.includes('wind')) ||
    normName.includes('survey') ||
    normName.includes('inspection') ||
    joined.includes('daily qa')
  ) {
    return 'surveys';
  }
  return 'unknown';
}

function mapSurveyMethod(raw: string): LDARSurveyMethod {
  const v = raw.toLowerCase();
  if (v.includes('appendix') || v.includes('app k')) return 'Appendix K OGI';
  if (v.includes('21')) return 'Method 21';
  if (v.includes('avo') || v.includes('audio') || v.includes('visual')) return 'AVO';
  if (v.includes('acoustic') || v.includes('ultra')) return 'Acoustic';
  if (v.includes('aerial') || v.includes('drone') || v.includes('flyover')) return 'Flyover';
  return 'OGI';
}

function mapSurveyReason(raw: string): LDARSurveyReason {
  const v = raw.toLowerCase();
  if (v.includes('initial')) return 'Initial';
  if (v.includes('re-monitor') || v.includes('remonitor') || v.includes('re-survey') || v.includes('resurvey') || v.includes('confirm')) return 'Re-Survey';
  if (v.includes('follow') || v.includes('audit') || v.includes('special') || v.includes('non-routine')) return 'Non-Routine';
  return 'Routine';
}

function mapLeakStatus(raw: string, confirmedDate: string | null, repairedDate: string | null, firstAttemptDate: string | null, dorReason: string): LDARLeakStatus {
  const v = raw.toLowerCase();
  if (v.includes('confirm') && !v.includes('pending')) return 'repaired';
  if (v.includes('closed') || v === 'repaired' || v.includes('leak-free') || v.includes('fixed')) return 'repaired';
  if (v.includes('pending confirm') || v.includes('awaiting confirm') || v.includes('re-monitor')) return 'pending_confirmation';
  if (v.includes('dor') || v.includes('delay')) {
    return v.includes('pending') || v.includes('request') ? 'dor_pending' : 'dor_approved';
  }
  if (v.includes('attempt')) return 'repair_attempted';
  if (confirmedDate) return 'repaired';
  if (dorReason) return 'dor_approved';
  if (repairedDate) return 'pending_confirmation';
  if (firstAttemptDate) return 'repair_attempted';
  return 'detected';
}

function mapEquipCategory(raw: string): 'ogi_camera' | 'method21_analyzer' | 'cal_gas' | 'inspector_cert' {
  const v = raw.toLowerCase();
  if (v.includes('21') || v.includes('tva') || v.includes('fid') || v.includes('pid') || v.includes('analyzer')) {
    return 'method21_analyzer';
  }
  if (v.includes('gas') || v.includes('cylinder') || v.includes('cal')) return 'cal_gas';
  if (v.includes('cert') || v.includes('operator') || v.includes('inspector') || v.includes('person')) {
    return 'inspector_cert';
  }
  return 'ogi_camera';
}

export default function LDARImportModal({
  isOpen,
  onClose,
  accountId,
  facilities,
  onImported,
}: LDARImportModalProps) {
  const { darkMode } = useDarkMode();
  const [fileName, setFileName] = useState<string>('');
  const [sheets, setSheets] = useState<ParsedSheet[]>([]);
  const [selectedSheetIdx, setSelectedSheetIdx] = useState(0);
  const [kindOverride, setKindOverride] = useState<ImportDatasetKind | null>(null);
  const [manualFacilityMap, setManualFacilityMap] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  // Facility master only: create LeakTracker facilities with history that
  // don't exist in Survey Route yet (retired ones are created as sold).
  const [createMissingFacilities, setCreateMissingFacilities] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultSummary, setResultSummary] = useState<{
    imported: number;
    skippedDuplicates: number;
    skippedUnmatched: number;
    facilitiesUpdated: number;
    facilitiesCreated: number;
    kind: ImportDatasetKind;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, importing, onClose]);

  const activeSheet = sheets[selectedSheetIdx] || null;
  const effectiveKind: ImportDatasetKind =
    kindOverride || (activeSheet && activeSheet.kind !== 'unknown' ? activeSheet.kind : 'surveys');

  // Build lookup maps for matching LeakTracker Pro facility names -> Survey-Route Facility
  const facilityLookups = useMemo(() => {
    const byNormName = new Map<string, Facility>();
    const byIdCode = new Map<string, Facility>();
    // Sold facilities are included: historical surveys and leaks belong to
    // them too. Active facilities win when two share a name.
    const ordered = [...facilities].sort((a, b) => (a.status === 'sold' ? 0 : 1) - (b.status === 'sold' ? 0 : 1));
    for (const f of ordered) {
      byNormName.set(normalizeFacilityKey(f.name), f);
      if (f.camino_facility_id) {
        byIdCode.set(normalizeFacilityKey(f.camino_facility_id), f);
      }
      if (f.ldar_external_id) {
        byIdCode.set(normalizeFacilityKey(`ltp${f.ldar_external_id}`), f);
      }
    }
    return { byNormName, byIdCode };
  }, [facilities]);

  const resolveFacility = (rawName: string, rawCode?: string, ltpFacilityId?: string): Facility | null => {
    if (rawName && manualFacilityMap[rawName]) {
      return facilities.find(f => f.id === manualFacilityMap[rawName]) || null;
    }
    if (ltpFacilityId) {
      const byLtp = facilityLookups.byIdCode.get(`ltp${normalizeFacilityKey(ltpFacilityId)}`);
      if (byLtp) return byLtp;
    }
    const normCode = rawCode ? normalizeFacilityKey(rawCode) : '';
    if (normCode && facilityLookups.byIdCode.has(normCode)) {
      return facilityLookups.byIdCode.get(normCode) || null;
    }
    const normName = normalizeFacilityKey(rawName);
    if (!normName) return null;
    if (facilityLookups.byNormName.has(normName)) {
      return facilityLookups.byNormName.get(normName) || null;
    }
    // Partial contains match when unique
    const partials = facilities.filter(
      f =>
        (normalizeFacilityKey(f.name).includes(normName) || normName.includes(normalizeFacilityKey(f.name))),
    );
    return partials.length === 1 ? partials[0] : null;
  };

  /** Resolve a sheet row to a facility. LeakTracker's numeric facility id
   *  is only ever compared against ldar_external_id, never Camino IDs. */
  const resolveRowFacility = (row: Record<string, unknown>): Facility | null => {
    const rawFac = getField(row, ['Facility Name', 'Facility', 'Site Name', 'Site', 'Location Name']);
    const ltpId = getField(row, ['LeakTracker Facility ID']);
    const rawCode = ltpId ? getField(row, ['Camino ID']) : getField(row, ['Facility ID', 'Site ID', 'External ID', 'Camino ID']);
    return resolveFacility(rawFac, rawCode, ltpId);
  };

  // Analyze match coverage for preview
  const matchPreview = useMemo(() => {
    if (!activeSheet || effectiveKind === 'equipment') {
      return {
        matchedRows: activeSheet?.rows.length || 0,
        unmatchedNames: [] as string[],
      };
    }
    let matchedRows = 0;
    const unmatchedSet = new Set<string>();
    for (const row of activeSheet.rows) {
      const rawFac = getField(row, ['Facility Name', 'Facility', 'Site Name', 'Site', 'Location Name']);
      const fac = resolveRowFacility(row);
      if (fac) {
        matchedRows++;
      } else if (rawFac) {
        unmatchedSet.add(rawFac);
      }
    }
    return {
      matchedRows,
      unmatchedNames: Array.from(unmatchedSet).sort(),
    };
  }, [activeSheet, effectiveKind, manualFacilityMap, facilityLookups]);

  if (!isOpen) return null;

  const handleFileSelected = async (file: File) => {
    setError(null);
    setResultSummary(null);
    setManualFacilityMap({});
    setKindOverride(null);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const parsed: ParsedSheet[] = [];
      for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
        if (rows.length === 0) continue;
        const headers = Object.keys(rows[0] || {});
        parsed.push({
          sheetName: name,
          kind: detectSheetKind(name, headers),
          headers,
          rows,
        });
      }
      if (parsed.length === 0) {
        setError('No data rows were found in that file. Export as Excel (.xlsx) or CSV from LeakTracker Pro.');
        return;
      }
      setFileName(file.name);
      setSheets(parsed);
      setSelectedSheetIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to parse spreadsheet file.');
    }
  };

  const handleRunImport = async () => {
    if (!activeSheet) return;
    setImporting(true);
    setError(null);
    setResultSummary(null);

    try {
      const { data: authRes } = await supabase.auth.getUser();
      const authUid = authRes?.user?.id ?? null;
      const todayIso = getTodayInAccountTimeZone();
      const nowIso = new Date().toISOString();

      let imported = 0;
      let skippedDuplicates = 0;
      let skippedUnmatched = 0;
      let facilitiesUpdated = 0;
      let facilitiesCreated = 0;

      if (effectiveKind === 'facilities') {
        // Facility master: fill the LDAR fields on facilities that already
        // exist (coordinates, names and SPCC data are never touched), and
        // optionally create the ones with LDAR history that don't exist yet.
        const newFacilities: Record<string, unknown>[] = [];
        for (const row of activeSheet.rows) {
          const name = getField(row, ['Facility Name', 'Facility', 'Site Name']);
          if (!name) continue;
          const ltpId = getField(row, ['LeakTracker Facility ID']);
          const regText = getField(row, ['Regulation(s)', 'Regulations']);
          const schedule: Array<{ regulation: string; survey_method: string | null; effective_date: string | null }> = [];
          for (const n of [1, 2, 3]) {
            const reg = getField(row, [`Regulation ${n}`]);
            if (!reg) continue;
            schedule.push({
              regulation: reg,
              survey_method: getField(row, [`Survey Method ${n}`]) || null,
              effective_date: parseIsoDate(getField(row, [`Effective Date ${n}`])),
            });
          }
          const regs = mapRegulationCodes([regText, ...schedule.map(x => x.regulation)].join(', '));
          const methods = schedule.map(x => (x.survey_method || '').toUpperCase());
          const metadata: Record<string, unknown> = {};
          for (const [key, header] of [
            ['state', 'State'],
            ['county', 'County'],
            ['time_zone', 'Time Zone'],
            ['api_number', 'API Number'],
            ['state_facility_id', 'State Facility ID'],
            ['well_number', 'Well Number'],
            ['sub_facility_name', 'Sub-Facility Name'],
            ['sub_facility_type', 'Sub-Facility Type'],
            ['regulations_text', 'Regulation(s)'],
            ['component_count', 'Component Count'],
            ['service_type', 'Service Type'],
            ['source_notes', 'Notes'],
            ['source_description', 'Description'],
            ['survey_count', 'Survey Count'],
            ['leak_count', 'Leak Count'],
            ['first_survey_date', 'First Survey Date'],
            ['last_survey_date', 'Last Survey Date'],
          ] as const) {
            const v = getField(row, [header]);
            if (v) metadata[key] = v;
          }
          const ltpStatus = getField(row, ['LeakTracker Status', 'Status']);
          const frequency = deriveLdarFrequency(
            [regText, ...schedule.map(x => `${x.regulation} ${x.survey_method || ''}`)].join(', '),
            /deactiv/i.test(ltpStatus),
          );
          const patch: Record<string, unknown> = {
            ldar_external_source: EXTERNAL_SOURCE,
            ldar_external_id: ltpId || null,
            ldar_external_status: ltpStatus || null,
            ldar_startup_date: parseIsoDate(getField(row, ['Startup Date'])),
            ldar_regulation_schedule: schedule,
            ldar_source_metadata: metadata,
            ldar_facility_type: getField(row, ['Facility Type']) || 'Well Site',
            ldar_region_basin: getField(row, ['Region']) || null,
            ...(regs.length ? { ldar_applicable_regulations: regs } : {}),
            ...(frequency ? { ldar_survey_frequency: frequency } : {}),
            ...(methods.length && methods.every(m => m === 'AVO') ? { ldar_primary_method: 'AVO' } : methods.length ? { ldar_primary_method: 'OGI' } : {}),
          };

          const fac = resolveRowFacility(row);
          if (fac) {
            const { error: upErr } = await supabase.from('facilities').update(patch).eq('id', fac.id);
            if (upErr) throw upErr;
            facilitiesUpdated++;
            imported++;
            continue;
          }
          const surveyCount = parseOptionalNumber(getField(row, ['Survey Count'])) ?? 0;
          const leakCount = parseOptionalNumber(getField(row, ['Leak Count'])) ?? 0;
          const lat = parseOptionalNumber(getField(row, ['Latitude', 'Lat']));
          const lng = parseOptionalNumber(getField(row, ['Longitude', 'Long', 'Lng']));
          if (!createMissingFacilities || surveyCount + leakCount === 0 || lat === null || lng === null) {
            skippedUnmatched++;
            continue;
          }
          // Not in Survey Route yet but has LDAR history: create it as a sold
          // (inactive) facility so the history has a home without putting a
          // retired site on anyone's route. Active ones are created active.
          newFacilities.push({
            user_id: DEMO_USER_ID,
            account_id: accountId,
            name,
            latitude: lat,
            longitude: lng,
            status: /active/i.test(ltpStatus) && !/deactiv/i.test(ltpStatus) ? 'active' : 'sold',
            ...patch,
          });
        }
        for (let i = 0; i < newFacilities.length; i += 100) {
          const chunk = newFacilities.slice(i, i + 100);
          const { error: insErr } = await supabase.from('facilities').insert(chunk);
          if (insErr) throw insErr;
          imported += chunk.length;
          facilitiesCreated += chunk.length;
        }
      } else if (effectiveKind === 'surveys') {
        const existingSurveys = await fetchAllRows<{
          facility_id: string;
          survey_date: string;
          survey_method: string;
          external_source: string | null;
          external_ref: string | null;
        }>('ldar_surveys', 'facility_id, survey_date, survey_method, external_source, external_ref', accountId);

        // Rows that carry a source survey number are deduped on that number
        // (so several same-day surveys at one site all import). Rows without
        // one fall back to facility + date + method.
        const existingKeys = new Set(
          existingSurveys.map(
            s => `${s.facility_id}|${(s.survey_date || '').slice(0, 10)}|${(s.survey_method || '').toLowerCase()}`,
          ),
        );
        const existingRefs = new Set(
          existingSurveys.filter(s => s.external_ref).map(s => `${s.external_source}|${s.external_ref}`),
        );

        const toInsert: Record<string, unknown>[] = [];
        const newestByFacility = new Map<string, { facility: Facility; date: string }>();

        for (const row of activeSheet.rows) {
          const fac = resolveRowFacility(row);
          if (!fac) {
            skippedUnmatched++;
            continue;
          }

          const rawDate =
            row[
              Object.keys(row).find(k =>
                ['survey date', 'inspection date', 'date', 'completed date', 'start date'].includes(
                  normalizeHeader(k),
                ),
              ) || ''
            ] ?? getField(row, ['Survey Date', 'Inspection Date', 'Date', 'Start Date']);

          const surveyDate = parseIsoDate(rawDate) || todayIso;
          const method = mapSurveyMethod(getField(row, ['Survey Method', 'Method', 'Monitoring Method', 'Type']));
          const externalRef = getField(row, ['LeakTracker Survey Ref', 'Survey Ref', 'External Ref']);
          if (externalRef) {
            const refKey = `${EXTERNAL_SOURCE}|${externalRef}`;
            if (existingRefs.has(refKey)) {
              skippedDuplicates++;
              continue;
            }
            existingRefs.add(refKey);
          } else {
            const dedupeKey = `${fac.id}|${surveyDate}|${method.toLowerCase()}`;
            if (existingKeys.has(dedupeKey)) {
              skippedDuplicates++;
              continue;
            }
            existingKeys.add(dedupeKey);
          }

          const reason = mapSurveyReason(getField(row, ['Survey Reason', 'Reason', 'Purpose']));
          // Prefer a full name column; "A, B" means a lead plus helpers.
          const inspectorRaw =
            getField(row, ['Inspector Name', 'Inspectors']) ||
            getField(row, ['Inspector', 'Technician', 'Lead Inspector', 'Operator']) ||
            'Imported Inspector';
          const inspectorParts = inspectorRaw.split(/\s*[,;&]\s*/).filter(Boolean);
          const qaRaw = getField(row, ['Daily QA', 'QA Passed', 'Verification', 'Calibration Check']).toLowerCase();
          const dailyQa = qaRaw ? !qaRaw.includes('fail') && !qaRaw.includes('no') : true;
          const startedAt = parseDateTime(getField(row, ['Start Time', 'Started At'])) || new Date(`${surveyDate}T08:00:00`).toISOString();
          const endedAt = parseDateTime(getField(row, ['End Time', 'Ended At'])) || new Date(`${surveyDate}T09:00:00`).toISOString();
          const regText = getField(row, ['LeakTracker Regulations', 'Regulations', 'Regulation']);
          const metadata: Record<string, unknown> = {};
          for (const [key, header] of [
            ['regulations_text', 'LeakTracker Regulations'],
            ['inspector_login', 'Inspector'],
            ['site_photo_file', 'Site Photo File'],
            ['previous_survey_same_method', 'Previous Survey (same method)'],
            ['facility_type', 'Facility Type'],
            ['region', 'Region'],
          ] as const) {
            const v = getField(row, [header]);
            if (v && v !== 'NA') metadata[key] = v;
          }

          toInsert.push({
            account_id: accountId,
            facility_id: fac.id,
            sub_facility_name: getField(row, ['Sub-Facility', 'Sub Facility', 'Area']) || null,
            survey_method: method,
            survey_reason: reason,
            status: 'completed',
            inspector_name: inspectorParts[0] || 'Imported Inspector',
            additional_inspectors: inspectorParts.slice(1),
            survey_date: surveyDate,
            started_at: startedAt,
            ended_at: endedAt,
            camera_model: getField(row, ['Camera Model', 'Camera', 'Instrument', 'Equipment']) || null,
            camera_serial: getField(row, ['Camera Serial', 'Serial Number', 'Serial']) || null,
            daily_qa_completed: dailyQa,
            daily_qa_mode: 'operating_envelope',
            temp_start_f: parseOptionalNumber(getField(row, ['Temp Start', 'Start Temp', 'Temperature', 'Temp'])),
            temp_end_f: parseOptionalNumber(getField(row, ['Temp End', 'End Temp'])),
            humidity_pct: parseOptionalNumber(getField(row, ['Humidity', 'RH'])),
            wind_speed_avg_mph: parseOptionalNumber(getField(row, ['Wind Avg', 'Wind Speed', 'Avg Wind'])),
            wind_speed_max_mph: parseOptionalNumber(getField(row, ['Wind Max', 'Max Wind', 'Wind Gust'])),
            wind_direction: getField(row, ['Wind Direction', 'Wind Dir']) || null,
            sky_conditions: getField(row, ['Sky', 'Sky Conditions', 'Weather']) || null,
            deviated_from_plan: getField(row, ['Deviated', 'Deviation']).toLowerCase().startsWith('y'),
            deviation_justification: getField(row, ['Deviation Justification', 'Deviation Notes']) || null,
            leaks_found_count: parseOptionalNumber(getField(row, ['Leaks Found', 'Leak Count', 'Leaks'])) ?? 0,
            leaks_repaired_during_survey: parseOptionalNumber(getField(row, ['Leaks Repaired', 'Repaired'])) ?? 0,
            notes: getField(row, ['Notes', 'Comments', 'Observations']) || null,
            external_source: externalRef ? EXTERNAL_SOURCE : null,
            external_ref: externalRef || null,
            regulations: mapRegulationCodes(regText),
            open_leaks_at_survey: parseOptionalNumber(getField(row, ['Still Open Count'])),
            resurveyed_leaks_count: parseOptionalNumber(getField(row, ['Resurveyed Count'])),
            source_metadata: metadata,
            updated_at: nowIso,
            ...(authUid ? { created_by: authUid } : {}),
          });

          if (reason === 'Routine' || reason === 'Initial') {
            const prev = newestByFacility.get(fac.id);
            if (!prev || surveyDate > prev.date) {
              newestByFacility.set(fac.id, { facility: fac, date: surveyDate });
            }
          }
        }

        // Insert in chunks of 100
        for (let i = 0; i < toInsert.length; i += 100) {
          const chunk = toInsert.slice(i, i + 100);
          const { error: insErr } = await supabase.from('ldar_surveys').insert(chunk);
          if (insErr) throw insErr;
          imported += chunk.length;
        }

        // Roll forward facility LDAR schedule dates for newer surveys
        for (const { facility: fac, date } of newestByFacility.values()) {
          if (fac.ldar_last_survey_date && date <= fac.ldar_last_survey_date) continue;
          const freq = fac.ldar_survey_frequency || 'quarterly';
          const patch =
            freq === 'exempt'
              ? { ldar_last_survey_date: date }
              : {
                  ldar_last_survey_date: date,
                  ldar_next_survey_due: addDaysToIso(
                    date,
                    (LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly).dueDays,
                  ),
                  ldar_earliest_window_date: addDaysToIso(
                    date,
                    (LDAR_FREQUENCY_DAYS[freq] || LDAR_FREQUENCY_DAYS.quarterly).windowOpenDays,
                  ),
                };
          const { error: upErr } = await supabase.from('facilities').update(patch).eq('id', fac.id);
          if (!upErr) facilitiesUpdated++;
        }
      } else if (effectiveKind === 'leaks') {
        const existingLeaks = await fetchAllRows<{
          facility_id: string;
          leak_tag_id: string | null;
          external_source: string | null;
          external_ref: string | null;
        }>('ldar_leaks', 'facility_id, leak_tag_id, external_source, external_ref', accountId);

        const existingKeys = new Set(
          existingLeaks.map(l => `${l.facility_id}|${(l.leak_tag_id || '').toLowerCase()}`),
        );
        const existingRefs = new Set(
          existingLeaks.filter(l => l.external_ref).map(l => `${l.external_source}|${l.external_ref}`),
        );

        // Source survey number -> imported survey, so each leak links to the
        // survey that found it. Import the Surveys sheet first.
        const importedSurveys = await fetchAllRows<{
          id: string;
          external_ref: string | null;
          regulations: string[] | null;
        }>('ldar_surveys', 'id, external_ref, regulations', accountId);
        const surveyByRef = new Map(
          importedSurveys.filter(sv => sv.external_ref).map(sv => [sv.external_ref as string, sv]),
        );

        const toInsert: Record<string, unknown>[] = [];
        let autoTagSeq = 1;

        for (const row of activeSheet.rows) {
          const fac = resolveRowFacility(row);
          if (!fac) {
            skippedUnmatched++;
            continue;
          }

          const externalRef = getField(row, ['LeakTracker Leak Ref', 'Leak Ref', 'External Ref']);
          const externalSurveyRef = getField(row, ['LeakTracker Survey Ref', 'Survey Ref']);
          const linkedSurvey = externalSurveyRef ? surveyByRef.get(externalSurveyRef) : undefined;

          const rawTag =
            getField(row, ['Leak Tag ID', 'Leak Tag', 'Tag ID', 'Leak ID', 'Tag #', 'Tag Number', 'ID']) ||
            `LTP-${Date.now().toString().slice(-4)}-${autoTagSeq++}`;
          const dedupeKey = `${fac.id}|${rawTag.toLowerCase()}`;
          const refKey = externalRef ? `${EXTERNAL_SOURCE}|${externalRef}` : '';
          if (refKey ? existingRefs.has(refKey) : existingKeys.has(dedupeKey)) {
            skippedDuplicates++;
            continue;
          }
          if (refKey) existingRefs.add(refKey);
          existingKeys.add(dedupeKey);

          const detectedAt =
            parseIsoDate(getField(row, ['Detected Date', 'Date Found', 'Discovery Date', 'Detected At', 'Found Date', 'Survey Date'])) ||
            todayIso;
          const firstAttemptDate = parseIsoDate(getField(row, ['First Attempt Date', 'FAAR Date', '1st Attempt']));
          const repairedDate = parseIsoDate(getField(row, ['Repaired Date', 'Repair Date', 'Final Repair Date']));
          const confirmedDate = parseIsoDate(getField(row, ['Confirmed Date', 'Re-Monitor Date', 'Verification Date', 'Closed Date']));
          const dorReason = getField(row, ['DOR Reason', 'Delay Reason', 'DOR Code']);
          const plannedShutdown =
            parseIsoDate(getField(row, ['Planned Shutdown', 'FSD Date', 'Shutdown Date'])) ||
            fac.ldar_planned_shutdown_date ||
            null;

          const status = mapLeakStatus(
            getField(row, ['Status', 'Leak Status', 'Lifecycle Stage']),
            confirmedDate,
            repairedDate,
            firstAttemptDate,
            dorReason,
          );
          const regs =
            linkedSurvey?.regulations && linkedSurvey.regulations.length > 0
              ? linkedSurvey.regulations
              : fac.ldar_applicable_regulations && fac.ldar_applicable_regulations.length > 0
                ? fac.ldar_applicable_regulations
                : ['EPA NSPS OOOOb'];
          const delayFlag = getField(row, ['Delay Of Repair']).toLowerCase().startsWith('y');
          const onDelay = !!dorReason || delayFlag;
          // Due dates the source system recorded win over recomputed ones.
          const srcFaarDue = parseIsoDate(getField(row, ['First Attempt Due']));
          const srcRepairDue = parseIsoDate(getField(row, ['Final Repair Due']));
          const srcConfirmDue = parseIsoDate(getField(row, ['Confirmation Due']));
          const dorOnDelayAt = parseDateTime(getField(row, ['DOR Date On Delay', 'Date On Delay']));
          const dorRepairDue = parseIsoDate(getField(row, ['DOR Repair Due']));
          const leakMetadata: Record<string, unknown> = {};
          for (const [key, header] of [
            ['facility_type', 'Facility Type'],
            ['region', 'Region'],
            ['dor_authorization_note', 'DOR Authorization Note'],
            ['source_status', 'Status'],
          ] as const) {
            const v = getField(row, [header]);
            if (v) leakMetadata[key] = v;
          }

          const deadlines = calculateStrictestLeakDeadlines({
            detectedAt,
            applicableRegulations: regs,
            firstAttemptDate,
            repairedDate,
            dorApproved: status === 'dor_approved',
            plannedShutdownDate: plannedShutdown,
          });

          const componentType = getField(row, ['Component Type', 'Component', 'Component Category']) || 'Valve';
          const flowVal = parseOptionalNumber(getField(row, ['Flow Rate', 'Leak Rate', 'Screening Value', 'PPM', 'SCFH']));
          const rawUnit = getField(row, ['Flow Unit', 'Rate Unit', 'Unit']).toLowerCase();
          const flowUnit: 'scfh' | 'ppm' | 'g/hr' | 'scfm' | 'slpm' =
            rawUnit.includes('ppm')
              ? 'ppm'
              : rawUnit.includes('g/hr')
                ? 'g/hr'
                : rawUnit.includes('scfm')
                  ? 'scfm'
                  : rawUnit.includes('slpm')
                    ? 'slpm'
                    : 'scfh';

          const emissions = estimateLeakEmissions({
            componentType,
            flowRateValue: flowVal,
            flowRateUnit: flowUnit,
          });

          toInsert.push({
            account_id: accountId,
            facility_id: fac.id,
            leak_tag_id: rawTag,
            sub_facility_name: getField(row, ['Sub-Facility', 'Sub Facility', 'Area']) || null,
            equipment_unit: getField(row, ['Equipment Unit', 'Equipment', 'Process Unit', 'Unit ID']) || null,
            component_type: componentType,
            component_subtype: getField(row, ['Component Subtype', 'Subtype']) || null,
            component_size: getField(row, ['Component Size', 'Size']) || null,
            gas_stream_type: getField(row, ['Gas Stream', 'Service', 'Stream']) || (externalRef ? null : 'Sales Gas'),
            detection_method: mapSurveyMethod(getField(row, ['Detection Method', 'Method'])),
            detected_at: detectedAt,
            detected_by: getField(row, ['Detected By', 'Inspector', 'Technician']) || null,
            flow_rate_value: flowVal,
            flow_rate_unit: flowUnit,
            estimated_co2e_mt_yr: emissions.mtCo2ePerYear,
            location_description: getField(row, ['Location Description', 'Location', 'Description']) || null,
            latitude: parseOptionalNumber(getField(row, ['Latitude', 'Lat'])),
            longitude: parseOptionalNumber(getField(row, ['Longitude', 'Lon', 'Lng'])),
            status,
            applicable_regulations: regs,
            faar_due_date: srcFaarDue || deadlines.faarDueDate,
            final_repair_due_date: srcRepairDue || deadlines.finalRepairDueDate,
            confirmation_due_date: srcConfirmDue || deadlines.confirmationDueDate,
            survey_id: linkedSurvey?.id ?? null,
            external_source: externalRef ? EXTERNAL_SOURCE : null,
            external_ref: externalRef || null,
            external_survey_ref: externalSurveyRef || null,
            original_tag: getField(row, ['LDAR Tag (original)', 'LDAR Tag']) || null,
            repaired_by: getField(row, ['Repaired By']) || null,
            confirmed_by: getField(row, ['Confirmed By']) || null,
            confirmation_method: getField(row, ['Confirmation Method']) || null,
            source_metadata: leakMetadata,
            first_attempt_date: firstAttemptDate,
            repaired_date: repairedDate,
            repair_method: getField(row, ['Repair Method', 'Repair Action']) || null,
            repair_attempts: [],
            confirmed_date: confirmedDate,
            confirmation_passed: status === 'repaired' ? true : null,
            dor_status:
              status === 'dor_approved' || (onDelay && status === 'repaired')
                ? 'approved'
                : status === 'dor_pending'
                  ? 'pending'
                  : 'none',
            dor_requested_at: onDelay ? dorOnDelayAt : null,
            dor_reviewed_by: onDelay ? getField(row, ['DOR Authorized By']) || null : null,
            dor_reason_code: dorReason || null,
            dor_justification: getField(row, ['DOR Justification', 'Justification']) || null,
            dor_planned_shutdown_date: plannedShutdown,
            dor_extended_due_date: dorRepairDue || (status === 'dor_approved' ? deadlines.dorExtendedDueDate : null),
            notes: getField(row, ['Notes', 'Comments']) || null,
            updated_at: nowIso,
            ...(authUid ? { created_by: authUid } : {}),
          });
        }

        for (let i = 0; i < toInsert.length; i += 100) {
          const chunk = toInsert.slice(i, i + 100);
          const { error: insErr } = await supabase.from('ldar_leaks').insert(chunk);
          if (insErr) throw insErr;
          imported += chunk.length;
        }
      } else {
        // Equipment & Certifications
        const { data: existingEq } = await supabase
          .from('ldar_equipment_certifications')
          .select('name, serial_number')
          .eq('account_id', accountId);

        const existingKeys = new Set(
          (existingEq || []).map(
            e => `${(e.name || '').toLowerCase()}|${(e.serial_number || '').toLowerCase()}`,
          ),
        );

        const toInsert: Record<string, unknown>[] = [];
        for (const row of activeSheet.rows) {
          const name = getField(row, ['Equipment Name', 'Name', 'Instrument', 'Camera', 'Certification', 'Model']);
          if (!name) continue;
          const serial = getField(row, ['Serial Number', 'Serial', 'Serial #', 'Asset ID']);
          const key = `${name.toLowerCase()}|${serial.toLowerCase()}`;
          if (existingKeys.has(key)) {
            skippedDuplicates++;
            continue;
          }
          existingKeys.add(key);

          const expDate = parseIsoDate(getField(row, ['Expiration Date', 'Expires', 'Next Calibration', 'Cal Due']));
          const certDate = parseIsoDate(getField(row, ['Certification Date', 'Calibration Date', 'Last Cal']));
          const status = expDate && expDate < todayIso ? 'expired' : 'active';

          toInsert.push({
            account_id: accountId,
            item_category: mapEquipCategory(getField(row, ['Category', 'Type', 'Equipment Type']) || name),
            name,
            model: getField(row, ['Model', 'Camera Model']) || null,
            serial_number: serial || null,
            assigned_to: getField(row, ['Assigned To', 'Operator', 'Inspector', 'Owner']) || null,
            certification_date: certDate,
            expiration_date: expDate,
            status,
            notes: getField(row, ['Notes', 'Comments']) || null,
            updated_at: nowIso,
            ...(authUid ? { created_by: authUid } : {}),
          });
        }

        for (let i = 0; i < toInsert.length; i += 100) {
          const chunk = toInsert.slice(i, i + 100);
          const { error: insErr } = await supabase.from('ldar_equipment_certifications').insert(chunk);
          if (insErr) throw insErr;
          imported += chunk.length;
        }
      }

      setResultSummary({
        imported,
        skippedDuplicates,
        skippedUnmatched,
        facilitiesUpdated,
        facilitiesCreated,
        kind: effectiveKind,
      });
      if (imported > 0) {
        onImported();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setImporting(false);
    }
  };

  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 shadow-sm';

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Import from LeakTracker Pro"
        className="fixed inset-0 z-[1000015] flex items-center justify-center p-0 sm:p-4 bg-slate-950/75 backdrop-blur-md"
        onClick={() => {
          if (!importing) onClose();
        }}
      >
        <div
          className={`relative w-full max-w-3xl h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
            darkMode
              ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
              : 'bg-slate-50 border-slate-200/90 text-slate-900'
          }`}
          onClick={e => e.stopPropagation()}
        >
          {/* Header */}
          <div
            className={`px-5 py-3.5 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3.5 border-b flex items-center justify-between gap-3 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Upload className="w-4 h-4 text-teal-500 shrink-0" />
                <h2 className="text-base font-bold tracking-tight">
                  Import from LeakTracker Pro (.xlsx / .csv)
                </h2>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Upload Survey Master, Leak Master, Equipment Log, or Master Log exports — auto-matches facilities &amp; skips duplicates
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              aria-label="Close importer"
              data-no-tooltip="true"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-4">
            {/* Quick LeakTracker Pro Export Guide */}
            <div
              className={`rounded-xl border px-4 py-3 text-xs space-y-1 ${
                darkMode
                  ? 'bg-teal-950/20 border-teal-500/25 text-teal-200'
                  : 'bg-teal-50/70 border-teal-200 text-teal-900'
              }`}
            >
              <div className="font-semibold">Where to export in LeakTracker Pro:</div>
              <p className="opacity-90 leading-relaxed">
                Open <strong>Reports → General Reports</strong> in LeakTracker Pro and download{' '}
                <strong>Survey Master</strong>, <strong>Leak Master</strong>, and{' '}
                <strong>Equipment Log</strong> as <strong>Excel (.xlsx)</strong> or <strong>CSV</strong>.
              </p>
            </div>

            {error && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-300 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {resultSummary && (
              <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs space-y-1">
                <div className="font-bold flex items-center gap-1.5 text-sm">
                  <CheckCircle2 className="w-4 h-4" />
                  Imported {resultSummary.imported} {resultSummary.kind} record{resultSummary.imported === 1 ? '' : 's'}
                </div>
                <div className="opacity-90">
                  {resultSummary.skippedDuplicates > 0 && `${resultSummary.skippedDuplicates} already existed (skipped) · `}
                  {resultSummary.skippedUnmatched > 0 && `${resultSummary.skippedUnmatched} unmatched facility rows skipped · `}
                  {resultSummary.facilitiesUpdated > 0 &&
                    (resultSummary.kind === 'facilities'
                      ? `${resultSummary.facilitiesUpdated} existing facilities updated · `
                      : `${resultSummary.facilitiesUpdated} facility schedules rolled forward`)}
                  {resultSummary.facilitiesCreated > 0 && `${resultSummary.facilitiesCreated} facilities created`}
                </div>
              </div>
            )}

            {/* File Dropzone */}
            <section className={cardClass}>
              <label
                className={`flex flex-col items-center justify-center gap-2 py-7 px-4 rounded-xl border-2 border-dashed cursor-pointer transition-colors text-center ${
                  darkMode
                    ? 'border-white/[0.14] hover:border-teal-500/60 hover:bg-white/[0.02]'
                    : 'border-slate-300 hover:border-teal-500 hover:bg-slate-50/60'
                }`}
              >
                <FileSpreadsheet className="w-7 h-7 text-teal-500" />
                <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {fileName ? `Loaded: ${fileName}` : 'Choose a LeakTracker Pro Excel (.xlsx) or CSV file'}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Supports .xlsx, .xlsm, .xls, and .csv exports
                </div>
                <input
                  type="file"
                  accept=".xlsx,.xlsm,.xls,.csv"
                  className="hidden"
                  onChange={e => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleFileSelected(f);
                  }}
                />
              </label>
            </section>

            {activeSheet && (
              <section className={`${cardClass} space-y-4`}>
                {/* Sheet selector (for multi-tab workbooks) */}
                {sheets.length > 1 && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">Worksheet:</span>
                    {sheets.map((s, idx) => (
                      <button
                        key={s.sheetName}
                        type="button"
                        onClick={() => {
                          setSelectedSheetIdx(idx);
                          setKindOverride(null);
                          setResultSummary(null);
                        }}
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors ${
                          idx === selectedSheetIdx
                            ? 'bg-teal-600 text-white border-teal-600'
                            : darkMode
                              ? 'bg-[#182234] border-white/[0.1] text-slate-300 hover:border-white/[0.25]'
                              : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {s.sheetName} ({s.rows.length})
                      </button>
                    ))}
                  </div>
                )}

                {/* Dataset type selector */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                    Import into Survey-Route table:
                  </div>
                  <div
                    className={`inline-flex rounded-lg p-1 border ${
                      darkMode ? 'bg-[#182234] border-white/[0.08]' : 'bg-slate-100 border-slate-200/80'
                    }`}
                  >
                    {(
                      [
                        { id: 'facilities', label: 'Facilities', icon: Building2 },
                        { id: 'surveys', label: 'LDAR Surveys', icon: Wind },
                        { id: 'leaks', label: 'LDAR Leaks', icon: Flame },
                        { id: 'equipment', label: 'Cameras & Certs', icon: ShieldCheck },
                      ] as const
                    ).map(opt => {
                      const Icon = opt.icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setKindOverride(opt.id)}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                            effectiveKind === opt.id
                              ? 'bg-teal-600 text-white shadow-sm'
                              : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          <Icon className="w-3.5 h-3.5" />
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Match summary stats */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  <div
                    className={`p-3 rounded-lg border ${
                      darkMode ? 'bg-[#182234]/60 border-white/[0.08]' : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">Rows Found</div>
                    <div className="text-lg font-bold">{activeSheet.rows.length}</div>
                  </div>
                  <div
                    className={`p-3 rounded-lg border ${
                      darkMode ? 'bg-[#182234]/60 border-white/[0.08]' : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">Ready to Import</div>
                    <div className="text-lg font-bold text-teal-600 dark:text-teal-400">
                      {matchPreview.matchedRows}
                    </div>
                  </div>
                  {effectiveKind !== 'equipment' && (
                    <div
                      className={`p-3 rounded-lg border ${
                        darkMode ? 'bg-[#182234]/60 border-white/[0.08]' : 'bg-slate-50 border-slate-200'
                      }`}
                    >
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Unmatched Sites</div>
                      <div
                        className={`text-lg font-bold ${
                          matchPreview.unmatchedNames.length > 0 ? 'text-amber-500' : 'text-emerald-500'
                        }`}
                      >
                        {matchPreview.unmatchedNames.length}
                      </div>
                    </div>
                  )}
                </div>

                {effectiveKind === 'facilities' && (
                  <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={createMissingFacilities}
                      onChange={e => setCreateMissingFacilities(e.target.checked)}
                    />
                    <span>
                      Create unmatched facilities that have LDAR surveys or leaks. Deactivated ones are created as
                      sold so they stay off routes. Facilities with no history are always skipped. Import this sheet
                      first, then Surveys, then Leaks.
                    </span>
                  </label>
                )}

                {/* Manual mapping for unmatched facility names */}
                {effectiveKind !== 'equipment' && matchPreview.unmatchedNames.length > 0 && (
                  <div className="space-y-2 pt-1">
                    <div className="text-xs font-semibold text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Map unmatched LeakTracker Pro site names (or leave blank to skip):
                    </div>
                    <div className="max-h-44 overflow-y-auto space-y-2 pr-1">
                      {matchPreview.unmatchedNames.map(rawName => (
                        <div key={rawName} className="flex items-center gap-2 text-xs">
                          <span className="flex-1 truncate font-medium text-slate-700 dark:text-slate-200">
                            {rawName}
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <select
                            value={manualFacilityMap[rawName] || ''}
                            onChange={e =>
                              setManualFacilityMap(prev => ({ ...prev, [rawName]: e.target.value }))
                            }
                            className={`w-56 px-2.5 py-1.5 rounded-lg border text-xs ${
                              darkMode
                                ? 'bg-[#182234] border-white/[0.12] text-slate-100'
                                : 'bg-white border-slate-300 text-slate-900'
                            }`}
                          >
                            <option value="">— Skip this site —</option>
                            {[...facilities]
                              .sort((a, b) => a.name.localeCompare(b.name))
                              .map(f => (
                                <option key={f.id} value={f.id}>
                                  {f.name}
                                  {f.status === 'sold' ? ' (sold)' : ''}
                                </option>
                              ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}
          </div>

          {/* Footer */}
          <div
            className={`px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pb-3.5 border-t flex items-center justify-between gap-2 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-white/[0.12] text-xs font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05] transition-colors"
            >
              Close
            </button>
            <button
              type="button"
              disabled={
                importing ||
                !activeSheet ||
                (matchPreview.matchedRows === 0 && !(effectiveKind === 'facilities' && createMissingFacilities))
              }
              onClick={() => void handleRunImport()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
            >
              {importing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              {importing
                ? 'Importing...'
                : `Import ${matchPreview.matchedRows} ${
                    effectiveKind === 'facilities'
                      ? 'Facility'
                      : effectiveKind === 'surveys'
                      ? 'Survey'
                      : effectiveKind === 'leaks'
                        ? 'Leak'
                        : 'Equipment'
                  } Row${matchPreview.matchedRows === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
