import { useState, useMemo, useEffect, useRef } from 'react';
import * as XLSX from 'xlsx';
import {
  X,
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ArrowRight,
  ChevronDown,
  Wind,
  Flame,
  ShieldCheck,
  RefreshCw,
  Building2,
  MapPin,
  Save,
  Search,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import {
  supabase,
  type Facility,
  type LDARSurveyMethod,
  type LDARSurveyReason,
  type LDARSurveyFrequency,
  type LDARLeakStatus,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { toUSStateCode, getUSStateName } from '../utils/usStates';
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
const EXTERNAL_SOURCE = 'Legacy LDAR Import';

// Same placeholder owner FacilitiesManager uses when it creates facilities.
const DEMO_USER_ID = '00000000-0000-0000-0000-000000000001';

/** A saved "external LDAR site -> Survey Route pad" match. */
interface ExternalFacilityLink {
  external_name: string;
  external_sub_facility: string;
  external_id: string | null;
  facility_id: string | null;
  match_method: 'auto' | 'guess' | 'manual' | 'created' | 'skipped' | 'unmatched';
  latitude: number | null;
  longitude: number | null;
  updated_at: string | null;
}

/** How a site name was matched: chosen here, remembered from before,
 *  external / Camino id, exact name, partial-name guess, or not at all. */
type MatchHow = 'manual' | 'saved' | 'unloaded' | 'id' | 'exact' | 'guess' | 'none' | 'skip' | 'create' | 'wrong';

interface Resolution {
  facility: Facility | null;
  how: MatchHow;
  savedMethod?: ExternalFacilityLink['match_method'];
  /** 'unloaded': the saved match points at a pad this dialog was not given.
   *  Its rows are held back (never guessed elsewhere or re-created). */
  savedFacilityId?: string;
}

interface MatchEntry {
  name: string;
  rows: number;
  history: number;
  lat: number | null;
  lng: number | null;
  resolution: Resolution;
  nearest: { facility: Facility; meters: number } | null;
  /** The sheet rows carry coordinates (needed to create a pad). */
  rowCoords: boolean;
  /** Two-letter state from the sheet's State column ('' when blank or unknown). */
  state: string;
}

// Values the per-site dropdown uses besides a facility id.
const SKIP_SITE = '__skip__';
const CREATE_SITE = '__create__';
// Forget the saved match for a site and go back to automatic matching.
const CLEAR_SITE = '__clear__';
// The shown match was marked incorrect and no other pad is picked yet. The
// site is held back (nothing imported, no pad created) and is saved as
// "don't import" until a pad is chosen, so the wrong match cannot come back.
const WRONG_SITE = '__wrong__';
// Nearest-pad suggestions farther than this are not offered.
const SUGGEST_RADIUS_M = 2000;
// "Use nearest pad" bulk action only takes suggestions this close.
const AUTO_NEAREST_M = 500;

/** Pads a site moved off, with the external ids of the records that left. */
type LeftPads = Map<string, Set<string>>;

function addLeft(map: LeftPads, padId: string, externalId: string | null) {
  const ids = map.get(padId) ?? new Set<string>();
  if (externalId) ids.add(String(externalId));
  map.set(padId, ids);
}

function mergeLeft(into: LeftPads, from: LeftPads) {
  for (const [pad, ids] of from) for (const id of ids.size ? ids : [null]) addLeft(into, pad, id);
}

const FREQ_RANK: Record<string, number> = {
  weekly: 1,
  monthly: 2,
  bi_monthly: 3,
  quarterly: 4,
  semi_annual: 5,
  annual: 6,
};

function linkMethodFor(res: Resolution): ExternalFacilityLink['match_method'] {
  switch (res.how) {
    case 'manual':
      return 'manual';
    case 'create':
      return 'created';
    case 'saved':
    case 'unloaded':
      return res.savedMethod || 'auto';
    case 'id':
    case 'exact':
      return 'auto';
    case 'guess':
      return 'guess';
    case 'skip':
      return 'skipped';
    default:
      return 'unmatched';
  }
}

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

/** Identity of an imported site name in saved matches: case and extra
 *  spaces ignored, punctuation kept ("Federal 1-12H" and "Federal 11-2H"
 *  stay two sites). Same as ldar_site_key() in the database. */
export function siteKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[ \t\n\r\f\v]+/g, ' ')
    .replace(/^ | $/g, '');
}

function normalizeFacilityKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

/** Exact-header lookup only (no partial match), for columns whose names
 *  overlap others, like "Sub-Facility Name" vs "Sub-Facility Type". */
function getExactField(row: Record<string, unknown>, candidates: string[]): string {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    const normCand = normalizeHeader(cand);
    const key = keys.find(k => normalizeHeader(k) === normCand);
    if (key === undefined) continue;
    const val = row[key];
    if (val !== null && val !== undefined && String(val).trim() !== '') return String(val).trim();
  }
  return '';
}

function rowFacilityName(row: Record<string, unknown>): string {
  return getField(row, ['Facility Name', 'Facility', 'Site Name', 'Site', 'Location Name']);
}

function rowSubFacility(row: Record<string, unknown>): string {
  return getExactField(row, ['Sub-Facility Name', 'Sub-Facility', 'Sub Facility']);
}

/** Metres between two lat/lng points. */
function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function formatDistance(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1609.34).toFixed(1)} mi`;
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

function getExternalFacilityId(row: Record<string, unknown>): string {
  const keys = Object.keys(row);
  const key = keys.find(k => {
    const nh = normalizeHeader(k);
    return /^.+\s+facility id$/.test(nh) && !/^(state|camino)\b/.test(nh);
  });
  if (key === undefined) return '';
  const val = row[key];
  return val !== null && val !== undefined && String(val).trim() !== '' ? String(val).trim() : '';
}

export function parseIsoDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const str = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  if (!str) return null;

  // Handle Excel numeric serial dates whether passed as a raw number OR stringified via getField().
  const serialCandidate =
    typeof raw === 'number'
      ? raw
      : /^\d{5}(?:\.\d+)?$/.test(str)
        ? Number(str)
        : NaN;
  if (Number.isFinite(serialCandidate) && serialCandidate > 20000 && serialCandidate < 80000) {
    const parsed = XLSX.SSF.parse_date_code(serialCandidate);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }

  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }
  const usMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (usMatch) {
    const yr = usMatch[3].length === 2 ? `20${usMatch[3]}` : usMatch[3];
    return `${yr}-${usMatch[1].padStart(2, '0')}-${usMatch[2].padStart(2, '0')}`;
  }
  // Reject bare numeric strings so Safari/WebKit doesn't parse "45427" as Year +045427.
  if (/^\d+(?:\.\d+)?$/.test(str)) return null;
  const d = new Date(str);
  if (!Number.isNaN(d.getTime()) && d.getFullYear() >= 1900 && d.getFullYear() <= 2150) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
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

/**
 * Parses timestamps ("12/8/2017 9:30:00 AM", ISO, Excel serial date+time "45427.39583",
 * Excel time fraction "0.39583", or time-only "9:30 AM" / "14:15" anchored to `anchorIsoDate`).
 */
export function parseDateTime(raw: unknown, anchorIsoDate?: string | null): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  const str = String(raw).trim();
  if (!str) return null;

  // 1. Excel serial datetime (e.g. 45427.395833) or Excel time-only fraction (0 <= n < 1)
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num) && num > 20000 && num < 80000) {
      const parsed = XLSX.SSF.parse_date_code(num);
      if (parsed && parsed.y && parsed.m && parsed.d) {
        const d = new Date(
          parsed.y,
          parsed.m - 1,
          parsed.d,
          parsed.H || 0,
          parsed.M || 0,
          Math.floor(parsed.S || 0),
        );
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      }
    }
    if (Number.isFinite(num) && num >= 0 && num < 1 && anchorIsoDate) {
      const dm = anchorIsoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (dm) {
        const totalSeconds = Math.round(num * 86_400);
        const hr = Math.floor(totalSeconds / 3600) % 24;
        const min = Math.floor((totalSeconds % 3600) / 60);
        const sec = totalSeconds % 60;
        const d = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), hr, min, sec);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      }
    }
    return null;
  }

  // 2. US date + time ("12/8/2017 9:30:00 AM")
  const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (m) {
    const yr = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    let hr = Number(m[4]);
    const ampm = (m[7] || '').toUpperCase();
    if (ampm === 'PM' && hr < 12) hr += 12;
    if (ampm === 'AM' && hr === 12) hr = 0;
    const d = new Date(yr, Number(m[1]) - 1, Number(m[2]), hr, Number(m[5]), Number(m[6] || 0));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // 3. Time-only string ("9:30 AM", "09:30:00", "14:15") combined with anchorIsoDate
  const tm = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (tm && anchorIsoDate) {
    const dm = anchorIsoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (dm) {
      let hr = Number(tm[1]);
      const ampm = (tm[4] || '').toUpperCase();
      if (ampm === 'PM' && hr < 12) hr += 12;
      if (ampm === 'AM' && hr === 12) hr = 0;
      const d = new Date(
        Number(dm[1]),
        Number(dm[2]) - 1,
        Number(dm[3]),
        hr,
        Number(tm[2]),
        Number(tm[3] || 0),
      );
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
  }

  const d = new Date(str);
  return !Number.isNaN(d.getTime()) && d.getFullYear() >= 1900 && d.getFullYear() <= 2150
    ? d.toISOString()
    : null;
}

/** Map imported regulation text ("OOOOa, OOOOb Well Site ... (Quarterly OGI)")
 *  onto Survey Route's regulation codes. Unknown programs are dropped here
 *  but kept verbatim in source metadata / the regulation schedule. */
function mapRegulationCodes(raw: string): string[] {
  const out = new Set<string>();
  const v = raw.toLowerCase();
  if (/ooooa|quad\s*oa/.test(v)) out.add('EPA NSPS OOOOa');
  if (/oooob|quad\s*ob/.test(v)) out.add('EPA NSPS OOOOb');
  if (/ooooc|quad\s*oc/.test(v)) out.add('EPA EG OOOOc');
  if (/\boooo\b|quad\s*o\b/.test(v)) out.add('EPA NSPS OOOO');
  if (/appendix\s*k/.test(v)) out.add('EPA Appendix K');
  if (/subpart\s*w|98\s*subpart\s*w/.test(v)) out.add('EPA Subpart W');
  if (/252\s*:\s*100|odeq|oklahoma\s+deq/.test(v)) out.add('OK OAC 252:100');
  if (/reg(?:ulation)?\s*7|cdphe|colorado/.test(v)) out.add('CO Reg 7');
  if (/20\.2\.50|part\s*50|nmed/.test(v)) out.add('NM NMED Part 50');
  if (/19\.15\.27|rule\s*27|emnrd|\bocd\b/.test(v)) out.add('NM OCD Rule 27');
  if (/30\s*tac\s*115|chapter\s*115|tceq/.test(v)) out.add('TX 30 TAC 115');
  if (/wdeq|wyoming|chapter\s*6/.test(v)) out.add('WY Chapter 6');
  if (/gp-?5/.test(v)) out.add('PA GP-5 / GP-5A');
  if (/r307-?509|utah/.test(v)) out.add('UT R307-509');
  return Array.from(out);
}

/** Survey cadence from imported regulation text. The OGI program sets
 *  the schedule when there is one; plain OOOOa is semi-annual. Keep this
 *  in step with the post-import SQL helper script. */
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
      .order('id', { ascending: true })
      .range(from, from + page - 1);
    if (error) throw error;
    out.push(...((data || []) as T[]));
    if (!data || data.length < page) break;
  }
  return out;
}

/** How long a step's success stays up before the next step opens. */
const AUTO_ADVANCE_MS = 2800;

/** Why this sheet cannot go into that table, or null when it can. Stops a
 *  Surveys sheet being read as leaks (every row would become a leak). */
function sheetKindProblem(sheet: ParsedSheet, kind: ImportDatasetKind): string | null {
  const h = sheet.headers.map(normalizeHeader);
  const has = (...needles: string[]) => h.some(x => needles.some(n => x.includes(n)));
  const label = `"${sheet.sheetName}"`;
  if (kind === 'leaks' && !has('leak tag', 'leak ref', 'tag id', 'leak id', 'component type')) {
    return `${label} has no leak columns (Leak Tag ID, Leak Ref, Component Type), so it can't be imported as leaks. Pick the Leaks worksheet.`;
  }
  if (kind === 'surveys' && has('leak tag', 'leak ref')) {
    return `${label} is a leaks sheet, so it can't be imported as surveys. Pick the Surveys worksheet.`;
  }
  if (kind === 'surveys' && !(h.includes('survey date') || has('inspection date', 'survey ref'))) {
    return `${label} has no survey date column, so it can't be imported as surveys.`;
  }
  if (kind === 'facilities' && (h.includes('survey date') || has('leak tag', 'leak ref', 'survey ref'))) {
    return `${label} lists surveys or leaks, not facilities. Pick the Facilities worksheet.`;
  }
  return null;
}

