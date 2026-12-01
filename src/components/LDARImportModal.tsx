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

type ImportDatasetKind = 'surveys' | 'leaks' | 'equipment';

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

function detectSheetKind(sheetName: string, headers: string[]): ImportDatasetKind | 'unknown' {
  const normName = normalizeHeader(sheetName);
  const normHeaders = headers.map(normalizeHeader);
  const joined = normHeaders.join(' | ');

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
  const [error, setError] = useState<string | null>(null);
  const [resultSummary, setResultSummary] = useState<{
    imported: number;
    skippedDuplicates: number;
    skippedUnmatched: number;
    facilitiesUpdated: number;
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
    for (const f of facilities) {
      if (f.status === 'sold') continue;
      byNormName.set(normalizeFacilityKey(f.name), f);
      if (f.camino_facility_id) {
        byIdCode.set(normalizeFacilityKey(f.camino_facility_id), f);
      }
    }
    return { byNormName, byIdCode };
  }, [facilities]);

  const resolveFacility = (rawName: string, rawCode?: string): Facility | null => {
    if (rawName && manualFacilityMap[rawName]) {
      return facilities.find(f => f.id === manualFacilityMap[rawName]) || null;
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
        f.status !== 'sold' &&
        (normalizeFacilityKey(f.name).includes(normName) || normName.includes(normalizeFacilityKey(f.name))),
    );
    return partials.length === 1 ? partials[0] : null;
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
      const rawCode = getField(row, ['Facility ID', 'Site ID', 'API', 'External ID', 'Camino ID']);
      const fac = resolveFacility(rawFac, rawCode);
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

      if (effectiveKind === 'surveys') {
        const { data: existingSurveys } = await supabase
          .from('ldar_surveys')
          .select('facility_id, survey_date, survey_method')
          .eq('account_id', accountId);

        const existingKeys = new Set(
          (existingSurveys || []).map(
            s => `${s.facility_id}|${(s.survey_date || '').slice(0, 10)}|${(s.survey_method || '').toLowerCase()}`,
          ),
        );

        const toInsert: Record<string, unknown>[] = [];
        const newestByFacility = new Map<string, { facility: Facility; date: string }>();

        for (const row of activeSheet.rows) {
          const rawFac = getField(row, ['Facility Name', 'Facility', 'Site Name', 'Site']);
          const rawCode = getField(row, ['Facility ID', 'Site ID', 'Camino ID']);
          const fac = resolveFacility(rawFac, rawCode);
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
          const dedupeKey = `${fac.id}|${surveyDate}|${method.toLowerCase()}`;
          if (existingKeys.has(dedupeKey)) {
            skippedDuplicates++;
            continue;
          }
          existingKeys.add(dedupeKey);

          const reason = mapSurveyReason(getField(row, ['Survey Reason', 'Reason', 'Purpose']));
          const inspector = getField(row, ['Inspector', 'Technician', 'Lead Inspector', 'Operator']) || 'Imported Inspector';
          const qaRaw = getField(row, ['Daily QA', 'QA Passed', 'Verification', 'Calibration Check']).toLowerCase();
          const dailyQa = qaRaw ? !qaRaw.includes('fail') && !qaRaw.includes('no') : true;

          toInsert.push({
            account_id: accountId,
            facility_id: fac.id,
            sub_facility_name: getField(row, ['Sub-Facility', 'Sub Facility', 'Area']) || null,
            survey_method: method,
            survey_reason: reason,
            status: 'completed',
            inspector_name: inspector,
            additional_inspectors: [],
            survey_date: surveyDate,
            started_at: new Date(`${surveyDate}T08:00:00`).toISOString(),
            ended_at: new Date(`${surveyDate}T09:00:00`).toISOString(),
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
            sky_conditions: getField(row, ['Sky', 'Sky Conditions', 'Weather']) || 'Clear',
            deviated_from_plan: getField(row, ['Deviated', 'Deviation']).toLowerCase().startsWith('y'),
            deviation_justification: getField(row, ['Deviation Justification', 'Deviation Notes']) || null,
            leaks_found_count: parseOptionalNumber(getField(row, ['Leaks Found', 'Leak Count', 'Leaks'])) ?? 0,
            leaks_repaired_during_survey: parseOptionalNumber(getField(row, ['Leaks Repaired', 'Repaired'])) ?? 0,
            notes: getField(row, ['Notes', 'Comments', 'Observations']) || null,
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
        const { data: existingLeaks } = await supabase
          .from('ldar_leaks')
          .select('facility_id, leak_tag_id')
          .eq('account_id', accountId);

        const existingKeys = new Set(
          (existingLeaks || []).map(l => `${l.facility_id}|${(l.leak_tag_id || '').toLowerCase()}`),
        );

        const toInsert: Record<string, unknown>[] = [];
        let autoTagSeq = 1;

        for (const row of activeSheet.rows) {
          const rawFac = getField(row, ['Facility Name', 'Facility', 'Site Name', 'Site']);
          const rawCode = getField(row, ['Facility ID', 'Site ID', 'Camino ID']);
          const fac = resolveFacility(rawFac, rawCode);
          if (!fac) {
            skippedUnmatched++;
            continue;
          }

          const rawTag =
            getField(row, ['Leak Tag ID', 'Leak Tag', 'Tag ID', 'Leak ID', 'Tag #', 'Tag Number', 'ID']) ||
            `LTP-${Date.now().toString().slice(-4)}-${autoTagSeq++}`;
          const dedupeKey = `${fac.id}|${rawTag.toLowerCase()}`;
          if (existingKeys.has(dedupeKey)) {
            skippedDuplicates++;
            continue;
          }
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
            fac.ldar_applicable_regulations && fac.ldar_applicable_regulations.length > 0
              ? fac.ldar_applicable_regulations
              : ['EPA NSPS OOOOb'];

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
            gas_stream_type: getField(row, ['Gas Stream', 'Service', 'Stream']) || 'Sales Gas',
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
            faar_due_date: deadlines.faarDueDate,
            final_repair_due_date: deadlines.finalRepairDueDate,
            confirmation_due_date: deadlines.confirmationDueDate,
            first_attempt_date: firstAttemptDate,
            repaired_date: repairedDate,
            repair_method: getField(row, ['Repair Method', 'Repair Action']) || null,
            repair_attempts: [],
            confirmed_date: confirmedDate,
            confirmation_passed: status === 'repaired' ? true : null,
            dor_status: status === 'dor_approved' ? 'approved' : status === 'dor_pending' ? 'pending' : 'none',
            dor_reason_code: dorReason || null,
            dor_justification: getField(row, ['DOR Justification', 'Justification']) || null,
            dor_planned_shutdown_date: plannedShutdown,
            dor_extended_due_date: status === 'dor_approved' ? deadlines.dorExtendedDueDate : null,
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
                  {resultSummary.facilitiesUpdated > 0 && `${resultSummary.facilitiesUpdated} facility schedules rolled forward`}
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
                            {facilities
                              .filter(f => f.status !== 'sold')
                              .sort((a, b) => a.name.localeCompare(b.name))
                              .map(f => (
                                <option key={f.id} value={f.id}>
                                  {f.name}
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
              disabled={importing || !activeSheet || matchPreview.matchedRows === 0}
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
                    effectiveKind === 'surveys'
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
