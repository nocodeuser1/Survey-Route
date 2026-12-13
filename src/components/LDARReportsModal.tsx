import { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import {
  X,
  FileSpreadsheet,
  FileText,
  Download,
  ShieldCheck,
  Route,
  Loader2,
  Printer,
  Archive,
  Camera,
  Database,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import { fetchAllPages } from '../lib/fetchAllPages';
import {
  supabase,
  type Facility,
  type LDARSurvey,
  type LDARLeak,
  type LDAREquipmentCertification,
} from '../lib/supabase';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useAccount } from '../contexts/AccountContext';
import { useAuth } from '../contexts/AuthContext';
import { useFacilityIdLabel } from '../hooks/useFacilityIdLabel';
import {
  getFacilityLdarCompliance,
  LDAR_FREQUENCY_LABELS,
  calculateSubpartWLeakPeriodEmissions,
  estimateLeakEmissions,
  getLeakStatusMeta,
} from '../utils/ldar';
import { toCsv } from '../utils/csv';

interface LDARReportsModalProps {
  isOpen: boolean;
  onClose: () => void;
  scopedFacilities: Facility[];
  /** Every facility in the account, sold ones included. Sold facilities
   *  that have LDAR records are added to reports (history belongs to them)
   *  unless the user picked a specific selection. */
  allFacilities?: Facility[];
  usingSelection: boolean;
  accountId: string;
  isBulkDownloading?: boolean;
  onBulkDownloadPaths?: () => void;
  onBulkDownloadPlans?: () => void;
}

type GeneralReportKind =
  | 'survey_master'
  | 'inspection_log'
  | 'verification_check'
  | 'leak_master'
  | 'dor_log'
  | 'leak_punchlist'
  | 'equipment_qa'
  | 'survey_summary'
  | 'master_log';

function sanitizePathSegment(raw: string): string {
  return (raw || 'unnamed')
    .replace(/[/\\:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}

function guessExtFromUrl(url: string, fallback: string): string {
  const clean = url.split('?')[0];
  const m = clean.match(/\.([a-zA-Z0-9]{2,5})$/);
  return m ? m[1].toLowerCase() : fallback;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export default function LDARReportsModal({
  isOpen,
  onClose,
  scopedFacilities: scopedFacilitiesProp,
  allFacilities = [],
  usingSelection,
  accountId,
  isBulkDownloading = false,
  onBulkDownloadPaths,
  onBulkDownloadPlans,
}: LDARReportsModalProps) {
  const { darkMode } = useDarkMode();
  const { isAgencyAdmin, accountRole } = useAccount();
  const { supabaseUser, user: authProfile } = useAuth();
  const isAccountAdmin = isAgencyAdmin || accountRole === 'account_admin';
  const authUserId = supabaseUser?.id ?? authProfile?.authUserId ?? null;
  const facilityIdLabel = useFacilityIdLabel();

  const currentYear = new Date().getFullYear();
  const [reportingYear, setReportingYear] = useState<number>(currentYear);
  const [exportFormat, setExportFormat] = useState<'xlsx' | 'csv' | 'html'>('xlsx');
  const [periodScope, setPeriodScope] = useState<'all' | 'year'>('all');
  const [surveys, setSurveys] = useState<LDARSurvey[]>([]);
  const [leaks, setLeaks] = useState<LDARLeak[]>([]);
  const [equipment, setEquipment] = useState<LDAREquipmentCertification[]>([]);
  const [companyName, setCompanyName] = useState('Operator');
  const [loading, setLoading] = useState(true);
  const [bundlingMedia, setBundlingMedia] = useState(false);
  const [mediaProgress, setMediaProgress] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    setLoading(true);
    Promise.all([
      fetchAllPages<LDARSurvey>(() =>
        supabase.from('ldar_surveys').select('*').eq('account_id', accountId)
          .order('survey_date', { ascending: false }).order('id'),
      ),
      fetchAllPages<LDARLeak>(() =>
        supabase.from('ldar_leaks').select('*').eq('account_id', accountId)
          .order('detected_at', { ascending: false }).order('id'),
      ),
      supabase.from('ldar_equipment_certifications').select('*').eq('account_id', accountId),
      supabase.from('accounts').select('company_name, account_name').eq('id', accountId).maybeSingle(),
    ])
      .then(([sRes, lRes, eRes, aRes]) => {
        if (sRes.data) setSurveys(sRes.data as LDARSurvey[]);
        if (lRes.data) setLeaks(lRes.data as LDARLeak[]);
        if (eRes.data) setEquipment(eRes.data as LDAREquipmentCertification[]);
        if (aRes.data) setCompanyName(aRes.data.company_name || aRes.data.account_name || 'Operator');
      })
      .finally(() => setLoading(false));
  }, [isOpen, accountId]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  // Sold facilities with LDAR history ride along so multi-year reports and
  // the annual OOOOa/OOOOb submissions still include sites that were retired
  // or sold after the reporting period.
  const scopedFacilities = useMemo(() => {
    if (usingSelection) return scopedFacilitiesProp;
    const ids = new Set(scopedFacilitiesProp.map(f => f.id));
    const withHistory = new Set<string>();
    for (const sv of surveys) withHistory.add(sv.facility_id);
    for (const l of leaks) withHistory.add(l.facility_id);
    const extra = allFacilities.filter(
      f => f.status === 'sold' && !ids.has(f.id) && withHistory.has(f.id),
    );
    return extra.length ? [...scopedFacilitiesProp, ...extra] : scopedFacilitiesProp;
  }, [usingSelection, scopedFacilitiesProp, allFacilities, surveys, leaks]);
  const soldWithHistoryCount = scopedFacilities.length - scopedFacilitiesProp.length;

  const visibleSurveys = useMemo(
    () =>
      surveys.filter(
        s => s.status !== 'draft' || isAccountAdmin || !s.created_by || s.created_by === authUserId,
      ),
    [surveys, isAccountAdmin, authUserId],
  );

  const scopedIds = useMemo(() => new Set(scopedFacilities.map(f => f.id)), [scopedFacilities]);
  const facMap = useMemo(() => new Map(scopedFacilities.map(f => [f.id, f])), [scopedFacilities]);
  const scopedSurveys = useMemo(() => {
    const base = visibleSurveys.filter(s => scopedIds.has(s.facility_id));
    if (periodScope === 'year') {
      const prefix = `${reportingYear}-`;
      return base.filter(s => s.survey_date?.startsWith(prefix));
    }
    return base;
  }, [visibleSurveys, scopedIds, periodScope, reportingYear]);

  const scopedLeaks = useMemo(() => {
    const base = leaks.filter(l => scopedIds.has(l.facility_id));
    if (periodScope === 'year') {
      const prefix = `${reportingYear}-`;
      return base.filter(l => l.detected_at?.startsWith(prefix));
    }
    return base;
  }, [leaks, scopedIds, periodScope, reportingYear]);

  const completedScopedSurveys = useMemo(
    () => scopedSurveys.filter(s => s.status === 'completed'),
    [scopedSurveys],
  );
  const allScopedSurveys = useMemo(
    () => visibleSurveys.filter(s => scopedIds.has(s.facility_id) && s.status === 'completed'),
    [visibleSurveys, scopedIds],
  );
  const allScopedLeaks = useMemo(
    () => leaks.filter(l => scopedIds.has(l.facility_id)),
    [leaks, scopedIds],
  );

  const mediaAttachmentsCount = useMemo(() => {
    let count = 0;
    for (const s of scopedSurveys) {
      if (s.site_photo_url) count++;
    }
    for (const l of scopedLeaks) {
      if (l.optical_photo_url) count++;
      if (l.infrared_photo_url) count++;
      if (l.infrared_video_url) count++;
    }
    return count;
  }, [scopedSurveys, scopedLeaks]);

  if (!isOpen) return null;

  const pathPdfCount = scopedFacilities.filter(
    f => f.ldar_observation_path_data?.annotated_pdf_url,
  ).length;
  const sitePlanPdfCount = scopedFacilities.filter(f => f.ldar_site_plan_url).length;

  // Regulatory EPA CEDRI Export (OOOOa: Aug 2 prevYr – Aug 1 yr | OOOOb: May 7 prevYr – May 6 yr)
  const handleExportCedriWorkbook = (rule: 'OOOOa' | 'OOOOb' | 'SubpartW') => {
    const startIso =
      rule === 'OOOOa'
        ? `${reportingYear - 1}-08-02`
        : rule === 'OOOOb'
          ? `${reportingYear - 1}-05-07`
          : `${reportingYear}-01-01`;
    const endIso =
      rule === 'OOOOa'
        ? `${reportingYear}-08-01`
        : rule === 'OOOOb'
          ? `${reportingYear}-05-06`
          : `${reportingYear}-12-31`;

    // OOOOa / OOOOb submissions only cover work done under that rule. A
    // survey's own regulations win (imported history records them); else
    // the facility's; a record with neither is kept so nothing goes missing.
    const ruleCode = rule === 'OOOOa' ? 'EPA NSPS OOOOa' : rule === 'OOOOb' ? 'EPA NSPS OOOOb' : null;
    const underRule = (own: string[] | null | undefined, facilityId: string) => {
      if (!ruleCode) return true;
      const regs = own && own.length ? own : facMap.get(facilityId)?.ldar_applicable_regulations || [];
      return regs.length === 0 || regs.includes(ruleCode);
    };
    const periodSurveys = allScopedSurveys.filter(
      s => s.survey_date >= startIso && s.survey_date <= endIso && underRule(s.regulations, s.facility_id),
    );
    const periodLeaks =
      rule === 'SubpartW'
        ? allScopedLeaks.filter(
            l =>
              underRule(l.applicable_regulations, l.facility_id) &&
              calculateSubpartWLeakPeriodEmissions(l, reportingYear).activeInPeriod,
          )
        : allScopedLeaks.filter(
            l =>
              l.detected_at >= startIso &&
              l.detected_at <= endIso &&
              underRule(l.applicable_regulations, l.facility_id),
          );
    const periodFacilityIds = new Set([
      ...periodSurveys.map(s => s.facility_id),
      ...periodLeaks.map(l => l.facility_id),
    ]);
    // Facilities in the submission: any with records under the rule in the
    // period, plus active ones the rule applies to (even with no surveys).
    const ruleFacilities = scopedFacilities.filter(
      f =>
        periodFacilityIds.has(f.id) ||
        (f.status !== 'sold' &&
          (!ruleCode ||
            !(f.ldar_applicable_regulations && f.ldar_applicable_regulations.length) ||
            f.ldar_applicable_regulations.includes(ruleCode))),
    );

    const wb = XLSX.utils.book_new();
    const programLabel =
      rule === 'SubpartW' ? 'EPA 40 CFR Part 98 Subpart W (GHGRP)' : `EPA NSPS ${rule}`;

    // Sheet 1: Facility Information
    const facRows = ruleFacilities.map(f => {
      const comp = getFacilityLdarCompliance(f);
      return {
        Operator_Name: companyName,
        Reporting_Program: programLabel,
        Reporting_Period_Start: startIso,
        Reporting_Period_End: endIso,
        Facility_Name: f.name,
        [facilityIdLabel.long.replace(/\s+/g, '_')]: f.camino_facility_id || '',
        County: f.county || '',
        State: f.state_code || '',
        Latitude: f.latitude ?? '',
        Longitude: f.longitude ?? '',
        First_Production_Date: f.first_prod_date || '',
        Facility_Type: f.ldar_facility_type || 'Well Site',
        Survey_Frequency: LDAR_FREQUENCY_LABELS[comp.frequency],
        Primary_Method: comp.method,
        Planned_Shutdown_Date: f.ldar_planned_shutdown_date || '',
      };
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(facRows), '1_Facility_Info');

    // Sheet 2: Fugitive Emissions Surveys
    const surveyRows = periodSurveys.map(s => {
      const f = facMap.get(s.facility_id);
      return {
        Facility_Name: f?.name || '',
        Facility_ID: f?.camino_facility_id || '',
        Sub_Facility: s.sub_facility_name || 'Whole Site',
        Survey_Date: s.survey_date,
        Method: s.survey_method,
        Reason: s.survey_reason,
        Lead_Inspector: s.inspector_name,
        Instrument_Model: s.camera_model || '',
        Instrument_Serial: s.camera_serial || '',
        Temp_Start_F: s.temp_start_f ?? '',
        Temp_End_F: s.temp_end_f ?? '',
        Wind_Avg_MPH: s.wind_speed_avg_mph ?? '',
        Wind_Max_MPH: s.wind_speed_max_mph ?? '',
        Sky_Conditions: s.sky_conditions || '',
        Leaks_Found: s.leaks_found_count,
        Deviated_From_Plan: s.deviated_from_plan ? 'YES' : 'NO',
        Deviation_Justification: s.deviation_justification || '',
      };
    });
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(surveyRows.length ? surveyRows : [{ Note: `No surveys logged in ${startIso} to ${endIso}` }]),
      '2_Fugitive_Surveys',
    );

    // Sheet 3: Leaks & Repairs (with actual Calendar-Year leaking hours & Subpart W Equation W-30 emissions for SubpartW)
    const leakRows = periodLeaks.map(l => {
      const f = facMap.get(l.facility_id);
      const em = estimateLeakEmissions({
        componentType: l.component_type,
        flowRateValue: l.flow_rate_value,
        flowRateUnit: l.flow_rate_unit,
      });
      const sw = rule === 'SubpartW' ? calculateSubpartWLeakPeriodEmissions(l, reportingYear) : null;
      return {
        Facility_Name: f?.name || '',
        Leak_Tag_ID: l.leak_tag_id,
        Date_Detected: l.detected_at,
        Detection_Method: l.detection_method,
        Equipment_Unit: l.equipment_unit || '',
        Component_Type: l.component_type,
        Component_SubType: l.component_subtype || '',
        Size: l.component_size || '',
        Stream: l.gas_stream_type || '',
        Status: getLeakStatusMeta(l.status).label,
        First_Attempt_Due: l.faar_due_date || '',
        First_Attempt_Date: l.first_attempt_date || '',
        Final_Repair_Due: l.final_repair_due_date || '',
        Repaired_Date: l.repaired_date || '',
        Repair_Method: l.repair_method || '',
        Confirmed_Date: l.confirmed_date || '',
        Confirmation_Method: l.confirmation_method || '',
        Confirmation_Reading: l.confirmation_reading ?? '',
        Est_Flow_SCFH: em.scfh,
        ...(sw
          ? {
              CY_Period_Start: sw.effectiveStartIso || '',
              CY_Period_End: sw.effectiveEndIso || '',
              Leaking_Hours_CY: sw.leakingHours,
              Period_Total_Gas_SCF: sw.periodTotalGasScf,
              Period_CH4_SCF: sw.periodCh4Scf,
              Period_CH4_MT: sw.periodCh4Mt,
              Period_CO2e_MT: sw.periodCo2eMt,
              Annualized_Rate_MT_CO2e_Yr: em.mtCo2ePerYear,
            }
          : {
              Est_MT_CO2e_Yr: em.mtCo2ePerYear,
            }),
      };
    });
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(leakRows.length ? leakRows : [{ Note: 'Zero fugitive leaks recorded in reporting window' }]),
      '3_Leaks_And_Repairs',
    );

    if (rule === 'SubpartW') {
      const ghgSummaryByFacility = ruleFacilities.map(f => {
        const facLeaks = periodLeaks.filter(l => l.facility_id === f.id);
        let totalHours = 0;
        let totalCh4Scf = 0;
        let totalCh4Mt = 0;
        let totalCo2eMt = 0;
        for (const l of facLeaks) {
          const sw = calculateSubpartWLeakPeriodEmissions(l, reportingYear);
          totalHours += sw.leakingHours;
          totalCh4Scf += sw.periodCh4Scf;
          totalCh4Mt += sw.periodCh4Mt;
          totalCo2eMt += sw.periodCo2eMt;
        }
        return {
          Reporting_Year: reportingYear,
          Facility_Name: f.name,
          Facility_ID: f.camino_facility_id || '',
          Active_Leaks_In_CY: facLeaks.length,
          Total_Leaking_Hours_CY: totalHours,
          Total_CH4_SCF: Number(totalCh4Scf.toFixed(2)),
          Total_CH4_Metric_Tons: Number(totalCh4Mt.toFixed(4)),
          Total_CO2e_Metric_Tons: Number(totalCo2eMt.toFixed(3)),
        };
      });
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          ghgSummaryByFacility.length
            ? ghgSummaryByFacility
            : [{ Note: `No Subpart W facility records for CY ${reportingYear}` }],
        ),
        '5_Subpart_W_GHG_Summary',
      );
    }

    // Sheet 4: Delay of Repair (DOR) active during the reporting period
    const dorRows = allScopedLeaks
      .filter(
        l =>
          l.dor_status !== 'none' &&
          underRule(l.applicable_regulations, l.facility_id) &&
          l.detected_at <= endIso &&
          (!l.confirmed_date || l.confirmed_date >= startIso),
      )
      .map(l => ({
        Facility_Name: facMap.get(l.facility_id)?.name || '',
        Leak_Tag_ID: l.leak_tag_id,
        Component_Type: l.component_type,
        Date_Detected: l.detected_at,
        DOR_Status: l.dor_status.toUpperCase(),
        Reason_Code: l.dor_reason_code || '',
        Technical_Justification: l.dor_justification || '',
        Parts_PO_Number: l.dor_parts_order_number || '',
        Parts_ETA: l.dor_parts_eta || '',
        Planned_Shutdown_FSD: l.dor_planned_shutdown_date || '',
        Extended_Deadline: l.dor_extended_due_date || '',
        Reviewed_By: l.dor_reviewed_by || '',
      }));
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(dorRows.length ? dorRows : [{ Note: 'No Delay of Repair (DOR) components' }]),
      '4_Delay_Of_Repair',
    );

    // Sheet 5: Deviations & Appendix K QA
    if (rule === 'OOOOb') {
      const qaRows = periodSurveys.map(s => ({
        Survey_Date: s.survey_date,
        Facility_Name: facMap.get(s.facility_id)?.name || '',
        Inspector: s.inspector_name,
        Camera_Model: s.camera_model || '',
        Camera_Serial: s.camera_serial || '',
        Daily_QA_Passed: s.daily_qa_completed ? 'PASS' : 'FAIL',
        QA_Mode: s.daily_qa_mode || 'operating_envelope',
        Delta_T_F: s.delta_t_f ?? '',
        Max_Viewing_Dist_Ft: s.max_viewing_distance_ft ?? '',
        QA_Flow_Rate_g_hr: s.qa_gas_flow_rate_ghr ?? '',
        QA_Video_Ref: s.qa_video_reference || '',
      }));
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(qaRows.length ? qaRows : [{ Note: 'No OGI QA records in period' }]),
        '5_Appendix_K_Camera_QA',
      );
    }

    const fileName = `EPA_${rule}_CEDRI_Report_${reportingYear}_${companyName.replace(/\s+/g, '_')}.xlsx`;
    XLSX.writeFile(wb, fileName);
  };

  // Operational LDAR General Reports Exporter (9 operational report formats)
  const handleExportGeneralReport = (kind: GeneralReportKind) => {
    // Master Consolidated Log in Excel outputs a complete 5-tab workbook
    if (kind === 'master_log' && exportFormat === 'xlsx') {
      const wb = XLSX.utils.book_new();
      const facSheet = scopedFacilities.map(f => {
        const comp = getFacilityLdarCompliance(f);
        return {
          Facility_Name: f.name,
          Facility_ID: f.camino_facility_id || '',
          County: f.county || '',
          State: f.state_code || '',
          Basin_Region: f.ldar_region_basin || '',
          Facility_Type: f.ldar_facility_type || 'Well Site',
          Regulations: (f.ldar_applicable_regulations || []).join('; '),
          Frequency: LDAR_FREQUENCY_LABELS[comp.frequency],
          Method: comp.method,
          Schedule_Status: comp.label,
          Last_Survey: comp.lastSurveyDate || '',
          Next_Due: comp.nextDueDate || '',
          Days_Remaining: comp.daysUntilDue ?? '',
          Open_Leaks: comp.openLeaksCount,
          DOR_Leaks: comp.dorLeaksCount,
          Planned_Shutdown: f.ldar_planned_shutdown_date || '',
          Site_Plan: comp.sitePlanState,
        };
      });
      const survSheet = scopedSurveys.map(s => ({
        Survey_Date: s.survey_date,
        Facility_Name: facMap.get(s.facility_id)?.name || '',
        Sub_Facility: s.sub_facility_name || 'Whole Site',
        Method: s.survey_method,
        Reason: s.survey_reason,
        Status: s.status,
        Inspector: s.inspector_name,
        Camera_Model: s.camera_model || '',
        Camera_Serial: s.camera_serial || '',
        Daily_QA: s.daily_qa_completed ? 'PASS' : 'FAIL',
        Temp_Start_F: s.temp_start_f ?? '',
        Temp_End_F: s.temp_end_f ?? '',
        Wind_Avg_MPH: s.wind_speed_avg_mph ?? '',
        Wind_Max_MPH: s.wind_speed_max_mph ?? '',
        Sky: s.sky_conditions || '',
        Leaks_Found: s.leaks_found_count,
        Deviated: s.deviated_from_plan ? 'YES' : 'NO',
        Regulations: (s.regulations || []).join('; '),
        Additional_Inspectors: (s.additional_inspectors || []).join('; '),
        Source_Survey_Ref: s.external_ref ? `${s.external_source || ''} ${s.external_ref}`.trim() : '',
        Notes: s.notes || '',
      }));
      const leakSheet = scopedLeaks.map(l => ({
        Leak_Tag_ID: l.leak_tag_id,
        Facility_Name: facMap.get(l.facility_id)?.name || '',
        Stage: getLeakStatusMeta(l.status).label,
        Detected_Date: l.detected_at,
        Method: l.detection_method,
        Equipment_Unit: l.equipment_unit || '',
        Component: l.component_type,
        SubType: l.component_subtype || '',
        Size: l.component_size || '',
        FAAR_Due: l.faar_due_date || '',
        First_Attempt: l.first_attempt_date || '',
        Final_Repair_Due: l.final_repair_due_date || '',
        Repaired_Date: l.repaired_date || '',
        Confirmed_Date: l.confirmed_date || '',
        DOR_Status: l.dor_status,
        Repair_Method: l.repair_method || '',
        Confirmation_Method: l.confirmation_method || '',
        Original_Tag: l.original_tag || '',
        Source_Leak_Ref: l.external_ref ? `${l.external_source || ''} ${l.external_ref}`.trim() : '',
        Optical_Photo: l.optical_photo_url || '',
        IR_Photo: l.infrared_photo_url || '',
        IR_Video: l.infrared_video_url || '',
      }));
      const dorSheet = scopedLeaks
        .filter(l => l.dor_status !== 'none')
        .map(l => ({
          Leak_Tag_ID: l.leak_tag_id,
          Facility_Name: facMap.get(l.facility_id)?.name || '',
          DOR_Status: l.dor_status.toUpperCase(),
          Reason_Code: l.dor_reason_code || '',
          Justification: l.dor_justification || '',
          Parts_PO: l.dor_parts_order_number || '',
          Parts_ETA: l.dor_parts_eta || '',
          Planned_Shutdown: l.dor_planned_shutdown_date || '',
          Extended_Due: l.dor_extended_due_date || '',
          Reviewed_By: l.dor_reviewed_by || '',
        }));
      const eqSheet = equipment.map(eq => ({
        Category: eq.item_category,
        Name: eq.name,
        Model: eq.model || '',
        Serial_Number: eq.serial_number || '',
        Assigned_To: eq.assigned_to || '',
        Expiration_Date: eq.expiration_date || '',
        Last_Daily_QA: eq.daily_qa_verified_date || '',
        Status: eq.status,
      }));

      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(facSheet.length ? facSheet : [{ Note: 'No facilities' }]), '1_Facilities');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(survSheet.length ? survSheet : [{ Note: 'No surveys' }]), '2_Surveys');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(leakSheet.length ? leakSheet : [{ Note: 'No leaks' }]), '3_Leaks');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dorSheet.length ? dorSheet : [{ Note: 'No DOR records' }]), '4_DOR');
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(eqSheet.length ? eqSheet : [{ Note: 'No equipment' }]), '5_Equipment_QA');
      const scopeTag = periodScope === 'year' ? `_CY${reportingYear}` : '_AllTime';
      XLSX.writeFile(wb, `LDAR_Master_Consolidated_Log${scopeTag}_${sanitizePathSegment(companyName)}.xlsx`);
      return;
    }

    let title = '';
    let rows: Array<Record<string, unknown>> = [];

    if (kind === 'survey_master') {
      title = 'LDAR_Survey_Master_Log';
      rows = scopedSurveys.map(s => {
        const f = facMap.get(s.facility_id);
        return {
          Survey_Date: s.survey_date,
          Facility_Name: f?.name || '',
          Facility_ID: f?.camino_facility_id || '',
          Sub_Facility: s.sub_facility_name || 'Whole Site',
          Method: s.survey_method,
          Reason: s.survey_reason,
          Status: s.status,
          Inspector: s.inspector_name,
          Camera_Model: s.camera_model || '',
          Camera_Serial: s.camera_serial || '',
          Daily_QA_Passed: s.daily_qa_completed ? 'Yes' : 'No',
          Leaks_Found: s.leaks_found_count,
          Repaired_On_Site: s.leaks_repaired_during_survey,
          Regulations: (s.regulations || []).join('; '),
          Additional_Inspectors: (s.additional_inspectors || []).join('; '),
          Source_Survey_Ref: s.external_ref ? `${s.external_source || ''} ${s.external_ref}`.trim() : '',
          Notes: s.notes || '',
        };
      });
    } else if (kind === 'inspection_log') {
      title = 'LDAR_Inspection_Weather_And_Deviations_Log';
      rows = completedScopedSurveys.map(s => {
        const f = facMap.get(s.facility_id);
        return {
          Survey_Date: s.survey_date,
          Facility_Name: f?.name || '',
          Facility_ID: f?.camino_facility_id || '',
          Method: s.survey_method,
          Started_At: s.started_at ? new Date(s.started_at).toLocaleString() : '',
          Ended_At: s.ended_at ? new Date(s.ended_at).toLocaleString() : '',
          Inspector: s.inspector_name,
          Temp_Start_F: s.temp_start_f ?? '',
          Temp_End_F: s.temp_end_f ?? '',
          Humidity_Pct: s.humidity_pct ?? '',
          Wind_Avg_MPH: s.wind_speed_avg_mph ?? '',
          Wind_Max_MPH: s.wind_speed_max_mph ?? '',
          Wind_Direction: s.wind_direction || '',
          Sky_Conditions: s.sky_conditions || '',
          Daily_QA_Mode: s.daily_qa_mode || 'operating_envelope',
          Daily_QA_Passed: s.daily_qa_completed ? 'PASS' : 'FAIL',
          Deviated_From_Plan: s.deviated_from_plan ? 'YES' : 'NO',
          Deviation_Justification: s.deviation_justification || '',
          Leaks_Found: s.leaks_found_count,
          Notes: s.notes || '',
        };
      });
    } else if (kind === 'verification_check') {
      title = 'LDAR_Appendix_K_Daily_QA_Verification_Log';
      rows = completedScopedSurveys.map(s => ({
        Date: s.survey_date,
        Facility_Name: facMap.get(s.facility_id)?.name || '',
        Inspector: s.inspector_name,
        Method: s.survey_method,
        Instrument_Model: s.camera_model || '',
        Instrument_Serial: s.camera_serial || '',
        Daily_QA_Result: s.daily_qa_completed ? 'PASS' : 'FAIL',
        Verification_Mode: s.daily_qa_mode || 'operating_envelope',
        Delta_T_F: s.delta_t_f ?? '',
        Max_Viewing_Distance_Ft: s.max_viewing_distance_ft ?? '',
        QA_Gas_Flow_Rate_g_hr: s.qa_gas_flow_rate_ghr ?? '',
        QA_Video_Reference: s.qa_video_reference || '',
        Ambient_Temp_F: s.temp_start_f ?? '',
        Wind_Avg_MPH: s.wind_speed_avg_mph ?? '',
      }));
    } else if (kind === 'master_log') {
      title = 'LDAR_Master_Consolidated_Summary';
      rows = scopedFacilities.map(f => {
        const comp = getFacilityLdarCompliance(f);
        const facSurveys = completedScopedSurveys.filter(s => s.facility_id === f.id);
        const facLeaks = scopedLeaks.filter(l => l.facility_id === f.id);
        return {
          Facility_Name: f.name,
          Facility_ID: f.camino_facility_id || '',
          County: f.county || '',
          State: f.state_code || '',
          Regulations: (f.ldar_applicable_regulations || []).join('; '),
          Frequency: LDAR_FREQUENCY_LABELS[comp.frequency],
          Method: comp.method,
          Status: comp.label,
          Last_Survey: comp.lastSurveyDate || '',
          Next_Due: comp.nextDueDate || '',
          Total_Surveys: facSurveys.length,
          Total_Leaks: facLeaks.length,
          Open_Leaks: comp.openLeaksCount,
          DOR_Leaks: comp.dorLeaksCount,
          Site_Plan: comp.sitePlanState,
        };
      });
    } else if (kind === 'leak_master' || kind === 'leak_punchlist') {
      title = kind === 'leak_punchlist' ? 'LDAR_Open_Leak_Repair_Punchlist' : 'LDAR_Leak_Master_History';
      const source = kind === 'leak_punchlist' ? scopedLeaks.filter(l => l.status !== 'repaired') : scopedLeaks;
      rows = source.map(l => {
        const f = facMap.get(l.facility_id);
        return {
          Leak_Tag_ID: l.leak_tag_id,
          Facility_Name: f?.name || '',
          Facility_ID: f?.camino_facility_id || '',
          Stage: getLeakStatusMeta(l.status).label,
          Detected_Date: l.detected_at,
          Equipment_Unit: l.equipment_unit || '',
          Component_Type: l.component_type,
          Sub_Type: l.component_subtype || '',
          Size: l.component_size || '',
          Location_Description: l.location_description || '',
          FAAR_Due: l.faar_due_date || '',
          Final_Repair_Due: l.final_repair_due_date || '',
          Confirmation_Due: l.confirmation_due_date || '',
          Repaired_Date: l.repaired_date || '',
          Confirmed_Date: l.confirmed_date || '',
          Repair_Method: l.repair_method || '',
          Confirmation_Method: l.confirmation_method || '',
          Original_Tag: l.original_tag || '',
          Source_Leak_Ref: l.external_ref ? `${l.external_source || ''} ${l.external_ref}`.trim() : '',
          Latitude: l.latitude ?? f?.latitude ?? '',
          Longitude: l.longitude ?? f?.longitude ?? '',
        };
      });
    } else if (kind === 'dor_log') {
      title = 'LDAR_Delay_Of_Repair_Log';
      rows = scopedLeaks
        .filter(l => l.dor_status !== 'none')
        .map(l => ({
          Leak_Tag_ID: l.leak_tag_id,
          Facility_Name: facMap.get(l.facility_id)?.name || '',
          DOR_Status: l.dor_status.toUpperCase(),
          Reason_Code: l.dor_reason_code || '',
          Justification: l.dor_justification || '',
          Parts_Order_Number: l.dor_parts_order_number || '',
          Parts_ETA: l.dor_parts_eta || '',
          Planned_Shutdown_FSD: l.dor_planned_shutdown_date || '',
          Extended_Due_Date: l.dor_extended_due_date || '',
          Reviewed_By: l.dor_reviewed_by || '',
        }));
    } else if (kind === 'equipment_qa') {
      title = 'LDAR_Equipment_And_QA_Verification_Log';
      rows = equipment.map(eq => ({
        Category: eq.item_category,
        Name: eq.name,
        Model: eq.model || '',
        Serial_Number: eq.serial_number || '',
        Assigned_To: eq.assigned_to || '',
        Expiration_Date: eq.expiration_date || '',
        Last_Daily_QA_Verified: eq.daily_qa_verified_date || '',
        Status: eq.status,
      }));
    } else {
      title = 'LDAR_Survey_Schedule_Compliance_Summary';
      rows = scopedFacilities.map(f => {
        const comp = getFacilityLdarCompliance(f);
        return {
          Facility_Name: f.name,
          Facility_ID: f.camino_facility_id || '',
          County: f.county || '',
          Frequency: LDAR_FREQUENCY_LABELS[comp.frequency],
          Method: comp.method,
          Schedule_Status: comp.label,
          Last_Survey_Date: comp.lastSurveyDate || '',
          Earliest_Window_Start: comp.windowStartDate || '',
          Next_Hard_Due_Date: comp.nextDueDate || '',
          Days_Remaining: comp.daysUntilDue ?? '',
          Open_Leaks: comp.openLeaksCount,
          DOR_Leaks: comp.dorLeaksCount,
          Site_Plan_Status: comp.sitePlanState,
        };
      });
    }

    if (rows.length === 0) {
      rows = [{ Status: 'No records found matching current scope' }];
    }

    if (exportFormat === 'html') {
      const headers = Object.keys(rows[0]);
      const safeTitle = escapeHtml(title.replace(/_/g, ' '));
      const safeCompany = escapeHtml(companyName);
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 32px; color: #111827; }
    .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 18px; }
    .print-btn { background: #0f766e; color: #fff; border: none; border-radius: 8px; padding: 8px 16px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .print-btn:hover { background: #115e59; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    p { font-size: 12px; color: #6b7280; margin: 0; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { background: #0f766e; color: #fff; text-align: left; padding: 8px; }
    td { border-bottom: 1px solid #e5e7eb; padding: 7px 8px; }
    tr:nth-child(even) td { background: #f9fafb; }
    @media print { body { padding: 0; } .print-btn { display: none; } }
  </style>
</head>
<body>
  <div class="toolbar">
    <div>
      <h1>${safeCompany} — ${safeTitle}</h1>
      <p>Generated ${escapeHtml(new Date().toLocaleString())} · Scope: ${scopedFacilities.length} facilities</p>
    </div>
    <button class="print-btn" onclick="window.print()">Print / Save as PDF</button>
  </div>
  <table>
    <thead><tr>${headers.map(h => `<th>${escapeHtml(h.replace(/_/g, ' '))}</th>`).join('')}</tr></thead>
    <tbody>
      ${rows
        .map(r => `<tr>${headers.map(h => `<td>${escapeHtml(r[h])}</td>`).join('')}</tr>`)
        .join('')}
    </tbody>
  </table>
</body>
</html>`;
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (!win) {
        const link = document.createElement('a');
        link.href = url;
        link.download = `${title}.html`;
        link.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return;
    }

    if (exportFormat === 'csv') {
      const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
      const textCols = new Set<number>();
      headers.forEach((h, idx) => {
        const sample = rows.find(r => r[h] !== '' && r[h] !== null && r[h] !== undefined)?.[h];
        if (typeof sample !== 'number') {
          textCols.add(idx);
        }
      });
      const matrix: unknown[][] =
        headers.length > 0
          ? [headers, ...rows.map(r => headers.map(h => r[h] ?? ''))]
          : [];
      const csv = toCsv(matrix, textCols);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${title}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } else {
      const ws = XLSX.utils.json_to_sheet(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Report');
      XLSX.writeFile(wb, `${title}.xlsx`);
    }
  };

  // Survey Details Report + Bundled Leak Optical/IR Photos & IR Videos (ZIP)
  const handleExportMediaPackZip = async () => {
    setBundlingMedia(true);
    setMediaError(null);
    setMediaProgress('Building survey & leak details report...');
    try {
      const zip = new JSZip();
      const mediaFolder = zip.folder('media');

      interface MediaJob {
        key: string;
        url: string;
        relPath: string;
        isVideo: boolean;
      }
      const jobs: MediaJob[] = [];
      const leakMediaMap = new Map<string, { optical?: string; irPhoto?: string; irVideo?: string }>();
      const surveyPhotoMap = new Map<string, string>();

      for (const s of scopedSurveys) {
        if (!s.site_photo_url) continue;
        const facSlug = sanitizePathSegment(facMap.get(s.facility_id)?.name || s.facility_id);
        const ext = guessExtFromUrl(s.site_photo_url, 'jpg');
        const relPath = `media/${facSlug}/Survey_${s.survey_date}_${s.id.slice(0, 6)}_site.${ext}`;
        jobs.push({ key: `s:${s.id}`, url: s.site_photo_url, relPath, isVideo: false });
      }

      for (const l of scopedLeaks) {
        const facSlug = sanitizePathSegment(facMap.get(l.facility_id)?.name || l.facility_id);
        const tagSlug = `${sanitizePathSegment(l.leak_tag_id || 'leak')}_${l.id.slice(0, 6)}`;
        if (l.optical_photo_url) {
          const ext = guessExtFromUrl(l.optical_photo_url, 'jpg');
          jobs.push({
            key: `l:${l.id}:optical`,
            url: l.optical_photo_url,
            relPath: `media/${facSlug}/${tagSlug}_optical.${ext}`,
            isVideo: false,
          });
        }
        if (l.infrared_photo_url) {
          const ext = guessExtFromUrl(l.infrared_photo_url, 'jpg');
          jobs.push({
            key: `l:${l.id}:irPhoto`,
            url: l.infrared_photo_url,
            relPath: `media/${facSlug}/${tagSlug}_infrared.${ext}`,
            isVideo: false,
          });
        }
        if (l.infrared_video_url) {
          const ext = guessExtFromUrl(l.infrared_video_url, 'mp4');
          jobs.push({
            key: `l:${l.id}:irVideo`,
            url: l.infrared_video_url,
            relPath: `media/${facSlug}/${tagSlug}_ir_video.${ext}`,
            isVideo: true,
          });
        }
      }

      let downloaded = 0;
      let failed = 0;
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        setMediaProgress(`Downloading media ${i + 1} of ${jobs.length}...`);
        try {
          const res = await fetch(job.url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const subPath = job.relPath.replace(/^media\//, '');
          mediaFolder?.file(subPath, blob);
          downloaded++;
          if (job.key.startsWith('s:')) {
            surveyPhotoMap.set(job.key.slice(2), job.relPath);
          } else {
            const [, leakId, field] = job.key.split(':');
            const entry = leakMediaMap.get(leakId) || {};
            if (field === 'optical') entry.optical = job.relPath;
            if (field === 'irPhoto') entry.irPhoto = job.relPath;
            if (field === 'irVideo') entry.irVideo = job.relPath;
            leakMediaMap.set(leakId, entry);
          }
        } catch {
          failed++;
        }
      }

      setMediaProgress('Generating printable HTML Survey & Leak Details Report...');
      const scopeLabel = periodScope === 'year' ? `Calendar Year ${reportingYear}` : 'All Time';
      const surveyCardsHtml = completedScopedSurveys
        .map(s => {
          const facName = facMap.get(s.facility_id)?.name || 'Facility';
          const linkedLeaks = scopedLeaks.filter(
            l => l.survey_id === s.id || (l.facility_id === s.facility_id && l.detected_at === s.survey_date),
          );
          const photoRel = surveyPhotoMap.get(s.id);
          return `<div class="card">
            <div class="card-head">
              <div><strong>${escapeHtml(facName)}</strong> · ${escapeHtml(s.survey_date)} (${escapeHtml(s.survey_method)} — ${escapeHtml(s.survey_reason)})</div>
              <span class="badge">${s.leaks_found_count} Leak${s.leaks_found_count === 1 ? '' : 's'}</span>
            </div>
            <div class="meta">
              Inspector: ${escapeHtml(s.inspector_name)} · Camera: ${escapeHtml(s.camera_model || 'N/A')} ${escapeHtml(s.camera_serial || '')} · Daily QA: ${s.daily_qa_completed ? 'PASS' : 'FAIL'}<br/>
              Weather: ${s.temp_start_f ?? '—'}°F → ${s.temp_end_f ?? '—'}°F · Wind: ${s.wind_speed_avg_mph ?? '—'} mph avg (${s.wind_speed_max_mph ?? '—'} max) · Sky: ${escapeHtml(s.sky_conditions || '—')}
            </div>
            ${s.notes ? `<p class="notes">${escapeHtml(s.notes)}</p>` : ''}
            ${photoRel ? `<div class="thumbs"><a href="./${escapeHtml(photoRel)}" target="_blank"><img src="./${escapeHtml(photoRel)}" alt="Site photo" /><span>Site Photo</span></a></div>` : ''}
            ${linkedLeaks.length > 0 ? `<div class="sub">Linked Leaks: ${linkedLeaks.map(l => `<strong>${escapeHtml(l.leak_tag_id)}</strong> (${escapeHtml(l.component_type)} — ${escapeHtml(getLeakStatusMeta(l.status).label)})`).join(', ')}</div>` : ''}
          </div>`;
        })
        .join('');

      const leakCardsHtml = scopedLeaks
        .map(l => {
          const facName = facMap.get(l.facility_id)?.name || 'Facility';
          const m = leakMediaMap.get(l.id);
          return `<div class="card">
            <div class="card-head">
              <div><strong>${escapeHtml(l.leak_tag_id)}</strong> — ${escapeHtml(facName)} (${escapeHtml(l.component_type)}${l.component_subtype ? ` / ${escapeHtml(l.component_subtype)}` : ''})</div>
              <span class="badge">${escapeHtml(getLeakStatusMeta(l.status).label)}</span>
            </div>
            <div class="meta">
              Detected: ${escapeHtml(l.detected_at)} by ${escapeHtml(l.detected_by || '—')} via ${escapeHtml(l.detection_method)} · Unit: ${escapeHtml(l.equipment_unit || '—')}<br/>
              FAAR Due: ${escapeHtml(l.faar_due_date || '—')} · Final Repair Due: ${escapeHtml(l.final_repair_due_date || '—')} · Repaired: ${escapeHtml(l.repaired_date || '—')} · Confirmed: ${escapeHtml(l.confirmed_date || '—')}
            </div>
            ${l.location_description ? `<p class="notes">Location: ${escapeHtml(l.location_description)}</p>` : ''}
            ${
              m && (m.optical || m.irPhoto || m.irVideo)
                ? `<div class="thumbs">
                    ${m.optical ? `<a href="./${escapeHtml(m.optical)}" target="_blank"><img src="./${escapeHtml(m.optical)}" alt="Optical" /><span>Optical Photo</span></a>` : ''}
                    ${m.irPhoto ? `<a href="./${escapeHtml(m.irPhoto)}" target="_blank"><img src="./${escapeHtml(m.irPhoto)}" alt="Infrared" /><span>Infrared Photo</span></a>` : ''}
                    ${m.irVideo ? `<a class="vid" href="./${escapeHtml(m.irVideo)}" target="_blank"><span>▶ Infrared Video (${escapeHtml(m.irVideo.split('/').pop())})</span></a>` : ''}
                  </div>`
                : ''
            }
          </div>`;
        })
        .join('');

      const reportHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(companyName)} — LDAR Survey &amp; Leak Details Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 32px; color: #0f172a; background: #f8fafc; max-width: 1050px; margin: 0 auto; }
    h1 { font-size: 22px; margin: 0 0 4px; }
    h2 { font-size: 16px; margin: 28px 0 12px; padding-bottom: 6px; border-bottom: 2px solid #0d9488; }
    .subhead { font-size: 12px; color: #64748b; margin-bottom: 18px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; page-break-inside: avoid; }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 13px; margin-bottom: 6px; }
    .badge { background: #ccfbf1; color: #0f766e; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .meta { font-size: 11px; color: #475569; line-height: 1.5; }
    .notes { font-size: 12px; color: #1e293b; margin: 8px 0 0; }
    .sub { font-size: 11px; color: #0f766e; margin-top: 8px; }
    .thumbs { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
    .thumbs a { display: flex; flex-direction: column; align-items: center; gap: 4px; text-decoration: none; color: #0f766e; font-size: 11px; font-weight: 600; }
    .thumbs img { width: 140px; height: 105px; object-fit: cover; border-radius: 6px; border: 1px solid #cbd5e1; }
    .thumbs a.vid { background: #0f172a; color: #fff; padding: 10px 14px; border-radius: 8px; justify-content: center; }
    .print-btn { background: #0f766e; color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font-size: 12px; font-weight: 600; cursor: pointer; }
    @media print { body { background: #fff; padding: 0; } .print-btn { display: none; } }
  </style>
</head>
<body>
  <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
    <div>
      <h1>${escapeHtml(companyName)} — LDAR Survey &amp; Leak Media Report</h1>
      <div class="subhead">Scope: ${scopedFacilities.length} facilities · Period: ${escapeHtml(scopeLabel)} · ${scopedSurveys.length} surveys · ${scopedLeaks.length} leaks · ${downloaded} bundled media files${failed > 0 ? ` (${failed} unavailable)` : ''}</div>
    </div>
    <button class="print-btn" onclick="window.print()">Print / Save as PDF</button>
  </div>
  <h2>Surveys (${scopedSurveys.length})</h2>
  ${surveyCardsHtml || '<p class="meta">No surveys recorded in this scope.</p>'}
  <h2>Fugitive Leaks &amp; Repair Evidence (${scopedLeaks.length})</h2>
  ${leakCardsHtml || '<p class="meta">No fugitive leaks recorded in this scope.</p>'}
</body>
</html>`;

      zip.file('Survey_And_Leak_Details_Report.html', reportHtml);
      setMediaProgress('Compressing ZIP archive...');
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      const scopeTag = periodScope === 'year' ? `_CY${reportingYear}` : '_AllTime';
      a.download = `LDAR_Survey_Details_Media_Pack${scopeTag}_${sanitizePathSegment(companyName)}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 15_000);
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : 'Failed to bundle media ZIP pack.');
    } finally {
      setBundlingMedia(false);
      setMediaProgress(null);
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
        aria-label="LDAR Regulatory and Operational Reports"
        className="fixed inset-0 z-[10000] flex items-center justify-center p-0 sm:p-4 bg-slate-950/75 backdrop-blur-md"
        onClick={onClose}
      >
        <div
          className={`relative w-full max-w-4xl h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden border ${
            darkMode
              ? 'bg-[#0B0F17] border-white/[0.09] text-slate-100'
              : 'bg-slate-50 border-slate-200/90 text-slate-900'
          }`}
          onClick={e => e.stopPropagation()}
        >
          {/* Slim Top Bar */}
          <div
            className={`px-5 py-3.5 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-3.5 border-b flex items-center justify-between gap-3 shrink-0 ${
              darkMode ? 'bg-[#111827] border-white/[0.08]' : 'bg-white border-slate-200/90'
            }`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <FileSpreadsheet className="w-4 h-4 text-teal-500 shrink-0" />
                <h2 className="text-base font-bold tracking-tight">
                  LDAR Regulatory &amp; Operational Reports
                </h2>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                  {usingSelection
                    ? `${scopedFacilities.length} selected`
                    : `${scopedFacilities.length} facilities`}
                </span>
                {soldWithHistoryCount > 0 && (
                  <span
                    className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-500/15 text-slate-600 dark:text-slate-300"
                    title="Sold or retired facilities are included because they have LDAR survey or leak history"
                  >
                    incl. {soldWithHistoryCount} sold with history
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Export EPA CEDRI multi-sheet annual workbooks, operational logs, and site walking paths
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close reports"
              data-no-tooltip="true"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-white/[0.06] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-6 space-y-5">
            {loading ? (
              <div className="py-16 text-center text-slate-500">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-teal-600" />
                <span className="text-xs font-medium">Preparing LDAR report datasets...</span>
              </div>
            ) : (
              <>
                {/* 1. EPA CEDRI Regulatory Reports */}
                <section data-tour="ldar-reports-cedri" className={`${cardClass} space-y-4`}>
                  <div className="flex items-center justify-between flex-wrap gap-2 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                        EPA CEDRI Regulatory Compliance Workbooks (.xlsx)
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        Multi-sheet regulatory submissions formatted for NSPS OOOOb, OOOOa, and Subpart W.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Reporting Year:</span>
                      <select
                        value={reportingYear}
                        onChange={e => setReportingYear(Number(e.target.value))}
                        className={`px-3 py-1.5 rounded-lg border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-teal-500/20 ${
                          darkMode
                            ? 'bg-[#182234] border-white/[0.11] text-slate-100'
                            : 'bg-slate-50 border-slate-300 text-slate-900'
                        }`}
                      >
                        {[currentYear + 1, currentYear, currentYear - 1, currentYear - 2].map(yr => (
                          <option key={yr} value={yr}>
                            {yr}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                    <button
                      type="button"
                      onClick={() => handleExportCedriWorkbook('OOOOb')}
                      className={`p-4 rounded-xl border text-left transition-colors ${
                        darkMode
                          ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50 hover:bg-[#182234]'
                          : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500 hover:bg-white'
                      }`}
                    >
                      <FileSpreadsheet className="w-5 h-5 text-teal-500 mb-2" />
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        NSPS OOOOb Annual
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        Period: May 7, {reportingYear - 1} – May 6, {reportingYear} + Appendix K QA
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleExportCedriWorkbook('OOOOa')}
                      className={`p-4 rounded-xl border text-left transition-colors ${
                        darkMode
                          ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50 hover:bg-[#182234]'
                          : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500 hover:bg-white'
                      }`}
                    >
                      <FileSpreadsheet className="w-5 h-5 text-sky-500 mb-2" />
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        NSPS OOOOa Annual
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        Period: Aug 2, {reportingYear - 1} – Aug 1, {reportingYear} (4 CEDRI tabs)
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleExportCedriWorkbook('SubpartW')}
                      className={`p-4 rounded-xl border text-left transition-colors ${
                        darkMode
                          ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50 hover:bg-[#182234]'
                          : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500 hover:bg-white'
                      }`}
                    >
                      <FileSpreadsheet className="w-5 h-5 text-amber-500 mb-2" />
                      <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                        EPA Subpart W GHG
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        CY {reportingYear} fugitive scfh &amp; MT CO2e summary
                      </div>
                    </button>
                  </div>
                </section>

                {/* 2. Operational General Reports */}
                <section className={`${cardClass} space-y-4`}>
                  <div className="flex items-center justify-between flex-wrap gap-2.5 pb-3 border-b border-slate-100 dark:border-white/[0.06]">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Operational LDAR Logs &amp; Management Reports
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {periodScope === 'year'
                          ? `Filtered to calendar year ${reportingYear} (${scopedSurveys.length} surveys, ${scopedLeaks.length} leaks)`
                          : `Showing all history (${scopedSurveys.length} surveys, ${scopedLeaks.length} leaks)`}
                      </p>
                    </div>
                    <div className="flex items-center flex-wrap gap-2">
                      {/* Period Scope Toggle */}
                      <div
                        className={`inline-flex rounded-lg p-1 border ${
                          darkMode ? 'bg-[#182234] border-white/[0.08]' : 'bg-slate-100 border-slate-200/80'
                        }`}
                      >
                        {(
                          [
                            { id: 'all', label: 'All Time' },
                            { id: 'year', label: `CY ${reportingYear}` },
                          ] as const
                        ).map(opt => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setPeriodScope(opt.id)}
                            className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                              periodScope === opt.id
                                ? darkMode
                                  ? 'bg-slate-700 text-white shadow-sm'
                                  : 'bg-white text-slate-900 shadow-sm'
                                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>

                      {/* Format Toggle */}
                      <div
                        className={`inline-flex rounded-lg p-1 border ${
                          darkMode ? 'bg-[#182234] border-white/[0.08]' : 'bg-slate-100 border-slate-200/80'
                        }`}
                      >
                        {(
                          [
                            { id: 'xlsx', label: 'Excel (.xlsx)' },
                            { id: 'csv', label: 'CSV' },
                            { id: 'html', label: 'Print / PDF' },
                          ] as const
                        ).map(fmt => (
                          <button
                            key={fmt.id}
                            type="button"
                            onClick={() => setExportFormat(fmt.id)}
                            className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                              exportFormat === fmt.id
                                ? 'bg-teal-600 text-white shadow-sm'
                                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                            }`}
                          >
                            {fmt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Featured Master Consolidated Log */}
                  <button
                    type="button"
                    onClick={() => handleExportGeneralReport('master_log')}
                    className={`w-full p-3.5 rounded-xl border flex items-center justify-between gap-3 text-left transition-colors ${
                      darkMode
                        ? 'bg-teal-950/25 border-teal-500/35 hover:border-teal-400/60 hover:bg-teal-950/40'
                        : 'bg-teal-50/60 border-teal-200 hover:border-teal-500 hover:bg-teal-50'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="p-2 rounded-lg bg-teal-500/15 text-teal-600 dark:text-teal-400 shrink-0">
                        <Database className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-bold text-slate-900 dark:text-slate-100">
                            Master Consolidated LDAR Log
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-teal-500/15 text-teal-700 dark:text-teal-300">
                            {exportFormat === 'xlsx' ? '5-Tab Workbook' : exportFormat.toUpperCase()}
                          </span>
                        </div>
                        <div className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                          All-in-one executive export: Facility Compliance, Surveys, Leaks, Appendix K QA &amp; Equipment in one file
                        </div>
                      </div>
                    </div>
                    {exportFormat === 'html' ? (
                      <Printer className="w-4 h-4 text-teal-500 shrink-0" />
                    ) : (
                      <Download className="w-4 h-4 text-teal-500 shrink-0" />
                    )}
                  </button>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {(
                      [
                        {
                          id: 'survey_summary',
                          title: 'Survey Schedule Compliance Summary',
                          desc: 'Windows, next hard due dates & site readiness across all facilities',
                        },
                        {
                          id: 'survey_master',
                          title: 'Survey Master & Weather Log',
                          desc: `${scopedSurveys.length} logged surveys with camera QA & start/end weather`,
                        },
                        {
                          id: 'inspection_log',
                          title: 'Inspection & Deviations Log',
                          desc: 'Field weather transitions, wind limits, method notes & inspection deviations',
                        },
                        {
                          id: 'verification_check',
                          title: 'Appendix K Daily Verification Log',
                          desc: 'Daily OGI thermal verification checks, ΔT readiness & calibration status',
                        },
                        {
                          id: 'leak_punchlist',
                          title: 'Open Leak Field Repair Punchlist',
                          desc: `${scopedLeaks.filter(l => l.status !== 'repaired').length} open leaks sorted for maintenance crews`,
                        },
                        {
                          id: 'leak_master',
                          title: 'Leak Master Lifecycle Log',
                          desc: `${scopedLeaks.length} total leaks with FAAR, repair attempts & confirmations`,
                        },
                        {
                          id: 'dor_log',
                          title: 'Delay of Repair (DOR) Audit Report',
                          desc: 'Justifications, PO numbers, FSD dates & admin approval sign-offs',
                        },
                        {
                          id: 'equipment_qa',
                          title: 'Camera & Operator Certifications Log',
                          desc: `${equipment.length} OGI instruments, calibration gas & operator certs`,
                        },
                      ] as const
                    ).map(item => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleExportGeneralReport(item.id)}
                        className={`p-3.5 rounded-xl border flex items-start justify-between gap-3 text-left transition-colors ${
                          darkMode
                            ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50 hover:bg-[#182234]'
                            : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500 hover:bg-white'
                        }`}
                      >
                        <div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {item.title}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {item.desc}
                          </div>
                        </div>
                        {exportFormat === 'html' ? (
                          <Printer className="w-4 h-4 text-teal-500 shrink-0 mt-0.5" />
                        ) : (
                          <Download className="w-4 h-4 text-teal-500 shrink-0 mt-0.5" />
                        )}
                      </button>
                    ))}
                  </div>
                </section>

                {/* 3. Media Pack, Site Plans & Walking Path Bundles (ZIP) */}
                <section className={`${cardClass} space-y-3`}>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                      <Archive className="w-4 h-4 text-teal-500" />
                      Field Media, Site Plans &amp; Walking Path Bundles (ZIP)
                    </h3>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Audit-ready offline archives
                    </span>
                  </div>

                  {mediaError && (
                    <div className="px-3 py-2 rounded-lg text-xs font-medium bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-300">
                      {mediaError}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {/* Bundled Survey Details & Leak Media Pack */}
                    <button
                      type="button"
                      disabled={bundlingMedia || (scopedSurveys.length === 0 && scopedLeaks.length === 0)}
                      onClick={handleExportMediaPackZip}
                      className={`sm:col-span-2 p-4 rounded-xl border flex items-center justify-between gap-3 text-left transition-colors disabled:opacity-50 ${
                        darkMode
                          ? 'bg-[#182234]/75 border-white/[0.1] hover:border-teal-500/50 hover:bg-[#182234]'
                          : 'bg-slate-50/80 border-slate-200 hover:border-teal-500 hover:bg-white'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="p-2.5 rounded-lg bg-teal-500/15 text-teal-600 dark:text-teal-400 shrink-0">
                          {bundlingMedia ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Camera className="w-4 h-4" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Survey Details &amp; Leak Media Pack (ZIP)
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {bundlingMedia
                              ? mediaProgress || 'Bundling survey & leak media...'
                              : `Printable HTML inspection report + ${mediaAttachmentsCount} optical/IR photo & video file${mediaAttachmentsCount === 1 ? '' : 's'} organized by facility`}
                          </div>
                        </div>
                      </div>
                      <Download className="w-4 h-4 text-teal-500 shrink-0" />
                    </button>

                    {onBulkDownloadPaths && (
                      <button
                        type="button"
                        disabled={isBulkDownloading || pathPdfCount === 0}
                        onClick={() => {
                          onClose();
                          onBulkDownloadPaths();
                        }}
                        className={`p-3.5 rounded-xl border flex items-center gap-3 text-left transition-colors disabled:opacity-50 ${
                          darkMode
                            ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50'
                            : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500'
                        }`}
                      >
                        <div className="p-2.5 rounded-lg bg-teal-500/15 text-teal-600 dark:text-teal-400">
                          <Route className="w-4 h-4" />
                        </div>
                        <div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Observation Path PDFs (ZIP)
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {pathPdfCount} annotated walking-path PDFs ready
                          </div>
                        </div>
                      </button>
                    )}

                    {onBulkDownloadPlans && (
                      <button
                        type="button"
                        disabled={isBulkDownloading || sitePlanPdfCount === 0}
                        onClick={() => {
                          onClose();
                          onBulkDownloadPlans();
                        }}
                        className={`p-3.5 rounded-xl border flex items-center gap-3 text-left transition-colors disabled:opacity-50 ${
                          darkMode
                            ? 'bg-[#182234]/60 border-white/[0.08] hover:border-teal-500/50'
                            : 'bg-slate-50/70 border-slate-200/90 hover:border-teal-500'
                        }`}
                      >
                        <div className="p-2.5 rounded-lg bg-teal-500/15 text-teal-600 dark:text-teal-400">
                          <FileText className="w-4 h-4" />
                        </div>
                        <div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Source Site Plans (ZIP)
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {sitePlanPdfCount} source site-plan PDFs uploaded
                          </div>
                        </div>
                      </button>
                    )}
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