function detectSheetKind(sheetName: string, headers: string[]): ImportDatasetKind | 'unknown' {
  const normName = normalizeHeader(sheetName);
  const normHeaders = headers.map(normalizeHeader);
  const joined = normHeaders.join(' | ');

  // A Leaks or Surveys sheet may carry the external facility id as a
  // plain column, so the row-level columns are checked first. "Survey
  // Date" is matched whole: the Facilities sheet has First / Last Survey Date.
  const rowLevel = normHeaders.some(
    h => h === 'survey date' || h.includes('leak tag') || h.includes('leak ref') || h.includes('survey ref'),
  );
  if (
    (!rowLevel &&
      normHeaders.some(h => (/^.+\s+facility id$/.test(h) && !/^(state|camino)\b/.test(h)) || h === 'startup date' || h === 'regulation 1')) ||
    (normName.includes('facilit') && !rowLevel)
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
  // Facility master only: create imported facilities with history that
  // don't exist in Survey Route yet (retired ones are created as sold).
  const [createMissingFacilities, setCreateMissingFacilities] = useState(false);
  // With the box above: also create pads for unmatched sites that have no
  // surveys or leaks yet, and which states ('' = no state on the sheet) to
  // leave out.
  const [createWithoutHistory, setCreateWithoutHistory] = useState(false);
  const [createStatesOff, setCreateStatesOff] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [resultSummary, setResultSummary] = useState<{
    imported: number;
    skippedDuplicates: number;
    skippedUnmatched: number;
    facilitiesUpdated: number;
    facilitiesCreated: number;
    rowsMoved: number;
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

  // Build lookup maps for matching imported facility names -> Survey-Route Facility
  const facilityLookups = useMemo(() => {
    const bySiteKey = new Map<string, Facility>();
    const nameCandidates = new Map<string, Facility[]>();
    const idCandidates = new Map<string, Facility[]>();
    // Sold facilities are included: historical surveys and leaks belong to
    // them too. Active facilities win when two share a name.
    const ordered = [...facilities].sort((a, b) => (a.status === 'sold' ? 0 : 1) - (b.status === 'sold' ? 0 : 1));
    const addId = (key: string, f: Facility) => {
      const arr = idCandidates.get(key) ?? [];
      if (!arr.some(x => x.id === f.id)) arr.push(f);
      idCandidates.set(key, arr);
    };
    for (const f of ordered) {
      bySiteKey.set(siteKey(f.name), f);
      const nk = normalizeFacilityKey(f.name);
      nameCandidates.set(nk, [...(nameCandidates.get(nk) ?? []), f]);
      if (f.camino_facility_id) addId(normalizeFacilityKey(f.camino_facility_id), f);
      if (f.ldar_external_id) addId(normalizeFacilityKey(`ext${f.ldar_external_id}`), f);
    }
    // An id carried by more than one pad (e.g. left behind on a pad after a
    // site was re-matched) is ambiguous: one active pad wins over sold ones,
    // otherwise the id is not used for matching.
    const pickOne = (arr: Facility[]): Facility | null => {
      const active = arr.filter(f => f.status !== 'sold');
      if (arr.length === 1) return arr[0];
      return active.length === 1 ? active[0] : null;
    };
    const byIdCode = new Map<string, Facility>();
    for (const [key, arr] of idCandidates) {
      const f = pickOne(arr);
      if (f) byIdCode.set(key, f);
    }
    // Names that only differ in punctuation from another pad's name are
    // not matched loosely (they are often different wells).
    const byNormName = new Map<string, Facility>();
    for (const [key, arr] of nameCandidates) {
      const f = pickOne(arr);
      if (f) byNormName.set(key, f);
    }
    return { bySiteKey, byNormName, byIdCode };
  }, [facilities]);

  const facilityById = useMemo(() => new Map(facilities.map(f => [f.id, f])), [facilities]);
  const sortedFacilities = useMemo(
    () => [...facilities].sort((a, b) => a.name.localeCompare(b.name)),
    [facilities],
  );
  const [editingSite, setEditingSite] = useState<string | null>(null);

  // Saved site -> pad matches for this account (survive closing the dialog
  // and apply to every sheet: facilities, surveys and leaks).
  const [savedLinks, setSavedLinks] = useState<ExternalFacilityLink[]>([]);
  const [linksVersion, setLinksVersion] = useState(0);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [matchFilter, setMatchFilter] = useState('');
  const [matchView, setMatchView] = useState<'review' | 'matched' | 'wrong' | 'all'>('review');
  // The site list stays folded away while there is nothing to decide.
  const [matchesOpen, setMatchesOpen] = useState<boolean | null>(null);
  const [savingMatches, setSavingMatches] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  // True until the saved matches for this account are loaded (and while
  // they reload after a save), so nothing is imported against stale ones.
  const [linksLoading, setLinksLoading] = useState(true);
  // How much imported LDAR history the account already holds, for the steps.
  const [importedCounts, setImportedCounts] = useState<{ surveys: number; leaks: number } | null>(null);

  useEffect(() => {
    setSavedLinks([]);
  }, [accountId]);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    let cancelled = false;
    setLinksLoading(true);
    void (async () => {
      const out: ExternalFacilityLink[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error: linkErr } = await supabase
          .from('ldar_external_facility_links')
          .select('external_name, external_sub_facility, external_id, facility_id, match_method, latitude, longitude, updated_at')
          .eq('account_id', accountId)
          .eq('external_source', EXTERNAL_SOURCE)
          .order('external_name')
          .order('external_sub_facility')
          .range(from, from + 999);
        if (linkErr) {
          if (!cancelled) {
            setLinksError(linkErr.message);
            setLinksLoading(false);
          }
          return;
        }
        out.push(...((data || []) as ExternalFacilityLink[]));
        if (!data || data.length < 1000) break;
      }
      if (!cancelled) {
        setSavedLinks(out);
        setLinksError(null);
        setLinksLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, accountId, linksVersion]);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    let cancelled = false;
    void (async () => {
      const count = async (table: 'ldar_surveys' | 'ldar_leaks') => {
        const { count: n, error: cErr } = await supabase
          .from(table)
          .select('id', { count: 'exact', head: true })
          .eq('account_id', accountId)
          .eq('external_source', EXTERNAL_SOURCE);
        if (cErr) throw cErr;
        return n ?? 0;
      };
      try {
        const [surveys, leaks] = await Promise.all([count('ldar_surveys'), count('ldar_leaks')]);
        if (!cancelled) setImportedCounts({ surveys, leaks });
      } catch {
        // Unknown is fine: the steps then show no progress and block nothing.
        if (!cancelled) setImportedCounts(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, accountId, linksVersion]);

  // The workbook's Facilities, Surveys and Leaks sheets have to go in in
  // that order (surveys need their pad, leaks need their survey), so they
  // are offered as numbered steps when at least two of them are present.
  const steps = useMemo(() => {
    const order: Array<{ kind: 'facilities' | 'surveys' | 'leaks'; label: string }> = [
      { kind: 'facilities', label: 'Facilities' },
      { kind: 'surveys', label: 'Surveys' },
      { kind: 'leaks', label: 'Leaks' },
    ];
    const found = order
      .map(o => ({ ...o, sheetIdx: sheets.findIndex(sh => sh.kind === o.kind) }))
      .filter(o => o.sheetIdx >= 0);
    if (found.length < 2) return [];
    const padsLinked = savedLinks.some(l => l.facility_id);
    return found.map((o, i) => ({
      ...o,
      n: i + 1,
      rows: sheets[o.sheetIdx].rows.length,
      done:
        o.kind === 'facilities'
          ? padsLinked
          : o.kind === 'surveys'
            ? (importedCounts?.surveys ?? 0) > 0
            : (importedCounts?.leaks ?? 0) > 0,
      imported: o.kind === 'surveys' ? importedCounts?.surveys : o.kind === 'leaks' ? importedCounts?.leaks : undefined,
    }));
  }, [sheets, savedLinks, importedCounts]);
  const currentStep = steps.find(st => st.sheetIdx === selectedSheetIdx && !kindOverride) || null;
  // An earlier step that has not been imported yet.
  const blockedBy =
    currentStep && !linksLoading && importedCounts
      ? steps.find(st => st.n < currentStep.n && !st.done) || null
      : null;
  const nextStep = steps.find(st => !st.done) || null;
  // Sheets offered outside the steps. In a stepped workbook a sheet the
  // importer cannot read (a "Read me") is left out.
  const isExtraSheet = (sh: ParsedSheet, idx: number) =>
    !steps.some(st => st.sheetIdx === idx) && (steps.length === 0 || sh.kind !== 'unknown');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const goToStep = (sheetIdx: number) => {
    setSelectedSheetIdx(sheetIdx);
    setKindOverride(null);
    setError(null);
    bodyRef.current?.scrollTo({ top: 0 });
  };
  // After a step imports, its success shows over the dialog and the next
  // step opens by itself, so there is nothing to scroll to or hunt for.
  const followingStep = currentStep ? steps.find(st => st.n === currentStep.n + 1) || null : null;
  const followingSheetIdx = resultSummary && followingStep ? followingStep.sheetIdx : null;
  useEffect(() => {
    if (followingSheetIdx == null) return;
    const t = window.setTimeout(() => {
      setSelectedSheetIdx(followingSheetIdx);
      setKindOverride(null);
      setError(null);
      setResultSummary(null);
      bodyRef.current?.scrollTo({ top: 0 });
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(t);
  }, [followingSheetIdx]);

  // Opening a workbook lands on the first step still to do.
  const [autoPickedSheets, setAutoPickedSheets] = useState<ParsedSheet[] | null>(null);
  useEffect(() => {
    if (!steps.length || autoPickedSheets === sheets || linksLoading || !importedCounts) return;
    setAutoPickedSheets(sheets);
    const first = steps.find(st => !st.done);
    if (first) setSelectedSheetIdx(first.sheetIdx);
  }, [steps, sheets, autoPickedSheets, linksLoading, importedCounts]);

  // An external site name is the unit of matching: its sub-facility
  // records (CVS, flare...) always follow the site. One best saved link per
  // name, ranked like ldar_relink_external_history() ranks them:
  // "don't import" > manual > created > automatic > guess, site record first.
  const linkIndex = useMemo(() => {
    const byName = new Map<string, ExternalFacilityLink>();
    const rank: Record<string, number> = { manual: 4, created: 3, auto: 2, guess: 1 };
    const score = (l: ExternalFacilityLink) =>
      (l.match_method === 'skipped' && !l.external_sub_facility ? 100 : 0) +
      (l.facility_id ? 10 * (rank[l.match_method] ?? 1) : 0) +
      (l.external_sub_facility ? 0 : 1);
    for (const l of savedLinks) {
      const n = siteKey(l.external_name);
      const prev = byName.get(n);
      if (
        !prev ||
        score(l) > score(prev) ||
        (score(l) === score(prev) && (l.updated_at || '') > (prev.updated_at || ''))
      ) {
        byName.set(n, l);
      }
    }
    return { byName };
  }, [savedLinks]);

  /** Order: choice made in this dialog → saved "don't import" → saved
   *  manual / created / automatic match → external id → Camino id →
   *  exact name → saved guess → unique partial-name guess. */
  const resolveDetailed = (rawName: string, rawCode?: string, extFacilityId?: string): Resolution => {
    const manual = rawName ? manualFacilityMap[rawName] || '' : '';
    if (manual === SKIP_SITE) return { facility: null, how: 'skip' };
    if (manual === WRONG_SITE) return { facility: null, how: 'wrong' };
    if (
      manual === CREATE_SITE &&
      effectiveKind === 'facilities' &&
      linkIndex.byName.get(siteKey(rawName))?.match_method !== 'created'
    ) {
      return { facility: null, how: 'create' };
    }
    if (manual && manual !== CREATE_SITE && manual !== CLEAR_SITE) {
      // (WRONG_SITE returned above, so `manual` is a pad id here.)
      const f = facilityById.get(manual);
      if (f) return { facility: f, how: 'manual' };
    }
    const n = normalizeFacilityKey(rawName);
    const k = siteKey(rawName);
    const forget = manual === CLEAR_SITE;
    let savedGuess: Resolution | null = null;
    if (!forget) {
      if (linkIndex.byName.get(k)?.match_method === 'skipped') return { facility: null, how: 'skip' };
      const l = linkIndex.byName.get(k);
      if (l?.facility_id) {
        const f = facilityById.get(l.facility_id);
        if (!f) {
          return { facility: null, how: 'unloaded', savedMethod: l.match_method, savedFacilityId: l.facility_id };
        }
        if (l.match_method === 'guess' || l.match_method === 'unmatched') {
          savedGuess = { facility: f, how: 'saved', savedMethod: 'guess' };
        } else {
          return { facility: f, how: 'saved', savedMethod: l.match_method };
        }
      }
    }
    if (extFacilityId) {
      const byExt = facilityLookups.byIdCode.get(`ext${normalizeFacilityKey(extFacilityId)}`);
      if (byExt) return { facility: byExt, how: 'id' };
    }
    const normCode = rawCode ? normalizeFacilityKey(rawCode) : '';
    if (normCode && facilityLookups.byIdCode.has(normCode)) {
      return { facility: facilityLookups.byIdCode.get(normCode) || null, how: 'id' };
    }
    if (!n) return savedGuess ?? { facility: null, how: 'none' };
    const sameName = facilityLookups.bySiteKey.get(k) || facilityLookups.byNormName.get(n);
    if (sameName) return { facility: sameName, how: 'exact' };
    if (savedGuess) return savedGuess;
    // Partial contains match when unique — shown as a guess to confirm.
    const partials = facilities.filter(
      f => normalizeFacilityKey(f.name).includes(n) || n.includes(normalizeFacilityKey(f.name)),
    );
    return partials.length === 1 ? { facility: partials[0], how: 'guess' } : { facility: null, how: 'none' };
  };

  /** Resolve one sheet row on its own ids. The external numeric facility
   *  id is only ever compared against ldar_external_id, never Camino IDs. */
  const resolveRowOwn = (row: Record<string, unknown>): Resolution => {
    const extId = getExternalFacilityId(row);
    const rawCode = extId ? getField(row, ['Camino ID']) : getField(row, ['Facility ID', 'Site ID', 'External ID', 'Camino ID']);
    return resolveDetailed(rowFacilityName(row), rawCode, extId);
  };

  /** The create-unmatched box covers this unmatched site: it has history
   *  (or the no-history box is ticked) and its state is not left out. */
  const autoCreates = (e: { history: number; state: string }) =>
    createMissingFacilities && (e.history > 0 || createWithoutHistory) && !createStatesOff.includes(e.state);

  // One entry per site name on the sheet, with how it matched and the
  // nearest Survey Route pad as a suggestion. Every row of a site name (the
  // site record and its sub-facilities) goes to the same pad: the site's
  // own record decides, and an id match on any of its records counts.
  const matchPreview = useMemo(() => {
    const siteRes = new Map<string, Resolution>();
    if (!activeSheet || effectiveKind === 'equipment') {
      return { matchedRows: activeSheet?.rows.length || 0, entries: [] as MatchEntry[], createRows: 0, siteRes };
    }
    const rowsByKey = new Map<string, { displayName: string; rows: Record<string, unknown>[] }>();
    for (const row of activeSheet.rows) {
      const rawName = rowFacilityName(row);
      const key = siteKey(rawName);
      if (!key) continue;
      const existing = rowsByKey.get(key);
      if (existing) {
        if (!rowSubFacility(row) && rowSubFacility(existing.rows[0])) {
          existing.displayName = rawName;
        }
        existing.rows.push(row);
      } else {
        rowsByKey.set(key, { displayName: rawName, rows: [row] });
      }
    }
    let matchedRows = 0;
    const entries: MatchEntry[] = [];
    for (const [k, { displayName: name, rows }] of rowsByKey) {
      const ordered = [...rows.filter(r => !rowSubFacility(r)), ...rows.filter(r => rowSubFacility(r))];
      // Choices and saved matches are per name, so the site's own record
      // says it; an id match on any record upgrades a name-only match.
      let resolution = resolveRowOwn(ordered[0]);
      if (
        resolution.how === 'exact' ||
        resolution.how === 'guess' ||
        resolution.how === 'none' ||
        (resolution.how === 'saved' && resolution.savedMethod === 'guess')
      ) {
        for (const row of ordered.slice(1)) {
          const r = resolveRowOwn(row);
          if (r.how === 'id') {
            resolution = r;
            break;
          }
        }
      }
      siteRes.set(k, resolution);
      if (resolution.facility) matchedRows += rows.length;
      const e: MatchEntry = {
        name,
        rows: rows.length,
        history: 0,
        lat: null,
        lng: null,
        resolution,
        nearest: null,
        rowCoords: false,
        state: '',
      };
      for (const row of ordered) {
        if (!e.state) e.state = toUSStateCode(getField(row, ['State'])) || '';
        if (e.lat === null) {
          const lat = parseOptionalNumber(getField(row, ['Latitude', 'Lat']));
          const lng = parseOptionalNumber(getField(row, ['Longitude', 'Long', 'Lng']));
          if (lat !== null && lng !== null) {
            e.lat = lat;
            e.lng = lng;
            e.rowCoords = true;
          }
        }
        e.history +=
          effectiveKind === 'facilities'
            ? (parseOptionalNumber(getField(row, ['Survey Count'])) ?? 0) +
              (parseOptionalNumber(getField(row, ['Leak Count'])) ?? 0)
            : 1;
      }
      entries.push(e);
    }
    const withCoords = facilities.filter(
      f => Number.isFinite(Number(f.latitude)) && Number.isFinite(Number(f.longitude)) && Number(f.latitude) !== 0,
    );
    let createRows = 0;
    for (const e of entries) {
      if (e.lat === null) {
        const l = linkIndex.byName.get(siteKey(e.name));
        if (l && l.latitude !== null && l.longitude !== null) {
          e.lat = Number(l.latitude);
          e.lng = Number(l.longitude);
        }
      }
      if (e.lat !== null && e.lng !== null) {
        let best: { facility: Facility; meters: number } | null = null;
        for (const f of withCoords) {
          const m = distanceMeters(e.lat, e.lng, Number(f.latitude), Number(f.longitude));
          if (!best || m < best.meters) best = { facility: f, meters: m };
        }
        if (best && best.meters <= SUGGEST_RADIUS_M) e.nearest = best;
      }
      if (
        effectiveKind === 'facilities' &&
        !e.resolution.facility &&
        e.rowCoords &&
        (e.resolution.how === 'create' || (e.resolution.how === 'none' && autoCreates(e)))
      ) {
        createRows += e.rows;
      }
    }
    const order: Record<MatchHow, number> = {
      wrong: -1,
      unloaded: 0,
      none: 1,
      guess: 2,
      create: 3,
      skip: 4,
      manual: 5,
      saved: 6,
      id: 7,
      exact: 8,
    };
    entries.sort((a, b) => order[a.resolution.how] - order[b.resolution.how] || a.name.localeCompare(b.name));
    return { matchedRows, entries, createRows, siteRes };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeSheet,
    effectiveKind,
    manualFacilityMap,
    facilityLookups,
    linkIndex,
    facilities,
    createMissingFacilities,
    createWithoutHistory,
    createStatesOff,
  ]);

  const siteResolution = (row: Record<string, unknown>): Resolution =>
    matchPreview.siteRes.get(siteKey(rowFacilityName(row))) ?? { facility: null, how: 'none' };

  const needsAttention = matchPreview.entries.filter(
    e =>
      e.resolution.how === 'none' ||
      e.resolution.how === 'wrong' ||
      e.resolution.how === 'guess' ||
      e.resolution.how === 'unloaded' ||
      (e.resolution.how === 'saved' && e.resolution.savedMethod === 'guess'),
  );
  const isFuzzy = (e: MatchEntry) =>
    e.resolution.how === 'guess' || (e.resolution.how === 'saved' && e.resolution.savedMethod === 'guess');
  // Sites that currently point at a pad: the "site -> pad" list to check.
  const matchedEntries = matchPreview.entries.filter(e => !!e.resolution.facility);
  const fuzzyEntries = matchedEntries.filter(isFuzzy);
  const wrongEntries = matchPreview.entries.filter(e => e.resolution.how === 'wrong');
  // Which Survey Route pads have at least one imported site pointing at them.
  const coveredPadIds = new Set(matchedEntries.map(e => e.resolution.facility!.id));
  const activePads = facilities.filter(f => f.status !== 'sold');
  const uncoveredActivePads = activePads
    .filter(f => !coveredPadIds.has(f.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!isOpen) return null;

  const handleFileSelected = async (file: File) => {
    setError(null);
    setResultSummary(null);
    setManualFacilityMap({});
    setKindOverride(null);
    setSaveNotice(null);
    setEditingSite(null);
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
        setError('No data rows were found in that file. Upload a non-empty Excel (.xlsx) or CSV spreadsheet.');
        return;
      }
      setFileName(file.name);
      setSheets(parsed);
      setSelectedSheetIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to parse spreadsheet file.');
    }
  };

  const LINK_CONFLICT = 'account_id,external_source,external_name,external_sub_facility';

  /** Every saved spelling of a site name (names are compared ignoring case,
   *  spaces and punctuation, the same as the database does). */
  const savedSpellings = (name: string): string[] => {
    const n = siteKey(name);
    return Array.from(new Set([name, ...savedLinks.filter(l => siteKey(l.external_name) === n).map(l => l.external_name)]));
  };

  /** Choices made in this dialog apply to every record with that site name,
   *  including its sub-facilities (CVS, flare...). */
  const persistDecisions = async (entries: MatchEntry[]): Promise<LeftPads> => {
    const nowIso = new Date().toISOString();
    const leftPads: LeftPads = new Map();
    for (const e of entries) {
      const choice = manualFacilityMap[e.name];
      if (!choice || choice === CREATE_SITE) continue;
      const spellings = savedSpellings(e.name);
      for (const l of savedLinks) {
        if (l.facility_id && l.facility_id !== choice && spellings.includes(l.external_name)) {
          addLeft(leftPads, l.facility_id, l.external_id);
        }
      }
      if (choice === CLEAR_SITE) {
        const { error: clrErr } = await supabase
          .from('ldar_external_facility_links')
          .update({ facility_id: null, match_method: 'unmatched', updated_at: nowIso })
          .eq('account_id', accountId)
          .eq('external_source', EXTERNAL_SOURCE)
          .in('external_name', spellings);
        if (clrErr) throw clrErr;
        continue;
      }
      const facilityId = choice === SKIP_SITE || choice === WRONG_SITE ? null : choice;
      const matchMethod = facilityId ? 'manual' : 'skipped';
      const { error: upErr } = await supabase.from('ldar_external_facility_links').upsert(
        {
          account_id: accountId,
          external_source: EXTERNAL_SOURCE,
          external_name: e.name,
          external_sub_facility: '',
          facility_id: facilityId,
          match_method: matchMethod,
          updated_at: nowIso,
        },
        { onConflict: LINK_CONFLICT },
      );
      if (upErr) throw upErr;
      // Sub-facility records and other spellings of the site follow it.
      const { error: subErr } = await supabase
        .from('ldar_external_facility_links')
        .update({ facility_id: facilityId, match_method: matchMethod, updated_at: nowIso })
        .eq('account_id', accountId)
        .eq('external_source', EXTERNAL_SOURCE)
        .in('external_name', spellings);
      if (subErr) throw subErr;
    }
    return leftPads;
  };

  /** Remember automatic matches for site names not seen before (surveys /
   *  leaks sheets; the facilities sheet saves its full records itself). */
  const persistAutoMatches = async (entries: MatchEntry[]): Promise<LeftPads> => {
    const nowIso = new Date().toISOString();
    const leftPads: LeftPads = new Map();
    const changed = entries.filter(e => {
      const choice = manualFacilityMap[e.name];
      if (choice && choice !== CREATE_SITE && choice !== CLEAR_SITE) return false;
      if (e.resolution.how === 'unloaded' || e.resolution.how === 'skip' || e.resolution.how === 'create') return false;
      const l = linkIndex.byName.get(siteKey(e.name));
      if (!l || choice === CLEAR_SITE) return true;
      if (l.match_method === 'manual' || l.match_method === 'created' || l.match_method === 'skipped') return false;
      // New, or a better automatic match (id / exact name) than a saved guess.
      const f = e.resolution.facility;
      return !!f && f.id !== l.facility_id;
    });
    const rows = changed.map(e => ({
      account_id: accountId,
      external_source: EXTERNAL_SOURCE,
      external_name: e.name,
      external_sub_facility: '',
      facility_id: e.resolution.facility?.id ?? null,
      match_method: linkMethodFor(e.resolution),
      latitude: e.lat,
      longitude: e.lng,
      updated_at: nowIso,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error: upErr } = await supabase
        .from('ldar_external_facility_links')
        .upsert(rows.slice(i, i + 500), { onConflict: LINK_CONFLICT });
      if (upErr) throw upErr;
    }
    // The site's sub-facility records and other spellings follow it.
    for (const e of changed) {
      const spellings = savedSpellings(e.name);
      const newId = e.resolution.facility?.id ?? null;
      // After "forget", every record of the site was just reset in the
      // database, so all of them take the new match (even the same pad).
      const cleared = manualFacilityMap[e.name] === CLEAR_SITE;
      const others = savedLinks.filter(
        l =>
          spellings.includes(l.external_name) &&
          !(l.external_name === e.name && !l.external_sub_facility) &&
          (cleared || l.facility_id !== newId),
      );
      if (others.length === 0) continue;
      for (const l of others) if (l.facility_id && l.facility_id !== newId) addLeft(leftPads, l.facility_id, l.external_id);
      const { error: subErr } = await supabase
        .from('ldar_external_facility_links')
        .update({ facility_id: newId, match_method: linkMethodFor(e.resolution), updated_at: nowIso })
        .eq('account_id', accountId)
        .eq('external_source', EXTERNAL_SOURCE)
        .in('external_name', spellings)
        .not('match_method', 'in', '(manual,created,skipped)');
      if (subErr) throw subErr;
    }
    for (const e of changed) {
      const l = linkIndex.byName.get(siteKey(e.name));
      if (l?.facility_id && l.facility_id !== e.resolution.facility?.id) addLeft(leftPads, l.facility_id, l.external_id);
    }
    return leftPads;
  };

  /** A pad that no saved match points at any more stops carrying the
   *  external id of the site that left it, so a later id match can't send
   *  the site back. Only that site's own ids are cleared; ids of other sites
   *  and the pad's LDAR schedule are left alone. */
  const releasePads = async (left: LeftPads): Promise<number> => {
    let released = 0;
    for (const [id, extIds] of left) {
      if (extIds.size === 0) continue;
      const { count, error: cntErr } = await supabase
        .from('ldar_external_facility_links')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('facility_id', id);
      if (cntErr) throw cntErr;
      if ((count ?? 0) > 0) continue;
      const { data, error: relErr } = await supabase
        .from('facilities')
        .update({ ldar_external_id: null, ldar_external_status: null, ldar_external_source: null })
        .eq('id', id)
        .eq('ldar_external_source', EXTERNAL_SOURCE)
        .in('ldar_external_id', Array.from(extIds))
        .select('id');
      if (relErr) throw relErr;
      released += data?.length ?? 0;
    }
    return released;
  };

  /** Move imported surveys and leaks to the pad their saved match names. */
  const relinkHistory = async (): Promise<number> => {
    const { data, error: rpcErr } = await supabase.rpc('ldar_relink_external_history', {
      p_account_id: accountId,
      p_source: EXTERNAL_SOURCE,
    });
    if (rpcErr) throw rpcErr;
    const r = (Array.isArray(data) ? data[0] : data) as { surveys_moved?: number; leaks_moved?: number } | null;
    return (r?.surveys_moved ?? 0) + (r?.leaks_moved ?? 0);
  };

  /** Stamp the external site name on rows imported before that column
   *  existed, so later match changes can move them. */
  const stampSourceNames = async (
    table: 'ldar_surveys' | 'ldar_leaks',
    items: Array<{ ref: string; name: string; sub: string }>,
  ) => {
    for (let i = 0; i < items.length; i += 1000) {
      const chunk = items.slice(i, i + 1000);
      const { error: rpcErr } = await supabase.rpc('ldar_set_external_facility_names', {
        p_account_id: accountId,
        p_source: EXTERNAL_SOURCE,
        p_table: table,
        p_refs: chunk.map(c => c.ref),
        p_names: chunk.map(c => c.name),
        p_subs: chunk.map(c => c.sub),
      });
      if (rpcErr) throw rpcErr;
    }
  };

  /** Drop the dialog choices that were just saved. Choices for sites on
   *  other sheet tabs stay until that sheet is saved or imported. */
  const clearSavedChoices = (entries: MatchEntry[], keepCreate: boolean) => {
    const names = new Set(entries.map(e => e.name));
    setManualFacilityMap(prev =>
      Object.fromEntries(Object.entries(prev).filter(([n, v]) => !names.has(n) || (keepCreate && v === CREATE_SITE))),
    );
  };

  const handleSaveMatches = async () => {
    setSavingMatches(true);
    setError(null);
    setSaveNotice(null);
    try {
      const left = await persistDecisions(matchPreview.entries);
      mergeLeft(left, await persistAutoMatches(matchPreview.entries));
      const moved = await relinkHistory();
      const released = await releasePads(left);
      clearSavedChoices(matchPreview.entries, true);
      setLinksVersion(v => v + 1);
      setSaveNotice(
        `Matches saved.${moved > 0 ? ` ${moved} already-imported survey/leak record${moved === 1 ? '' : 's'} moved to the matched pad.` : ''}`,
      );
      if (moved > 0 || released > 0) onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save matches.');
    } finally {
      setSavingMatches(false);
    }
  };

  const handleRunImport = async () => {
    if (!activeSheet) return;
    const mismatch = sheetKindProblem(activeSheet, effectiveKind);
    if (mismatch) {
      setError(mismatch);
      return;
    }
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
      let rowsMoved = 0;
      const leftPads: LeftPads = new Map();

      if (effectiveKind === 'facilities') {
        // Facility master. Every imported record is saved as a link
        // (matched or not, with its full source row). Records that belong
        // to a pad fill that pad's LDAR fields — several records on one pad
        // (the pad and its CVS / flare) are merged, not overwritten.
        // Coordinates, names and SPCC data of existing pads are never
        // touched. Optionally, sites with no pad are created.
        interface FacRow {
          row: Record<string, unknown>;
          name: string;
          sub: string;
          extId: string;
          status: string;
          lat: number | null;
          lng: number | null;
          history: number;
          schedule: Array<{ regulation: string; survey_method: string | null; effective_date: string | null }>;
          regs: string[];
          frequency: string | null;
          frequencyIfActive: string | null;
          metadata: Record<string, unknown>;
          base: Record<string, unknown>;
          res: Resolution;
        }
        mergeLeft(leftPads, await persistDecisions(matchPreview.entries));
        const parsedRows: FacRow[] = [];
        for (const row of activeSheet.rows) {
          const name = rowFacilityName(row);
          if (!name) continue;
          const extId = getExternalFacilityId(row);
          const regText = getField(row, ['Regulation(s)', 'Regulations']);
          const schedule: FacRow['schedule'] = [];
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
            ['camino_id', 'Camino ID'],
            ['internal_identifier', 'Internal Identifier'],
            ['operator', 'Operator'],
            ['address', 'Address'],
            ['designated_facility_types', 'Designated Facility Types'],
          ] as const) {
            const v = getExactField(row, [header]);
            if (v) metadata[key] = v;
          }
          const extStatus = getField(row, ['External Status', 'Source Status', 'Status']);
          const scheduleText = [regText, ...schedule.map(x => `${x.regulation} ${x.survey_method || ''}`)].join(', ');
          const lat = parseOptionalNumber(getField(row, ['Latitude', 'Lat']));
          const lng = parseOptionalNumber(getField(row, ['Longitude', 'Long', 'Lng']));
          parsedRows.push({
            row,
            name,
            sub: rowSubFacility(row),
            extId,
            status: extStatus,
            lat,
            lng,
            history:
              (parseOptionalNumber(getField(row, ['Survey Count'])) ?? 0) +
              (parseOptionalNumber(getField(row, ['Leak Count'])) ?? 0),
            schedule,
            regs,
            frequency: deriveLdarFrequency(scheduleText, /deactiv/i.test(extStatus)),
            frequencyIfActive: deriveLdarFrequency(scheduleText, false),
            metadata,
            base: {
              ldar_external_source: EXTERNAL_SOURCE,
              ldar_external_status: extStatus || null,
              ldar_startup_date: parseIsoDate(getField(row, ['Startup Date'])),
              ldar_facility_type: getField(row, ['Facility Type']) || 'Well Site',
              ldar_region_basin: getField(row, ['Region']) || null,
            },
            res: siteResolution(row),
          });
        }

        /** One patch from every record that lands on a pad. The main record
         *  (no sub-facility, has an external id) supplies the ids and
         *  status; schedules and regulations are combined; the tightest
         *  survey cadence wins. A pad that is active in Survey Route is
         *  never made exempt because the external record was retired. */
        const mergePatch = (group: FacRow[], target: Facility | null, padActive: boolean): Record<string, unknown> => {
          const primary =
            group.find(r => !r.sub && r.extId) ||
            group.find(r => !r.sub) ||
            [...group].sort((a, b) => b.history - a.history)[0];
          const seen = new Set<string>();
          const schedule = group
            .flatMap(r => r.schedule)
            .filter(x => {
              const k = `${x.regulation}|${x.survey_method || ''}|${x.effective_date || ''}`;
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
          const regs = Array.from(new Set(group.flatMap(r => r.regs)));
          const freqs = group
            .map(r => (padActive ? r.frequencyIfActive : r.frequency))
            .filter((f): f is string => !!f);
          const cadence = freqs.filter(f => f !== 'exempt').sort((a, b) => (FREQ_RANK[a] ?? 9) - (FREQ_RANK[b] ?? 9))[0];
          let frequency = cadence || (freqs.includes('exempt') ? 'exempt' : null);
          // An active pad an earlier import made exempt goes back on a
          // schedule (quarterly, the default) when the import gives none.
          if (!frequency && padActive && target?.ldar_survey_frequency === 'exempt') frequency = 'quarterly';
          const methods = schedule.map(x => (x.survey_method || '').toUpperCase());
          const metadata: Record<string, unknown> = { ...primary.metadata };
          if (group.length > 1) {
            metadata.linked_source_records = group.map(r => ({
              name: r.name,
              sub_facility: r.sub || null,
              external_facility_id: r.extId || null,
              status: r.status || null,
            }));
          }
          const scheduleRecompute: Record<string, unknown> = {};
          if (frequency) {
            if (frequency === 'exempt') {
              scheduleRecompute.ldar_next_survey_due = null;
              scheduleRecompute.ldar_earliest_window_date = null;
            } else if (target?.ldar_last_survey_date && frequency in LDAR_FREQUENCY_DAYS) {
              const cfg = LDAR_FREQUENCY_DAYS[frequency as Exclude<LDARSurveyFrequency, 'exempt'>];
              scheduleRecompute.ldar_next_survey_due = addDaysToIso(target.ldar_last_survey_date, cfg.dueDays);
              scheduleRecompute.ldar_earliest_window_date = addDaysToIso(target.ldar_last_survey_date, cfg.windowOpenDays);
            }
          }
          return {
            ...primary.base,
            ldar_external_id: primary.extId || target?.ldar_external_id || null,
            ldar_regulation_schedule: schedule,
            ldar_source_metadata: metadata,
            ...(regs.length ? { ldar_applicable_regulations: regs } : {}),
            ...(frequency ? { ldar_survey_frequency: frequency } : {}),
            ...scheduleRecompute,
            ...(methods.length && methods.every(m => m === 'AVO')
              ? { ldar_primary_method: 'AVO' }
              : methods.length
                ? { ldar_primary_method: 'OGI' }
                : {}),
          };
        };

        // Existing pads
        const byFacility = new Map<string, FacRow[]>();
        for (const r of parsedRows) {
          if (!r.res.facility) continue;
          const arr = byFacility.get(r.res.facility.id) ?? [];
          arr.push(r);
          byFacility.set(r.res.facility.id, arr);
        }
        for (const [facilityId, group] of byFacility) {
          const target = facilityById.get(facilityId) || null;
          const { error: upErr } = await supabase
            .from('facilities')
            .update(mergePatch(group, target, (target?.status ?? 'active') !== 'sold'))
            .eq('id', facilityId);
          if (upErr) throw upErr;
          facilitiesUpdated++;
          imported += group.length;
        }

        // New pads: per site name, when chosen ("Create") or when the
        // create-unmatched box is ticked and the site has history.
        const entryByKey = new Map(matchPreview.entries.map(e => [siteKey(e.name), e]));
        const toCreate = new Map<string, { displayName: string; rows: FacRow[] }>();
        for (const r of parsedRows) {
          if (r.res.facility) continue;
          const k = siteKey(r.name);
          const e = entryByKey.get(k);
          const wanted =
            r.res.how === 'create' || (r.res.how === 'none' && !!e && autoCreates(e));
          if (!wanted) {
            skippedUnmatched++;
            continue;
          }
          const existing = toCreate.get(k);
          if (existing) {
            if (!r.sub && existing.rows[0]?.sub) existing.displayName = r.name;
            existing.rows.push(r);
          } else {
            toCreate.set(k, { displayName: r.name, rows: [r] });
          }
        }
        const createdIds = new Map<string, string>();
        const uploadBatchId = facilities.find(f => f.upload_batch_id)?.upload_batch_id || crypto.randomUUID();
        const newRows: Record<string, unknown>[] = [];
        const newKeys: string[] = [];
        for (const [k, { displayName: name, rows: group }] of toCreate) {
          const located = group.find(r => !r.sub && r.lat !== null) || group.find(r => r.lat !== null);
          if (!located || located.lat === null || located.lng === null) {
            skippedUnmatched += group.length;
            continue;
          }
          const anyActive = group.some(r => r.status.trim().toLowerCase() === 'active');
          newKeys.push(k);
          newRows.push({
            user_id: DEMO_USER_ID,
            account_id: accountId,
            upload_batch_id: uploadBatchId,
            name,
            latitude: located.lat,
            longitude: located.lng,
            status: anyActive ? 'active' : 'sold',
            state_code: entryByKey.get(k)?.state || null,
            ...mergePatch(group, null, anyActive),
          });
        }
        const batches: Array<{ rows: Record<string, unknown>[]; keys: string[] }> = [];
        const bySignature = new Map<string, { rows: Record<string, unknown>[]; keys: string[] }>();
        newRows.forEach((row, idx) => {
          const sig = Object.keys(row).sort().join(',');
          let b = bySignature.get(sig);
          if (!b || b.rows.length >= 100) {
            b = { rows: [], keys: [] };
            bySignature.set(sig, b);
            batches.push(b);
          }
          b.rows.push(row);
          b.keys.push(newKeys[idx]);
        });
        for (const batch of batches) {
          const chunk = batch.rows;
          const { data: inserted, error: insErr } = await supabase.from('facilities').insert(chunk).select('id, name');
          if (insErr) throw insErr;
          for (const f of inserted || []) createdIds.set(siteKey(f.name as string), f.id as string);
          const noStateIds = (inserted || [])
            .filter(f => !entryByKey.get(siteKey(f.name as string))?.state)
            .map(f => f.id as string);
          if (noStateIds.length) {
            const { error: stErr } = await supabase.from('facilities').update({ state_code: null }).in('id', noStateIds);
            if (stErr) throw stErr;
          }
          const createdLinks = (inserted || []).map(f => ({
            account_id: accountId,
            external_source: EXTERNAL_SOURCE,
            external_name: f.name as string,
            external_sub_facility: '',
            facility_id: f.id as string,
            match_method: 'created',
            updated_at: nowIso,
          }));
          if (createdLinks.length) {
            const { error: clErr } = await supabase
              .from('ldar_external_facility_links')
              .upsert(createdLinks, { onConflict: LINK_CONFLICT });
            if (clErr) throw clErr;
          }
          facilitiesCreated += chunk.length;
          for (const k of batch.keys) imported += toCreate.get(k)?.rows.length ?? 0;
        }

        // Save every record as a link — matched, created, skipped or not.
        const linkRows = new Map<string, Record<string, unknown>>();
        const savedByKey = new Map(savedLinks.map(l => [`${l.external_name}\u0000${l.external_sub_facility}`, l]));
        for (const r of parsedRows) {
          const createdId = createdIds.get(siteKey(r.name)) ?? null;
          // A chosen "create" that could not happen (no coordinates) keeps
          // whatever was saved before.
          if (r.res.how === 'create' && !createdId && linkIndex.byName.has(siteKey(r.name))) continue;
          const facilityId = r.res.facility?.id ?? createdId ?? r.res.savedFacilityId ?? null;
          const prev = savedByKey.get(`${r.name}\u0000${r.sub}`);
          if (prev?.facility_id && prev.facility_id !== facilityId) addLeft(leftPads, prev.facility_id, prev.external_id);
          const method: ExternalFacilityLink['match_method'] = createdId
            ? 'created'
            : r.res.how === 'create'
              ? 'unmatched'
              : linkMethodFor(r.res);
          linkRows.set(`${r.name}\u0000${r.sub}`, {
            account_id: accountId,
            external_source: EXTERNAL_SOURCE,
            external_name: r.name,
            external_sub_facility: r.sub,
            external_id: r.extId || null,
            external_status: r.status || null,
            latitude: r.lat,
            longitude: r.lng,
            facility_id: facilityId,
            match_method: method,
            source_record: r.row,
            updated_at: nowIso,
          });
        }
        const allLinks = Array.from(linkRows.values());
        for (let i = 0; i < allLinks.length; i += 200) {
          const { error: linkErr } = await supabase
            .from('ldar_external_facility_links')
            .upsert(allLinks.slice(i, i + 200), { onConflict: LINK_CONFLICT });
          if (linkErr) throw linkErr;
        }
        rowsMoved += await relinkHistory();
      } else if (effectiveKind === 'surveys') {
        mergeLeft(leftPads, await persistDecisions(matchPreview.entries));
        mergeLeft(leftPads, await persistAutoMatches(matchPreview.entries));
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
        const toStamp: Array<{ ref: string; name: string; sub: string }> = [];

        for (const row of activeSheet.rows) {
          const siteName = rowFacilityName(row);
          const siteSub = rowSubFacility(row);
          const externalRef = getField(row, ['Survey Ref', 'External Ref']);
          // Already imported: just record which external site it came
          // from, so a changed match can move it.
          if (externalRef && existingRefs.has(`${EXTERNAL_SOURCE}|${externalRef}`)) {
            if (siteName) toStamp.push({ ref: externalRef, name: siteName, sub: siteSub });
            skippedDuplicates++;
            continue;
          }
          const fac = siteResolution(row).facility;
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
          if (externalRef) {
            existingRefs.add(`${EXTERNAL_SOURCE}|${externalRef}`);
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
          const startedAt =
            parseDateTime(getField(row, ['Start Time', 'Started At']), surveyDate) ||
            new Date(`${surveyDate}T08:00:00`).toISOString();
          const endedAt =
            parseDateTime(getField(row, ['End Time', 'Ended At']), surveyDate) ||
            new Date(`${surveyDate}T09:00:00`).toISOString();
          const regText = getField(row, ['Regulations', 'Regulation']);
          const metadata: Record<string, unknown> = {};
          for (const [key, header] of [
            ['regulations_text', 'Regulations'],
            ['inspector_login', 'Inspector'],
            ['site_photo_file', 'Site Photo File'],
            ['previous_survey_same_method', 'Previous Survey (same method)'],
            ['facility_type', 'Facility Type'],
            ['region', 'Region'],
          ] as const) {
            const v = getField(row, [header]);
            if (v && v !== 'NA') metadata[key] = v;
          }
          for (const [key, header] of [
            ['inspector_years_experience', 'Inspector Years Experience'],
            ['inspector_training', 'Inspector Training Completed'],
            ['facility_identifier', 'Facility Identifier'],
          ] as const) {
            const v = getExactField(row, [header]);
            if (v) metadata[key] = v;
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
            external_facility_name: externalRef ? siteName || null : null,
            external_sub_facility: externalRef ? siteSub || null : null,
            regulations: mapRegulationCodes(regText),
            open_leaks_at_survey: parseOptionalNumber(getField(row, ['Still Open Count'])),
            resurveyed_leaks_count: parseOptionalNumber(getField(row, ['Resurveyed Count'])),
            source_metadata: metadata,
            updated_at: nowIso,
            ...(authUid ? { created_by: authUid } : {}),
          });
        }

        // Insert in chunks of 100
        for (let i = 0; i < toInsert.length; i += 100) {
          const chunk = toInsert.slice(i, i + 100);
          const { error: insErr } = await supabase.from('ldar_surveys').insert(chunk);
          if (insErr) throw insErr;
          imported += chunk.length;
        }
        await stampSourceNames('ldar_surveys', toStamp);
        rowsMoved += await relinkHistory();

        // Backfill survey_id on any leaks that were imported before their parent surveys
        try {
          const unlinkedLeaks = await fetchAllRows<{
            id: string;
            external_survey_ref: string | null;
          }>('ldar_leaks', 'id, external_survey_ref', accountId);
          const needSurveyLink = unlinkedLeaks.filter(l => Boolean(l.external_survey_ref));
          if (needSurveyLink.length > 0) {
            const allSurvs = await fetchAllRows<{
              id: string;
              external_ref: string | null;
            }>('ldar_surveys', 'id, external_ref', accountId);
            const surveyIdByRef = new Map<string, string>();
            for (const s of allSurvs) {
              if (s.external_ref) surveyIdByRef.set(s.external_ref, s.id);
            }
            const leakIdsBySurveyId = new Map<string, string[]>();
            for (const l of needSurveyLink) {
              const sid = l.external_survey_ref ? surveyIdByRef.get(l.external_survey_ref) : undefined;
              if (sid) {
                const list = leakIdsBySurveyId.get(sid) ?? [];
                list.push(l.id);
                leakIdsBySurveyId.set(sid, list);
              }
            }
            for (const [sid, leakIds] of leakIdsBySurveyId) {
              await supabase
                .from('ldar_leaks')
                .update({ survey_id: sid })
                .in('id', leakIds)
                .is('survey_id', null);
            }
          }
        } catch {
          // Non-fatal best-effort survey backfill
        }

        // Facility last-survey / next-due dates are rolled up by the
        // database trigger on ldar_surveys (once per insert batch), so the
        // importer no longer writes each facility itself.
      } else if (effectiveKind === 'leaks') {
        mergeLeft(leftPads, await persistDecisions(matchPreview.entries));
        mergeLeft(leftPads, await persistAutoMatches(matchPreview.entries));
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
        const toStamp: Array<{ ref: string; name: string; sub: string }> = [];
        let autoTagSeq = 1;

        for (const row of activeSheet.rows) {
          const siteName = rowFacilityName(row);
          const siteSub = rowSubFacility(row);
          const externalRef = getField(row, ['Leak Ref', 'External Ref']);
          if (externalRef && existingRefs.has(`${EXTERNAL_SOURCE}|${externalRef}`)) {
            if (siteName) toStamp.push({ ref: externalRef, name: siteName, sub: siteSub });
            skippedDuplicates++;
            continue;
          }
          const fac = siteResolution(row).facility;
          if (!fac) {
            skippedUnmatched++;
            continue;
          }

          const externalSurveyRef = getField(row, ['Survey Ref', 'External Survey Ref']);
          const linkedSurvey = externalSurveyRef ? surveyByRef.get(externalSurveyRef) : undefined;

          const rawTag =
            getField(row, ['Leak Tag ID', 'Leak Tag', 'Tag ID', 'Leak ID', 'Tag #', 'Tag Number', 'ID']) ||
            `LDAR-${Date.now().toString().slice(-4)}-${autoTagSeq++}`;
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
          // Full source timestamps (the date columns keep the day only).
          for (const [key, header] of [
            ['detected_at_source', 'Detected At'],
            ['first_attempt_at_source', 'First Attempt At'],
            ['repaired_at_source', 'Repaired At'],
            ['confirmed_at_source', 'Confirmed At'],
            ['leak_repair_id', 'Leak Repair Id'],
            ['designated_facility_type', 'Designated Facility Type'],
          ] as const) {
            const v = getExactField(row, [header]);
            if (v) leakMetadata[key] = v;
          }
          const srcUpdatedAt = getField(row, ['Updated At']);
          if (srcUpdatedAt) leakMetadata.source_updated_at = srcUpdatedAt;
          const srcExtFacId = getExternalFacilityId(row);
          if (srcExtFacId) leakMetadata.external_facility_id = srcExtFacId;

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
            external_facility_name: externalRef ? siteName || null : null,
            external_sub_facility: externalRef ? siteSub || null : null,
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
            dor_planned_shutdown_date: onDelay ? plannedShutdown : null,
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
        await stampSourceNames('ldar_leaks', toStamp);
        rowsMoved += await relinkHistory();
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

      if (effectiveKind !== 'equipment' && leftPads.size > 0) {
        facilitiesUpdated += await releasePads(leftPads);
      }

      setResultSummary({
        imported,
        skippedDuplicates,
        skippedUnmatched,
        facilitiesUpdated,
        facilitiesCreated,
        rowsMoved,
        kind: effectiveKind,
      });
      if (effectiveKind !== 'equipment') {
        // Every choice is now saved (created pads included), so start the
        // review from what the database holds.
        clearSavedChoices(matchPreview.entries, false);
        setCreateMissingFacilities(false);
        setLinksVersion(v => v + 1);
      }
      if (imported > 0 || rowsMoved > 0 || facilitiesUpdated > 0) {
        onImported();
      }
    } catch (err) {
      // Supabase errors are plain objects, not Error instances.
      const detail =
        err instanceof Error
          ? err.message
          : err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string'
            ? [(err as { message: string }).message, (err as { details?: string }).details, (err as { hint?: string }).hint]
                .filter(Boolean)
                .join(' ')
            : '';
      setError(detail ? `Import failed: ${detail}` : 'Import failed.');
      // Part of the import may have been written (e.g. new pads and their
      // saved matches): reload both so a retry builds on it.
      if (effectiveKind !== 'equipment') {
        setLinksVersion(v => v + 1);
        onImported();
      }
    } finally {
      setImporting(false);
    }
  };

  const matchesShown = matchesOpen ?? (needsAttention.length > 0 || wrongEntries.length > 0);
  const cardClass = darkMode
    ? 'rounded-xl border border-white/[0.08] bg-[#111827] p-5 shadow-sm'
    : 'rounded-xl border border-slate-200/90 bg-white p-5 shadow-sm';

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Import LDAR Data"
        className="fixed inset-0 z-[1000015] flex items-center justify-center p-0 sm:p-4 bg-slate-950/75 backdrop-blur-md"
        onClick={() => {
          if (!importing) onClose();
        }}
      >
        <div
          data-tour="ldar-import"
          className={`relative w-full max-w-3xl h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
            darkMode
              ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
              : 'bg-slate-50 border-slate-200/90 text-slate-900'
          }`}
          onClick={e => e.stopPropagation()}
        >
          {/* Splash over the whole dialog while an import runs */}
          {importing && (
            <div
              role="status"
              aria-live="polite"
              className={`ldar-imp-splash absolute inset-0 z-20 flex flex-col items-center justify-center gap-6 px-6 text-center backdrop-blur-md ${
                darkMode ? 'bg-[#0B0F17]/90' : 'bg-slate-50/90'
              }`}
            >
              <style>{`
                @keyframes ldar-imp-fade { from { opacity: 0 } to { opacity: 1 } }
                @keyframes ldar-imp-ring { 0% { transform: scale(.35); opacity: .75 } 100% { transform: scale(1); opacity: 0 } }
                @keyframes ldar-imp-sweep { to { transform: rotate(360deg) } }
                @keyframes ldar-imp-float { 0%, 100% { transform: translateY(0) } 50% { transform: translateY(-4px) } }
                @keyframes ldar-imp-bar { 0% { transform: translateX(-100%) } 100% { transform: translateX(250%) } }
                .ldar-imp-splash { animation: ldar-imp-fade .25s ease-out both }
                .ldar-imp-ring { animation: ldar-imp-ring 2.4s cubic-bezier(.2,.6,.3,1) infinite }
                .ldar-imp-sweep { animation: ldar-imp-sweep 2.8s linear infinite }
                .ldar-imp-float { animation: ldar-imp-float 2.4s ease-in-out infinite }
                .ldar-imp-bar { animation: ldar-imp-bar 1.6s ease-in-out infinite }
                @media (prefers-reduced-motion: reduce) {
                  .ldar-imp-ring, .ldar-imp-sweep, .ldar-imp-float, .ldar-imp-bar { animation: none }
                  .ldar-imp-ring { opacity: .25; transform: none }
                }
              `}</style>
              <div className="relative h-40 w-40">
                {[0, 0.8, 1.6].map(delay => (
                  <span
                    key={delay}
                    className="ldar-imp-ring absolute inset-0 rounded-full border-2 border-teal-400/70"
                    style={{ animationDelay: `${delay}s` }}
                  />
                ))}
                <span
                  className="ldar-imp-sweep absolute inset-3 rounded-full"
                  style={{
                    background:
                      'conic-gradient(from 0deg, rgba(45,212,191,0) 0deg, rgba(45,212,191,0) 250deg, rgba(45,212,191,.55) 360deg)',
                    WebkitMask: 'radial-gradient(circle, transparent 54%, #000 55%)',
                    mask: 'radial-gradient(circle, transparent 54%, #000 55%)',
                  }}
                />
                <span className="absolute inset-0 flex items-center justify-center">
                  <span className="ldar-imp-float flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-teal-400 to-emerald-600 text-white shadow-lg shadow-teal-500/40">
                    {effectiveKind === 'leaks' ? (
                      <Flame className="h-7 w-7" />
                    ) : effectiveKind === 'facilities' ? (
                      <Building2 className="h-7 w-7" />
                    ) : effectiveKind === 'equipment' ? (
                      <ShieldCheck className="h-7 w-7" />
                    ) : (
                      <Wind className="h-7 w-7" />
                    )}
                  </span>
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="text-base font-bold tracking-tight">
                  Importing{' '}
                  {effectiveKind === 'leaks'
                    ? 'leaks'
                    : effectiveKind === 'facilities'
                      ? 'facilities'
                      : effectiveKind === 'equipment'
                        ? 'cameras & certifications'
                        : 'surveys'}
                  …
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {activeSheet ? `${activeSheet.rows.length.toLocaleString()} rows from ${fileName || 'your file'}` : fileName}
                </div>
              </div>
              <div className={`h-1 w-56 overflow-hidden rounded-full ${darkMode ? 'bg-white/[0.08]' : 'bg-slate-200'}`}>
                <div className="ldar-imp-bar h-full w-2/5 rounded-full bg-gradient-to-r from-teal-400 to-emerald-500" />
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Keep this window open. Large sheets can take a minute.
              </div>
            </div>
          )}
          {/* Success over the whole dialog once an import finishes */}
          {resultSummary && !importing && (
            <div
              role="status"
              aria-live="polite"
              className={`ldar-imp-done absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 px-6 text-center backdrop-blur-md ${
                darkMode ? 'bg-[#0B0F17]/92' : 'bg-slate-50/92'
              }`}
            >
              <style>{`
                @keyframes ldar-imp-done-in { from { opacity: 0 } to { opacity: 1 } }
                @keyframes ldar-imp-pop { 0% { transform: scale(.6); opacity: 0 } 60% { transform: scale(1.08); opacity: 1 } 100% { transform: scale(1) } }
                @keyframes ldar-imp-count { from { transform: scaleX(0) } to { transform: scaleX(1) } }
                .ldar-imp-done { animation: ldar-imp-done-in .2s ease-out both }
                .ldar-imp-pop { animation: ldar-imp-pop .45s cubic-bezier(.2,.8,.3,1) both }
                .ldar-imp-count { transform-origin: left; animation: ldar-imp-count ${AUTO_ADVANCE_MS}ms linear both }
                @media (prefers-reduced-motion: reduce) {
                  .ldar-imp-done, .ldar-imp-pop { animation: none }
                }
              `}</style>
              <div className="ldar-imp-pop w-16 h-16 rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-lg shadow-emerald-500/30">
                <CheckCircle2 className="w-9 h-9" />
              </div>
              <div className="space-y-1.5 max-w-md">
                {currentStep && (
                  <div className="text-[11px] font-semibold uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
                    Step {currentStep.n} of {steps.length} complete
                  </div>
                )}
                <div className="text-2xl font-semibold tracking-tight">
                  {resultSummary.imported.toLocaleString()} {resultSummary.kind} imported
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {[
                    resultSummary.facilitiesCreated > 0 && `${resultSummary.facilitiesCreated} pads created`,
                    resultSummary.facilitiesUpdated > 0 &&
                      (resultSummary.kind === 'facilities'
                        ? `${resultSummary.facilitiesUpdated} existing pads updated`
                        : `${resultSummary.facilitiesUpdated} pad schedules rolled forward`),
                    resultSummary.skippedDuplicates > 0 && `${resultSummary.skippedDuplicates} already existed`,
                    resultSummary.skippedUnmatched > 0 && `${resultSummary.skippedUnmatched} rows had no pad and were skipped`,
                    resultSummary.rowsMoved > 0 && `${resultSummary.rowsMoved} earlier records moved to their pad`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              {followingStep ? (
                <div className="flex flex-col items-center gap-3">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => {
                      goToStep(followingStep.sheetIdx);
                      setResultSummary(null);
                    }}
                    className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full bg-teal-600 hover:bg-teal-500 text-white text-sm font-semibold shadow-sm transition-colors"
                  >
                    Step {followingStep.n}: {followingStep.label}
                    <ArrowRight className="w-4 h-4" />
                  </button>
                  <div className={`w-40 h-1 rounded-full overflow-hidden ${darkMode ? 'bg-white/[0.08]' : 'bg-slate-200'}`}>
                    <div className="ldar-imp-count h-full bg-teal-500" />
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Opening the next step…</div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-3 max-w-md">
                  {currentStep && (
                    <div className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      All {steps.length} steps are complete. Facility survey schedules and open leak counters have been updated automatically.
                    </div>
                  )}
                  <button
                    type="button"
                    autoFocus
                    onClick={() => setResultSummary(null)}
                    className="px-5 py-2.5 rounded-full bg-teal-600 hover:bg-teal-500 text-white text-sm font-semibold shadow-sm transition-colors"
                  >
                    Done
                  </button>
                </div>
              )}
            </div>
          )}
          {/* Header */}
          <div
            className={`px-5 py-3.5 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3.5 border-b flex items-center justify-between gap-3 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Upload className="w-4 h-4 text-teal-500 shrink-0" />
                <h2 className="text-base font-semibold tracking-tight">Import LDAR Data</h2>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {fileName || 'Bring in facilities, surveys, leaks, and equipment logs from Excel (.xlsx) or CSV.'}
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

          <div ref={bodyRef} className="flex-1 overflow-y-auto p-4 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-4">
            {/* Quick LDAR Spreadsheet Format Guide */}
            {!activeSheet && <div
              className={`rounded-xl border px-4 py-3 text-xs space-y-1 ${
                darkMode
                  ? 'bg-teal-950/20 border-teal-500/25 text-teal-200'
                  : 'bg-teal-50/70 border-teal-200 text-teal-900'
              }`}
            >
              <div className="font-semibold">Supported LDAR workbook &amp; spreadsheet sheets:</div>
              <p className="opacity-90 leading-relaxed">
                Upload multi-sheet workbooks or individual files containing{' '}
                <strong>Facilities</strong>, <strong>Surveys</strong>, <strong>Leaks</strong>, or{' '}
                <strong>Equipment Logs</strong> in <strong>Excel (.xlsx)</strong> or <strong>CSV</strong> format.
              </p>
            </div>}

            {error && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-300 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {/* File: a full drop area until one is loaded, then a single line */}
            <section className={activeSheet ? '' : cardClass}>
              <label
                className={
                  activeSheet
                    ? 'flex items-center gap-2 px-1 text-xs cursor-pointer text-slate-500 dark:text-slate-400'
                    : `flex flex-col items-center justify-center gap-2 py-10 px-4 rounded-xl border-2 border-dashed cursor-pointer transition-colors text-center ${
                        darkMode
                          ? 'border-white/[0.14] hover:border-teal-500/60 hover:bg-white/[0.02]'
                          : 'border-slate-300 hover:border-teal-500 hover:bg-slate-50/60'
                      }`
                }
              >
                {activeSheet ? (
                  <>
                    <FileSpreadsheet className="w-4 h-4 text-teal-500 shrink-0" />
                    <span className="truncate min-w-0">{fileName}</span>
                    <span className="ml-auto shrink-0 font-semibold text-teal-600 dark:text-teal-400 hover:underline">
                      Change file
                    </span>
                  </>
                ) : (
                  <>
                    <FileSpreadsheet className="w-8 h-8 text-teal-500" />
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Choose an LDAR spreadsheet
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">Excel (.xlsx, .xls) or CSV</div>
                  </>
                )}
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
              <section className={`${cardClass} sm:p-6 space-y-5`}>
                {/* Guided steps: Facilities -> Surveys -> Leaks */}
                {steps.length > 0 && (
                  <div className="space-y-2">
                    <ol className="flex items-center">
                      {steps.map((st, i) => {
                        const active = st.sheetIdx === selectedSheetIdx;
                        const isNext = nextStep?.n === st.n;
                        return (
                          <li key={st.kind} className={`flex items-center ${i > 0 ? 'flex-1' : ''}`}>
                            {i > 0 && (
                              <span
                                aria-hidden="true"
                                className={`flex-1 h-px mx-2 sm:mx-3 ${
                                  steps[i - 1].done ? 'bg-emerald-500/60' : darkMode ? 'bg-white/[0.12]' : 'bg-slate-200'
                                }`}
                              />
                            )}
                            <button
                              type="button"
                              aria-current={active ? 'step' : undefined}
                              title={
                                st.done
                                  ? st.imported != null
                                    ? `Done, ${st.imported.toLocaleString()} imported`
                                    : 'Done'
                                  : `${st.rows.toLocaleString()} rows`
                              }
                              onClick={() => {
                                goToStep(st.sheetIdx);
                                setResultSummary(null);
                              }}
                              className="group flex items-center gap-2 rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                            >
                              <span
                                className={`w-7 h-7 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold transition-colors ${
                                  st.done
                                    ? 'bg-emerald-500 text-white'
                                    : active || isNext
                                      ? 'bg-teal-600 text-white'
                                      : darkMode
                                        ? 'bg-white/[0.08] text-slate-400'
                                        : 'bg-slate-200 text-slate-500'
                                } ${active ? 'ring-4 ring-teal-500/20' : ''}`}
                              >
                                {st.done ? <CheckCircle2 className="w-4 h-4" /> : st.n}
                              </span>
                              <span
                                className={`text-sm whitespace-nowrap ${
                                  active
                                    ? 'font-semibold text-slate-900 dark:text-white'
                                    : 'font-medium text-slate-500 dark:text-slate-400 group-hover:text-slate-800 dark:group-hover:text-slate-200'
                                }`}
                              >
                                {st.label}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                    {blockedBy && (
                      <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs flex items-center justify-between gap-3 flex-wrap">
                        <span className="flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>
                            Import step {blockedBy.n} ({blockedBy.label}) first.{' '}
                            {blockedBy.kind === 'facilities'
                              ? 'Surveys and leaks can only be filed under pads that have been matched.'
                              : 'Leaks are attached to the survey that found them.'}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => goToStep(blockedBy.sheetIdx)}
                          className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold transition-colors"
                        >
                          Go to step {blockedBy.n}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Worksheets that are not one of the steps (or any sheet of a plain file) */}
                {sheets.length > 1 && sheets.some((sh, idx) => isExtraSheet(sh, idx)) && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      {steps.length > 0 ? 'Other worksheets:' : 'Worksheet:'}
                    </span>
                    {sheets.map((sh, idx) =>
                      !isExtraSheet(sh, idx) ? null : (
                        <button
                          key={sh.sheetName}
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
                          {sh.sheetName} ({sh.rows.length})
                        </button>
                      ),
                    )}
                  </div>
                )}

                {/* Where this worksheet goes. Only a sheet the importer could
                    not recognise lets you choose; a recognised one is fixed so
                    it cannot land in the wrong table. */}
                {currentStep ? null : activeSheet.kind !== 'unknown' ? (
                  <div className="text-xs text-slate-600 dark:text-slate-300">
                    Worksheet <span className="font-semibold">{activeSheet.sheetName}</span> goes into{' '}
                    <span className="font-semibold text-teal-700 dark:text-teal-300">
                      {effectiveKind === 'facilities'
                        ? 'Facilities'
                        : effectiveKind === 'surveys'
                          ? 'LDAR Surveys'
                          : effectiveKind === 'leaks'
                            ? 'LDAR Leaks'
                            : 'Cameras & Certs'}
                    </span>
                    .
                  </div>
                ) : (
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
                )}

                {/* The one thing to know: how much is ready, and is anything waiting on you */}
                {(() => {
                  const ready = matchPreview.matchedRows + matchPreview.createRows;
                  const held = activeSheet.rows.length - ready;
                  const noun =
                    effectiveKind === 'facilities'
                      ? ['facility', 'facilities']
                      : effectiveKind === 'surveys'
                        ? ['survey', 'surveys']
                        : effectiveKind === 'leaks'
                          ? ['leak', 'leaks']
                          : ['equipment row', 'equipment rows'];
                  const waiting = effectiveKind === 'equipment' ? 0 : needsAttention.length;
                  return (
                    <div className="flex items-end justify-between gap-4 flex-wrap">
                      <div>
                        <div className="text-4xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-white">
                          {ready.toLocaleString()}
                        </div>
                        <div className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                          {ready === 1 ? noun[0] : noun[1]} ready to import
                          {held > 0 && ` · ${held.toLocaleString()} held back`}
                        </div>
                      </div>
                      {effectiveKind !== 'equipment' &&
                        (waiting === 0 ? (
                          <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4" />
                            Every site is matched to a pad
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setMatchView('review');
                              setMatchesOpen(true);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs font-semibold hover:bg-amber-500/20 transition-colors"
                          >
                            <AlertTriangle className="w-3.5 h-3.5" />
                            {waiting} site{waiting === 1 ? '' : 's'} need{waiting === 1 ? 's' : ''} a pad
                          </button>
                        ))}
                    </div>
                  );
                })()}

                {effectiveKind === 'facilities' && (
                  <div className="space-y-2">
                    <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={createMissingFacilities}
                        onChange={e => setCreateMissingFacilities(e.target.checked)}
                      />
                      <span>
                        Create a pad for unmatched sites that have LDAR surveys or leaks. Sites listed
                        as deactivated are created as sold so they stay off routes; each new pad gets its state
                        from the sheet. Match your existing pads first (Use nearest pad), or they will be created
                        twice. Import this sheet first, then Surveys, then Leaks.
                      </span>
                    </label>
                    {createMissingFacilities &&
                      (() => {
                        const open = matchPreview.entries.filter(e => e.resolution.how === 'none' && e.rowCoords);
                        const noCoords = matchPreview.entries.filter(
                          e => e.resolution.how === 'none' && !e.rowCoords,
                        ).length;
                        const byState = new Map<string, { all: number; withHistory: number }>();
                        for (const e of open) {
                          const c = byState.get(e.state) ?? { all: 0, withHistory: 0 };
                          c.all++;
                          if (e.history > 0) c.withHistory++;
                          byState.set(e.state, c);
                        }
                        const states = [...byState.keys()].sort((a, b) => (a || 'ZZ').localeCompare(b || 'ZZ'));
                        const willCreate = open.filter(e => autoCreates(e)).length;
                        return (
                          <div className="pl-6 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                            <label className="flex items-start gap-2">
                              <input
                                type="checkbox"
                                className="mt-0.5"
                                checked={createWithoutHistory}
                                onChange={e => setCreateWithoutHistory(e.target.checked)}
                              />
                              <span>Also create sites that have no surveys or leaks yet.</span>
                            </label>
                            {states.length > 0 && (
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-slate-500 dark:text-slate-400">Create in:</span>
                                {states.map(st => {
                                  const on = !createStatesOff.includes(st);
                                  const c = byState.get(st)!;
                                  return (
                                    <button
                                      key={st || 'none'}
                                      type="button"
                                      aria-pressed={on}
                                      onClick={() =>
                                        setCreateStatesOff(prev =>
                                          prev.includes(st) ? prev.filter(x => x !== st) : [...prev, st],
                                        )
                                      }
                                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                                        on
                                          ? 'bg-teal-600 text-white border-teal-600'
                                          : 'border-slate-300 dark:border-white/[0.12] text-slate-500 dark:text-slate-400 line-through'
                                      }`}
                                    >
                                      {st ? getUSStateName(st) || st : 'No state listed'} (
                                      {createWithoutHistory ? c.all : c.withHistory})
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            <div className="font-semibold text-slate-700 dark:text-slate-200">
                              {willCreate} new pad{willCreate === 1 ? '' : 's'} will be created.
                              {noCoords > 0 &&
                                ` ${noCoords} unmatched site${noCoords === 1 ? ' has' : 's have'} no coordinates and cannot be created.`}
                            </div>
                          </div>
                        );
                      })()}
                  </div>
                )}

                {effectiveKind !== 'equipment' && linksError && (
                  <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-300 text-xs">
                    Saved site matches can't be loaded ({linksError}). Run the
                    20261203170000_ldar_external_facility_links migration before importing.
                  </div>
                )}

                {/* Site -> pad review */}
                {effectiveKind !== 'equipment' && matchPreview.entries.length > 0 && (
                  <div className={`pt-4 border-t ${darkMode ? 'border-white/[0.08]' : 'border-slate-200'}`}>
                    <button
                      type="button"
                      aria-expanded={matchesShown}
                      onClick={() => setMatchesOpen(!matchesShown)}
                      className="w-full flex items-center justify-between gap-3 text-left group"
                    >
                      <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Site matches</span>
                      <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 group-hover:text-slate-700 dark:group-hover:text-slate-200">
                        {matchedEntries.length} of {matchPreview.entries.length} matched
                        <ChevronDown
                          className={`w-4 h-4 transition-transform duration-200 motion-reduce:transition-none ${matchesShown ? 'rotate-180' : ''}`}
                        />
                      </span>
                    </button>
                    {matchesShown && (
                  <div className="space-y-3 pt-4">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {(
                          [
                            ['review', `To review (${needsAttention.length})`, 'bg-amber-500 text-white border-amber-500'],
                            ['matched', `Matched (${matchedEntries.length})`, 'bg-emerald-600 text-white border-emerald-600'],
                            ['wrong', `Marked wrong (${wrongEntries.length})`, 'bg-rose-600 text-white border-rose-600'],
                            ['all', `All sites (${matchPreview.entries.length})`, 'bg-teal-600 text-white border-teal-600'],
                          ] as const
                        ).map(([view, label, on]) => (
                          <button
                            key={view}
                            type="button"
                            onClick={() => setMatchView(view)}
                            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors ${
                              matchView === view
                                ? on
                                : 'border-slate-300 dark:border-white/[0.12] text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {/* Guessed matches deserve a look; pad coverage only means something on the Facilities sheet */}
                    {fuzzyEntries.length > 0 && (
                      <div className="text-xs text-amber-700 dark:text-amber-300">
                        {fuzzyEntries.length} match{fuzzyEntries.length === 1 ? ' was' : 'es were'} made by a name guess.
                        Check {fuzzyEntries.length === 1 ? 'it' : 'them'} under Matched.
                      </div>
                    )}
                    {effectiveKind === 'facilities' &&
                      (uncoveredActivePads.length === 0 ? (
                        <div className="text-xs text-emerald-600 dark:text-emerald-400">
                          All {activePads.length} active pads have a matched imported site.
                        </div>
                      ) : (
                        <details className="text-xs text-amber-700 dark:text-amber-300">
                          <summary className="cursor-pointer">
                            {uncoveredActivePads.length} of {activePads.length} active pads have no matched imported site
                          </summary>
                          <div className="pt-1 text-slate-600 dark:text-slate-300">
                            {uncoveredActivePads.map(f => f.name).join(' · ')}
                          </div>
                        </details>
                      ))}
                    <details className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                      <summary className="cursor-pointer hover:text-slate-700 dark:hover:text-slate-200">
                        How matching works
                      </summary>
                      <p className="pt-1">
                        Matches are saved to the account and used for every sheet and every later import. Changing a
                        match later moves that site's already-imported surveys and leaks to the new pad. Several
                        imported sites (a pad and its CVS or flare) can point at one pad. Wrong holds a site back
                        (nothing is imported for it) and lists it under Marked wrong until you pick its pad.
                      </p>
                    </details>
                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="relative flex-1 min-w-[10rem]">
                        <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                          type="text"
                          value={matchFilter}
                          onChange={e => setMatchFilter(e.target.value)}
                          placeholder="Filter sites or pads"
                          className={`w-full pl-7 pr-2 py-1.5 rounded-lg border text-xs ${
                            darkMode
                              ? 'bg-[#182234] border-white/[0.12] text-slate-100'
                              : 'bg-white border-slate-300 text-slate-900'
                          }`}
                        />
                      </div>
                      {(() => {
                        const nearby = needsAttention.filter(
                          e =>
                            e.resolution.how === 'none' &&
                            !manualFacilityMap[e.name] &&
                            e.nearest &&
                            e.nearest.meters <= AUTO_NEAREST_M,
                        );
                        return nearby.length > 0 ? (
                          <button
                            type="button"
                            onClick={() =>
                              setManualFacilityMap(prev => {
                                const next = { ...prev };
                                for (const e of nearby) if (e.nearest) next[e.name] = e.nearest.facility.id;
                                return next;
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-teal-500/50 text-teal-700 dark:text-teal-300 text-[11px] font-semibold hover:bg-teal-500/10"
                          >
                            <MapPin className="w-3.5 h-3.5" />
                            Use nearest pad within {AUTO_NEAREST_M} m ({nearby.length})
                          </button>
                        ) : null;
                      })()}
                    </div>

                    <div
                      className={`max-h-[22rem] overflow-y-auto rounded-lg border divide-y ${
                        darkMode ? 'border-white/[0.08] divide-white/[0.06]' : 'border-slate-200 divide-slate-100'
                      }`}
                    >
                      {(() => {
                        const q = normalizeFacilityKey(matchFilter);
                        const source =
                          matchView === 'all'
                            ? matchPreview.entries
                            : matchView === 'matched'
                              ? matchedEntries
                              : matchView === 'wrong'
                                ? wrongEntries
                                : needsAttention;
                        const list = source.filter(
                          e =>
                            !q ||
                            normalizeFacilityKey(e.name).includes(q) ||
                            normalizeFacilityKey(e.resolution.facility?.name || '').includes(q),
                        );
                        if (list.length === 0) {
                          return (
                            <div className="p-3 text-xs text-slate-500 dark:text-slate-400">
                              {q
                                ? 'No sites match the filter.'
                                : matchView === 'wrong'
                                  ? 'Nothing is marked wrong. Use "Wrong" on a row under Matched to send it here.'
                                  : matchView === 'matched'
                                    ? 'No site points at a pad yet.'
                                    : matchView === 'all'
                                      ? 'No sites on this sheet.'
                                      : 'Every site is matched or decided.'}
                            </div>
                          );
                        }
                        const badge = (e: MatchEntry): { text: string; cls: string } => {
                          const r = e.resolution;
                          switch (r.how) {
                            case 'manual':
                              return { text: 'Your choice', cls: 'bg-teal-500/15 text-teal-700 dark:text-teal-300' };
                            case 'saved':
                              return r.savedMethod === 'guess'
                                ? { text: 'Saved guess', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' }
                                : { text: r.savedMethod === 'manual' ? 'Saved (yours)' : 'Saved', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
                            case 'id':
                              return { text: 'ID match', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
                            case 'exact':
                              return { text: 'Same name', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' };
                            case 'guess':
                              return { text: 'Guess: confirm', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' };
                            case 'wrong':
                              return { text: 'Marked wrong: pick a pad', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' };
                            case 'skip':
                              return { text: "Won't import", cls: 'bg-slate-500/15 text-slate-600 dark:text-slate-300' };
                            case 'unloaded':
                              return { text: 'Saved pad not loaded', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' };
                            case 'create':
                              return { text: 'Will create pad', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' };
                            default:
                              return { text: 'No match', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' };
                          }
                        };
                        return list.map(e => {
                          const b = badge(e);
                          const rawChoice = manualFacilityMap[e.name] || '';
                          const choice = rawChoice === CREATE_SITE && effectiveKind !== 'facilities' ? '' : rawChoice;
                          const isWrong = e.resolution.how === 'wrong';
                          const apart =
                            e.resolution.facility &&
                            e.lat !== null &&
                            e.lng !== null &&
                            Number.isFinite(Number(e.resolution.facility.latitude)) &&
                            Number.isFinite(Number(e.resolution.facility.longitude)) &&
                            Number(e.resolution.facility.latitude) !== 0
                              ? distanceMeters(
                                  e.lat,
                                  e.lng,
                                  Number(e.resolution.facility.latitude),
                                  Number(e.resolution.facility.longitude),
                                )
                              : null;
                          const savedLink = linkIndex.byName.get(siteKey(e.name));
                          const hasSaved = !!savedLink && (!!savedLink.facility_id || savedLink.match_method === 'skipped');
                          // A site marked wrong keeps its pad picker open until one is chosen.
                          const editing = editingSite === e.name || isWrong;
                          const target = e.resolution.facility;
                          return (
                            <div key={e.name} className="px-3 py-2 text-xs space-y-1">
                              <div className="flex items-start gap-2">
                                <div className="flex-1 min-w-0">
                                  <div className="font-semibold text-slate-800 dark:text-slate-100 break-words">
                                    {e.name}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                    {e.rows} row{e.rows === 1 ? '' : 's'}
                                    {effectiveKind === 'facilities' && e.history > 0 && ` · ${e.history} surveys + leaks`}
                                  </div>
                                </div>
                                <span className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold ${b.cls}`}>
                                  {b.text}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                {editing ? (
                                  <>
                                  <select
                                    autoFocus={!isWrong}
                                    value={isWrong ? '' : choice}
                                    onChange={ev => {
                                      const v = ev.target.value;
                                      setManualFacilityMap(prev => {
                                        const next = { ...prev };
                                        if (v) next[e.name] = v;
                                        else delete next[e.name];
                                        return next;
                                      });
                                      setEditingSite(null);
                                    }}
                                    onBlur={() => setEditingSite(null)}
                                    className={`flex-1 min-w-[12rem] px-2 py-1 rounded-lg border text-xs ${
                                      darkMode
                                        ? 'bg-[#182234] border-white/[0.12] text-slate-100'
                                        : 'bg-white border-slate-300 text-slate-900'
                                    }`}
                                  >
                                    <option value="">
                                      {isWrong ? 'Pick the right pad…' : hasSaved ? 'Keep saved match' : 'Automatic'}
                                    </option>
                                    {hasSaved && <option value={CLEAR_SITE}>Forget saved match (match automatically)</option>}
                                    <option value={SKIP_SITE}>Don't import this site (already-imported rows stay put)</option>
                                    {effectiveKind === 'facilities' && e.rowCoords && (
                                      <option value={CREATE_SITE}>+ Create a new pad for it</option>
                                    )}
                                    {sortedFacilities.map(f => (
                                      <option key={f.id} value={f.id}>
                                        {f.name}
                                        {f.status === 'sold' ? ' (sold)' : ''}
                                      </option>
                                    ))}
                                  </select>
                                    {isWrong && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setManualFacilityMap(prev => {
                                            const next = { ...prev };
                                            delete next[e.name];
                                            return next;
                                          })
                                        }
                                        className="px-1.5 py-0.5 rounded text-[11px] font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                                      >
                                        Undo
                                      </button>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <span
                                      className={`font-medium ${
                                        target ? 'text-slate-800 dark:text-slate-100' : 'text-slate-400 italic'
                                      }`}
                                    >
                                      {target
                                        ? `${target.name}${target.status === 'sold' ? ' (sold)' : ''}`
                                        : e.resolution.how === 'skip'
                                          ? 'Not imported'
                                          : e.resolution.how === 'unloaded'
                                            ? 'Saved pad is not in this list (held back, not imported)'
                                          : e.resolution.how === 'create'
                                            ? 'New pad at imported coordinates'
                                            : 'No pad yet'}
                                    </span>
                                    {apart !== null && (
                                      <span
                                        className={`text-[11px] ${
                                          apart > AUTO_NEAREST_M
                                            ? 'font-semibold text-amber-600 dark:text-amber-400'
                                            : 'text-slate-500 dark:text-slate-400'
                                        }`}
                                      >
                                        {formatDistance(apart)} apart
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => setEditingSite(e.name)}
                                      className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-white/[0.12] text-[11px] font-semibold hover:bg-slate-100 dark:hover:bg-white/[0.05]"
                                    >
                                      Change
                                    </button>
                                    {target && (
                                      <button
                                        type="button"
                                        title="This is not the right pad. Hold the site back and pick another pad under Marked wrong."
                                        onClick={() => setManualFacilityMap(prev => ({ ...prev, [e.name]: WRONG_SITE }))}
                                        className="px-1.5 py-0.5 rounded border border-rose-500/50 text-rose-700 dark:text-rose-300 text-[11px] font-semibold hover:bg-rose-500/10"
                                      >
                                        Wrong
                                      </button>
                                    )}
                                    {e.resolution.how === 'guess' && target && (
                                      <button
                                        type="button"
                                        onClick={() => setManualFacilityMap(prev => ({ ...prev, [e.name]: target.id }))}
                                        className="px-1.5 py-0.5 rounded border border-emerald-500/50 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold hover:bg-emerald-500/10"
                                      >
                                        Confirm
                                      </button>
                                    )}
                                    {e.resolution.how === 'saved' && e.resolution.savedMethod === 'guess' && target && (
                                      <button
                                        type="button"
                                        onClick={() => setManualFacilityMap(prev => ({ ...prev, [e.name]: target.id }))}
                                        className="px-1.5 py-0.5 rounded border border-emerald-500/50 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold hover:bg-emerald-500/10"
                                      >
                                        Confirm
                                      </button>
                                    )}
                                    {choice && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setManualFacilityMap(prev => {
                                            const next = { ...prev };
                                            delete next[e.name];
                                            return next;
                                          })
                                        }
                                        className="px-1.5 py-0.5 rounded text-[11px] font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                                      >
                                        Undo
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                              {e.nearest && e.nearest.facility.id !== target?.id && (
                                <div className="flex items-center gap-1.5 pl-5 text-[11px] text-slate-500 dark:text-slate-400">
                                  <MapPin className="w-3 h-3 shrink-0" />
                                  Nearest pad: <span className="font-medium">{e.nearest.facility.name}</span> (
                                  {formatDistance(e.nearest.meters)})
                                  <button
                                    type="button"
                                    onClick={() =>
                                      e.nearest &&
                                      setManualFacilityMap(prev => ({ ...prev, [e.name]: e.nearest!.facility.id }))
                                    }
                                    className="ml-1 px-1.5 py-0.5 rounded border border-teal-500/50 text-teal-700 dark:text-teal-300 font-semibold hover:bg-teal-500/10"
                                  >
                                    Use
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        });
                      })()}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        disabled={savingMatches || importing || linksLoading || !!linksError}
                        onClick={() => void handleSaveMatches()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-500/60 text-teal-700 dark:text-teal-300 text-xs font-semibold hover:bg-teal-500/10 disabled:opacity-50"
                      >
                        {savingMatches ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                        Save matches without importing
                      </button>
                      {linksLoading && !linksError && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                          <Loader2 className="w-3 h-3 animate-spin" /> Loading saved matches…
                        </span>
                      )}
                      {saveNotice && <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{saveNotice}</span>}
                    </div>
                  </div>
                    )}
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
                !!blockedBy ||
                (effectiveKind !== 'equipment' && (!!linksError || linksLoading)) ||
                (matchPreview.matchedRows + matchPreview.createRows === 0 &&
                  !(effectiveKind === 'facilities' && createMissingFacilities))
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
                : `Import ${(matchPreview.matchedRows + matchPreview.createRows).toLocaleString()} ${
                    effectiveKind === 'facilities'
                      ? 'Facility'
                      : effectiveKind === 'surveys'
                      ? 'Survey'
                      : effectiveKind === 'leaks'
                        ? 'Leak'
                        : 'Equipment'
                  } Row${matchPreview.matchedRows + matchPreview.createRows === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
