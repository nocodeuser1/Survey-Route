import type {
  Facility,
  Inspection,
  LDARLeak,
  LDARSubFacility,
  LDARSurveyFrequency,
  LDARSurveyMethod,
  SPCCPlan,
} from '../lib/supabase';
import { getUSStateName } from './usStates.ts';

export type MapComplianceBucket = 'overdue' | 'due_soon' | 'upcoming' | 'no_deadline';
export type MapStatusLens = 'both' | 'surveys' | 'leaks' | 'inspections' | 'plans';
export type MapColorMode = 'status' | 'route_day';
export type MapRegionDimension = 'region_basin' | 'state' | 'county' | 'facility_group';
export type MapEffectiveSurveyKind = 'all' | 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'custom';

export interface MapFilterState {
  colorMode: MapColorMode;
  statusLens: MapStatusLens;
  dueSoonDays: number;
  enabledBuckets: Record<MapComplianceBucket, boolean>;
  regionDimension: MapRegionDimension;
  /** null means ALL regions are enabled; string[] means only listed region labels (including 'N/A') are enabled */
  selectedRegions: string[] | null;
}

export const BUCKET_SEVERITY_RANK: Record<MapComplianceBucket, number> = {
  overdue: 0,
  due_soon: 1,
  upcoming: 2,
  no_deadline: 3,
};

export const MAP_BUCKET_META: Record<
  MapComplianceBucket,
  {
    bucket: MapComplianceBucket;
    ringColor: string;
    fillColor: string;
    badgeBg: string;
    badgeText: string;
    darkBadgeBg: string;
    darkBadgeText: string;
    defaultLabel: string;
  }
> = {
  overdue: {
    bucket: 'overdue',
    ringColor: '#EF4444',
    fillColor: '#EF4444',
    badgeBg: '#FEE2E2',
    badgeText: '#B91C1C',
    darkBadgeBg: 'rgba(239,68,68,0.2)',
    darkBadgeText: '#FCA5A5',
    defaultLabel: 'Overdue',
  },
  due_soon: {
    bucket: 'due_soon',
    ringColor: '#F59E0B',
    fillColor: '#F59E0B',
    badgeBg: '#FEF3C7',
    badgeText: '#B45309',
    darkBadgeBg: 'rgba(245,158,11,0.2)',
    darkBadgeText: '#FCD34D',
    defaultLabel: 'Due Soon',
  },
  upcoming: {
    bucket: 'upcoming',
    ringColor: '#2563EB',
    fillColor: '#2563EB',
    badgeBg: '#DBEAFE',
    badgeText: '#1D4ED8',
    darkBadgeBg: 'rgba(37,99,235,0.2)',
    darkBadgeText: '#93C5FD',
    defaultLabel: 'Upcoming',
  },
  no_deadline: {
    bucket: 'no_deadline',
    ringColor: '#1F2937',
    fillColor: '#374151',
    badgeBg: '#F3F4F6',
    badgeText: '#374151',
    darkBadgeBg: 'rgba(107,114,128,0.25)',
    darkBadgeText: '#D1D5DB',
    defaultLabel: 'No deadline set',
  },
};

export interface EvaluatedItemDeadline {
  id: string;
  kind: 'ldar_survey' | 'ldar_leak' | 'spcc_inspection' | 'spcc_plan';
  title: string;
  subtitle: string;
  windowLabel?: string | null;
  dueDate: string | null;
  daysUntilDue: number | null;
  countdownLabel: string;
  bucket: MapComplianceBucket;
  severityRank: number;
  leakId?: string;
  subFacilityId?: string;
  subFacilityName?: string | null;
}

export interface FacilityMapEvaluation {
  facilityId: string;
  bucket: MapComplianceBucket;
  severityRank: number;
  daysUntilMostCritical: number | null;
  summaryLabel: string;
  regulationsApplied: Array<{ code: string; detail: string }>;
  surveyItems: EvaluatedItemDeadline[];
  leakItems: EvaluatedItemDeadline[];
  activeItems: EvaluatedItemDeadline[];
  regionValue: string;
  matchesFilter: boolean;
}

const LDAR_CUTOFF_ISO = '2022-12-06';

const FREQ_DAYS: Record<
  Exclude<LDARSurveyFrequency, 'exempt'>,
  { due: number; win: number }
> = {
  weekly: { due: 7, win: 4 },
  monthly: { due: 30, win: 15 },
  bi_monthly: { due: 60, win: 40 },
  quarterly: { due: 90, win: 60 },
  semi_annual: { due: 180, win: 120 },
  annual: { due: 365, win: 300 },
};

const FREQ_SHORT_LABEL: Record<LDARSurveyFrequency, string> = {
  weekly: 'Weekly',
  monthly: 'Monthly',
  bi_monthly: 'Bi-Monthly',
  quarterly: 'Quarterly',
  semi_annual: 'Semi-Annual',
  annual: 'Annual',
  exempt: 'Exempt',
};

export function createDefaultMapFilterState(
  effectiveKind: MapEffectiveSurveyKind,
  hasActiveRoute = false,
): MapFilterState {
  return {
    colorMode: hasActiveRoute ? 'route_day' : 'status',
    statusLens: 'both',
    dueSoonDays: effectiveKind === 'ldar' ? 5 : 30,
    enabledBuckets: {
      overdue: true,
      due_soon: true,
      upcoming: true,
      no_deadline: true,
    },
    regionDimension: 'region_basin',
    selectedRegions: null,
  };
}

export function isMapFilterActive(filter: MapFilterState): boolean {
  const anyBucketOff =
    !filter.enabledBuckets.overdue ||
    !filter.enabledBuckets.due_soon ||
    !filter.enabledBuckets.upcoming ||
    !filter.enabledBuckets.no_deadline;
  return anyBucketOff || filter.selectedRegions !== null || filter.statusLens !== 'both';
}

export function resolveFacilityRegionLabel(
  facility: Facility,
  dimension: MapRegionDimension,
): string {
  switch (dimension) {
    case 'region_basin': {
      const basin = facility.ldar_region_basin?.trim();
      if (basin) return basin;
      const state = facility.state_code?.trim();
      if (state) return getUSStateName(state) || state.toUpperCase();
      const county = facility.county?.trim();
      if (county) return county;
      return 'N/A';
    }
    case 'state': {
      const state = facility.state_code?.trim();
      if (state) return getUSStateName(state) || state.toUpperCase();
      return 'N/A';
    }
    case 'county':
      return facility.county?.trim() || 'N/A';
    case 'facility_group':
      return facility.facility_group?.trim() || 'N/A';
  }
}

/** Parse a YYYY-MM-DD or ISO timestamp as a local calendar-day Date (00:00:00). */
export function parseIsoDateLocal(iso: string): Date {
  const match = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return new Date(NaN);
  }
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function toIsoDateString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getTodayDateLocal(todayIso?: string): Date {
  if (todayIso) {
    return parseIsoDateLocal(todayIso);
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function diffCalendarDays(
  targetIso: string | null | undefined,
  todayIso?: string,
): number | null {
  if (!targetIso) return null;
  const target = parseIsoDateLocal(targetIso);
  const today = getTodayDateLocal(todayIso);
  if (Number.isNaN(target.getTime()) || Number.isNaN(today.getTime())) {
    return null;
  }
  const targetUtc = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((targetUtc - todayUtc) / 86_400_000);
}

export function addCalendarDays(iso: string, days: number): string {
  const base = parseIsoDateLocal(iso);
  if (Number.isNaN(base.getTime())) return iso;
  base.setDate(base.getDate() + days);
  return toIsoDateString(base);
}

function addCalendarYears(iso: string, years: number): string {
  const base = parseIsoDateLocal(iso);
  if (Number.isNaN(base.getTime())) return iso;
  base.setFullYear(base.getFullYear() + years);
  return toIsoDateString(base);
}

export function formatShortSlashDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = parseIsoDateLocal(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  return `${mm}/${dd}/${yy}`;
}

export function formatCountdownPill(daysUntilDue: number | null): string {
  if (daysUntilDue === null) return 'No deadline';
  if (daysUntilDue < 0) return `${Math.abs(daysUntilDue)}d overdue`;
  if (daysUntilDue === 0) return 'Due today';
  if (daysUntilDue === 1) return '1 day';
  return `${daysUntilDue} days`;
}

export function classifyDaysToBucket(
  daysUntilDue: number | null,
  dueSoonDays: number,
): MapComplianceBucket {
  if (daysUntilDue === null) return 'no_deadline';
  if (daysUntilDue < 0) return 'overdue';
  if (daysUntilDue <= dueSoonDays) return 'due_soon';
  return 'upcoming';
}

export function pickWorstBucket(buckets: MapComplianceBucket[]): MapComplianceBucket {
  if (buckets.length === 0) return 'no_deadline';
  let worst: MapComplianceBucket = buckets[0];
  for (let i = 1; i < buckets.length; i++) {
    if (BUCKET_SEVERITY_RANK[buckets[i]] < BUCKET_SEVERITY_RANK[worst]) {
      worst = buckets[i];
    }
  }
  return worst;
}

function sortEvaluatedItems(items: EvaluatedItemDeadline[]): EvaluatedItemDeadline[] {
  return [...items].sort(
    (a, b) =>
      a.severityRank - b.severityRank ||
      (a.daysUntilDue ?? 999_999) - (b.daysUntilDue ?? 999_999),
  );
}

function buildLeakDeadlineItem(
  leak: LDARLeak,
  dueSoonDays: number,
  todayIso?: string,
  subFacilityId?: string,
): EvaluatedItemDeadline {
  let dueDate: string | null = null;
  let subtitle = 'Final Repair Due';

  if (leak.status === 'dor_approved') {
    dueDate = leak.dor_extended_due_date || leak.final_repair_due_date || null;
    subtitle = 'DOR Extended Due';
  } else if (leak.status === 'pending_confirmation') {
    dueDate = leak.confirmation_due_date || null;
    subtitle = 'Confirmation Due';
  } else if (leak.status === 'detected' && !leak.first_attempt_date) {
    dueDate = leak.faar_due_date || leak.final_repair_due_date || null;
    subtitle = 'First Attempt (FAAR)';
  } else {
    dueDate = leak.final_repair_due_date || null;
    subtitle = 'Final Repair Due';
  }

  const daysUntilDue = diffCalendarDays(dueDate, todayIso);
  const bucket = classifyDaysToBucket(daysUntilDue, dueSoonDays);
  const unitLabel = leak.equipment_unit || leak.component_type || 'Component';

  return {
    id: `leak:${leak.id}`,
    kind: 'ldar_leak',
    title: `${unitLabel} #${leak.leak_tag_id}`,
    subtitle,
    windowLabel: dueDate ? formatShortSlashDate(dueDate) : null,
    dueDate,
    daysUntilDue,
    countdownLabel: formatCountdownPill(daysUntilDue),
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
    leakId: leak.id,
    subFacilityId,
    subFacilityName: leak.sub_facility_name ?? null,
  };
}

function isPostCutoffIp(firstProdDate: string | null | undefined): boolean {
  if (!firstProdDate) return false;
  const ip = parseIsoDateLocal(firstProdDate).getTime();
  const cutoff = parseIsoDateLocal(LDAR_CUTOFF_ISO).getTime();
  return !Number.isNaN(ip) && ip > cutoff;
}

export function evaluateSubFacilityStatus(params: {
  parentFacility: Facility;
  subFacility: LDARSubFacility;
  dueSoonDays: number;
  leaks?: LDARLeak[];
  statusLens?: MapStatusLens;
  todayIso?: string;
}): {
  bucket: MapComplianceBucket;
  severityRank: number;
  surveyItem: EvaluatedItemDeadline;
  leakItems: EvaluatedItemDeadline[];
  summaryLabel: string;
} {
  const {
    parentFacility,
    subFacility,
    dueSoonDays,
    leaks = [],
    statusLens = 'both',
    todayIso,
  } = params;

  const freq: LDARSurveyFrequency =
    subFacility.frequency || parentFacility.ldar_survey_frequency || 'quarterly';
  const method: LDARSurveyMethod =
    subFacility.method || parentFacility.ldar_primary_method || 'OGI';

  let dueDate: string | null = null;
  let windowStartDate: string | null = null;

  if (freq !== 'exempt') {
    const cfg = FREQ_DAYS[freq];
    dueDate =
      subFacility.next_survey_due ||
      (subFacility.last_survey_date
        ? addCalendarDays(subFacility.last_survey_date, cfg.due)
        : parentFacility.ldar_next_survey_due || null);

    if (subFacility.last_survey_date) {
      windowStartDate = addCalendarDays(subFacility.last_survey_date, cfg.win);
    } else if (dueDate) {
      windowStartDate = addCalendarDays(dueDate, -(cfg.due - cfg.win));
    }
  }

  const daysUntilDue = diffCalendarDays(dueDate, todayIso);
  const bucket: MapComplianceBucket =
    freq === 'exempt' ? 'no_deadline' : classifyDaysToBucket(daysUntilDue, dueSoonDays);
  const windowLabel =
    windowStartDate && dueDate
      ? `${formatShortSlashDate(windowStartDate)} - ${formatShortSlashDate(dueDate)}`
      : dueDate
        ? formatShortSlashDate(dueDate)
        : null;

  const surveyItem: EvaluatedItemDeadline = {
    id: `sub-survey:${parentFacility.id}:${subFacility.id}`,
    kind: 'ldar_survey',
    title: `${subFacility.name} (${method})`,
    subtitle: freq === 'exempt' ? 'Exempt' : `${FREQ_SHORT_LABEL[freq]} • ${method}`,
    windowLabel,
    dueDate,
    daysUntilDue,
    countdownLabel: freq === 'exempt' ? 'Exempt' : formatCountdownPill(daysUntilDue),
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
    subFacilityId: subFacility.id,
    subFacilityName: subFacility.name,
  };

  const normalizedSubName = subFacility.name.trim().toLowerCase();
  const leakItems = sortEvaluatedItems(
    leaks
      .filter(
        l =>
          l.status !== 'repaired' &&
          l.sub_facility_name?.trim().toLowerCase() === normalizedSubName,
      )
      .map(l => buildLeakDeadlineItem(l, dueSoonDays, todayIso, subFacility.id)),
  );

  const selected =
    statusLens === 'surveys'
      ? [surveyItem]
      : statusLens === 'leaks'
        ? leakItems
        : sortEvaluatedItems([surveyItem, ...leakItems]);

  const worstBucket = selected.length > 0 ? selected[0].bucket : 'no_deadline';
  const severityRank = BUCKET_SEVERITY_RANK[worstBucket];
  const summaryLabel =
    selected.length > 0
      ? `${selected[0].title}: ${selected[0].countdownLabel}`
      : 'No active leaks';

  return {
    bucket: worstBucket,
    severityRank,
    surveyItem,
    leakItems,
    summaryLabel,
  };
}

function buildSpccInspectionItem(
  facility: Facility,
  facilityInspections: Inspection[],
  dueSoonDays: number,
  todayIso?: string,
): EvaluatedItemDeadline {
  const completed = facilityInspections
    .filter(i => i.status === 'completed' && Boolean(i.conducted_at))
    .sort((a, b) => parseIsoDateLocal(b.conducted_at).getTime() - parseIsoDateLocal(a.conducted_at).getTime());

  const newestInspectionIso = completed[0]?.conducted_at ?? null;
  const manualIso = facility.spcc_inspection_date ?? null;

  let evidenceIso: string | null = null;
  if (newestInspectionIso && manualIso) {
    evidenceIso =
      parseIsoDateLocal(manualIso).getTime() > parseIsoDateLocal(newestInspectionIso).getTime()
        ? manualIso
        : newestInspectionIso;
  } else {
    evidenceIso = newestInspectionIso || manualIso;
  }

  let dueDate: string | null = null;
  let subtitle = 'No inspection or IP date';
  if (evidenceIso) {
    dueDate = addCalendarYears(evidenceIso, 1);
    subtitle = 'Annual SPCC inspection';
  } else if (facility.first_prod_date) {
    dueDate = addCalendarDays(facility.first_prod_date, 365);
    subtitle = 'Initial annual SPCC inspection';
  }

  const daysUntilDue = diffCalendarDays(dueDate, todayIso);
  const bucket = classifyDaysToBucket(daysUntilDue, dueSoonDays);

  return {
    id: `spcc-inspection:${facility.id}`,
    kind: 'spcc_inspection',
    title: 'SPCC Inspection',
    subtitle,
    windowLabel: dueDate ? formatShortSlashDate(dueDate) : null,
    dueDate,
    daysUntilDue,
    countdownLabel: formatCountdownPill(daysUntilDue),
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
  };
}

function buildSingleSpccPlanItem(params: {
  id: string;
  title: string;
  workflowStatus?: Facility['spcc_workflow_status'];
  planUrl?: string | null;
  peStampDate?: string | null;
  recertifiedDate?: string | null;
  firstProdDate?: string | null;
  dueSoonDays: number;
  todayIso?: string;
}): EvaluatedItemDeadline {
  const {
    id,
    title,
    workflowStatus,
    planUrl,
    peStampDate,
    recertifiedDate,
    firstProdDate,
    dueSoonDays,
    todayIso,
  } = params;

  const hasPlan = Boolean(planUrl && peStampDate);

  if (workflowStatus === 'awaiting_pe_stamp' && !hasPlan && !recertifiedDate) {
    return {
      id,
      kind: 'spcc_plan',
      title,
      subtitle: 'Field work complete — awaiting PE stamp',
      windowLabel: null,
      dueDate: null,
      daysUntilDue: null,
      countdownLabel: 'Awaiting PE Stamp',
      bucket: 'upcoming',
      severityRank: BUCKET_SEVERITY_RANK.upcoming,
    };
  }

  let dueDate: string | null = null;
  let subtitle = 'No IP date or plan on file';

  if (planUrl || peStampDate || recertifiedDate) {
    const baseIso = recertifiedDate || peStampDate || null;
    if (baseIso) {
      dueDate = addCalendarYears(baseIso, 5);
      subtitle = recertifiedDate ? '5-year recertification due' : '5-year PE plan renewal';
    } else {
      subtitle = 'Plan uploaded — PE stamp date missing';
    }
  } else if (firstProdDate) {
    dueDate = addCalendarDays(firstProdDate, 180);
    subtitle = 'Initial 6-month SPCC plan due';
  }

  const daysUntilDue = diffCalendarDays(dueDate, todayIso);
  const bucket = classifyDaysToBucket(daysUntilDue, dueSoonDays);

  return {
    id,
    kind: 'spcc_plan',
    title,
    subtitle,
    windowLabel: dueDate ? formatShortSlashDate(dueDate) : null,
    dueDate,
    daysUntilDue,
    countdownLabel: formatCountdownPill(daysUntilDue),
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
  };
}

function buildSpccPlanItems(
  facility: Facility,
  facilityPlans: SPCCPlan[],
  effectiveKind: MapEffectiveSurveyKind,
  dueSoonDays: number,
  todayIso?: string,
): EvaluatedItemDeadline[] {
  if (effectiveKind === 'spcc_plan' && facilityPlans.length > 1) {
    return facilityPlans.map(plan =>
      buildSingleSpccPlanItem({
        id: `spcc-plan:${facility.id}:${plan.id}`,
        title: `Berm ${plan.berm_index}${plan.berm_label ? ` — ${plan.berm_label}` : ''}`,
        workflowStatus: plan.workflow_status,
        planUrl: plan.plan_url,
        peStampDate: plan.pe_stamp_date,
        recertifiedDate: plan.recertified_date,
        firstProdDate: facility.first_prod_date,
        dueSoonDays,
        todayIso,
      }),
    );
  }

  return [
    buildSingleSpccPlanItem({
      id: `spcc-plan:${facility.id}`,
      title: 'SPCC Plan',
      workflowStatus: facility.spcc_workflow_status,
      planUrl: facility.spcc_plan_url,
      peStampDate: facility.spcc_pe_stamp_date,
      recertifiedDate: facility.recertified_date,
      firstProdDate: facility.first_prod_date,
      dueSoonDays,
      todayIso,
    }),
  ];
}

export function evaluateFacilityMapStatus(params: {
  facility: Facility;
  effectiveKind: MapEffectiveSurveyKind;
  filter: MapFilterState;
  facilityInspections?: Inspection[];
  facilityLeaks?: LDARLeak[];
  facilityPlans?: SPCCPlan[];
  canAccessLdar?: boolean;
  todayIso?: string;
}): FacilityMapEvaluation {
  const {
    facility,
    effectiveKind,
    filter,
    facilityInspections = [],
    facilityLeaks = [],
    facilityPlans = [],
    canAccessLdar = true,
    todayIso,
  } = params;

  const primaryFreq: LDARSurveyFrequency = facility.ldar_survey_frequency || 'quarterly';
  const primaryMethod: LDARSurveyMethod = facility.ldar_primary_method || 'OGI';
  const subFacilities: LDARSubFacility[] = Array.isArray(
    facility.ldar_equipment_inventory?.sub_facilities,
  )
    ? facility.ldar_equipment_inventory.sub_facilities
    : [];

  // Regulations applied
  const rawRegs =
    facility.ldar_applicable_regulations && facility.ldar_applicable_regulations.length > 0
      ? facility.ldar_applicable_regulations
      : effectiveKind === 'ldar' && isPostCutoffIp(facility.first_prod_date)
        ? ['EPA NSPS OOOOb']
        : [];

  const facilityTypeLabel = facility.ldar_facility_type?.trim() || 'Well Site';
  const primaryCombo =
    primaryFreq === 'exempt'
      ? 'Exempt'
      : `${FREQ_SHORT_LABEL[primaryFreq]} ${primaryMethod}`;

  const extraSubCombos: string[] = [];
  for (const sub of subFacilities) {
    const subFreq = sub.frequency || primaryFreq;
    const subMethod = sub.method || primaryMethod;
    const combo =
      subFreq === 'exempt' ? 'Exempt' : `${FREQ_SHORT_LABEL[subFreq]} ${subMethod}`;
    if (combo !== primaryCombo && !extraSubCombos.includes(combo)) {
      extraSubCombos.push(combo);
    }
  }
  const combinedScheduleLabel =
    extraSubCombos.length > 0
      ? `${primaryCombo} + ${extraSubCombos.join(' + ')}`
      : primaryCombo;

  const regulationsApplied = rawRegs.map(code => ({
    code,
    detail: `${facilityTypeLabel} (${combinedScheduleLabel})`,
  }));

  // LDAR survey items
  const ldarSurveyItems: EvaluatedItemDeadline[] = [];
  if (primaryFreq === 'exempt') {
    ldarSurveyItems.push({
      id: `ldar-survey:${facility.id}`,
      kind: 'ldar_survey',
      title: `LDAR Survey (${primaryMethod})`,
      subtitle: 'Exempt',
      windowLabel: null,
      dueDate: null,
      daysUntilDue: null,
      countdownLabel: 'Exempt',
      bucket: 'no_deadline',
      severityRank: BUCKET_SEVERITY_RANK.no_deadline,
    });
  } else {
    const cfg = FREQ_DAYS[primaryFreq];
    let dueDate = facility.ldar_next_survey_due ?? null;
    let windowStart = facility.ldar_earliest_window_date ?? null;

    if (!dueDate && facility.ldar_last_survey_date) {
      dueDate = addCalendarDays(facility.ldar_last_survey_date, cfg.due);
    }
    if (!windowStart && facility.ldar_last_survey_date) {
      windowStart = addCalendarDays(facility.ldar_last_survey_date, cfg.win);
    }

    const startupAnchor =
      facility.ldar_startup_date ||
      (isPostCutoffIp(facility.first_prod_date) ? facility.first_prod_date! : null);
    if (!dueDate && !facility.ldar_last_survey_date && startupAnchor) {
      dueDate = addCalendarDays(startupAnchor, 90);
      if (!windowStart) {
        windowStart = addCalendarDays(startupAnchor, 30);
      }
    }

    if (!windowStart && dueDate) {
      windowStart = addCalendarDays(dueDate, -(cfg.due - cfg.win));
    }

    const daysUntilDue = diffCalendarDays(dueDate, todayIso);
    const bucket = classifyDaysToBucket(daysUntilDue, filter.dueSoonDays);
    const windowLabel =
      windowStart && dueDate
        ? `${formatShortSlashDate(windowStart)} - ${formatShortSlashDate(dueDate)}`
        : dueDate
          ? formatShortSlashDate(dueDate)
          : null;

    ldarSurveyItems.push({
      id: `ldar-survey:${facility.id}`,
      kind: 'ldar_survey',
      title: `${primaryMethod} Survey`,
      subtitle: `${FREQ_SHORT_LABEL[primaryFreq]} • ${primaryMethod}`,
      windowLabel,
      dueDate,
      daysUntilDue,
      countdownLabel: formatCountdownPill(daysUntilDue),
      bucket,
      severityRank: BUCKET_SEVERITY_RANK[bucket],
    });

    // Secondary AVO walk-around schedule item when tracked independently (e.g. 60d Quad O-b AVO)
    if (
      primaryMethod !== 'AVO' &&
      facility.ldar_avo_frequency !== 'none' &&
      (Boolean(facility.ldar_next_avo_due) || Boolean(facility.ldar_last_avo_date))
    ) {
      const explicitAvo = facility.ldar_avo_frequency;
      const avoFreq: Exclude<LDARSurveyFrequency, 'exempt'> =
        explicitAvo && explicitAvo !== 'none'
          ? explicitAvo
          : (facility.ldar_applicable_regulations || []).includes('NM OCD Rule 27')
            ? 'monthly'
            : 'bi_monthly';
      const avoCfg = FREQ_DAYS[avoFreq] || FREQ_DAYS.bi_monthly;
      const avoDue =
        facility.ldar_next_avo_due ||
        (facility.ldar_last_avo_date
          ? addCalendarDays(facility.ldar_last_avo_date, avoCfg.due)
          : null);
      if (avoDue) {
        const avoWinStart = addCalendarDays(avoDue, -(avoCfg.due - avoCfg.win));
        const avoDays = diffCalendarDays(avoDue, todayIso);
        const avoBucket = classifyDaysToBucket(avoDays, filter.dueSoonDays);
        ldarSurveyItems.push({
          id: `ldar-avo-survey:${facility.id}`,
          kind: 'ldar_survey',
          title: 'AVO Walk-Around',
          subtitle: `${FREQ_SHORT_LABEL[avoFreq]} • AVO`,
          windowLabel: `${formatShortSlashDate(avoWinStart)} - ${formatShortSlashDate(avoDue)}`,
          dueDate: avoDue,
          daysUntilDue: avoDays,
          countdownLabel: formatCountdownPill(avoDays),
          bucket: avoBucket,
          severityRank: BUCKET_SEVERITY_RANK[avoBucket],
        });
      }
    }
  }

  for (const sub of subFacilities) {
    const hasOwnScheduleOrMethod =
      Boolean(sub.next_survey_due) ||
      Boolean(sub.last_survey_date) ||
      sub.frequency !== primaryFreq ||
      sub.method !== primaryMethod;
    if (hasOwnScheduleOrMethod) {
      const subEval = evaluateSubFacilityStatus({
        parentFacility: facility,
        subFacility: sub,
        dueSoonDays: filter.dueSoonDays,
        leaks: facilityLeaks,
        statusLens: 'surveys',
        todayIso,
      });
      ldarSurveyItems.push(subEval.surveyItem);
    }
  }

  // LDAR leak items
  const openLeaks = facilityLeaks.filter(l => l.status !== 'repaired');
  const ldarLeakItems: EvaluatedItemDeadline[] = openLeaks.map(leak => {
    const matchingSub = subFacilities.find(
      s =>
        leak.sub_facility_name &&
        s.name.trim().toLowerCase() === leak.sub_facility_name.trim().toLowerCase(),
    );
    return buildLeakDeadlineItem(leak, filter.dueSoonDays, todayIso, matchingSub?.id);
  });

  if (
    facilityLeaks.length === 0 &&
    (facility.ldar_open_leaks_count ?? 0) > 0
  ) {
    const count = facility.ldar_open_leaks_count ?? 0;
    ldarLeakItems.push({
      id: `synthetic-leak:${facility.id}`,
      kind: 'ldar_leak',
      title: `${count} Open Leak${count === 1 ? '' : 's'}`,
      subtitle: 'Open fugitive repair(s) pending',
      windowLabel: null,
      dueDate: toIsoDateString(getTodayDateLocal(todayIso)),
      daysUntilDue: 0,
      countdownLabel: 'Due today',
      bucket: 'due_soon',
      severityRank: BUCKET_SEVERITY_RANK.due_soon,
    });
  }

  // SPCC items
  const spccInspectionItem = buildSpccInspectionItem(
    facility,
    facilityInspections,
    filter.dueSoonDays,
    todayIso,
  );
  const spccPlanItems = buildSpccPlanItems(
    facility,
    facilityPlans,
    effectiveKind,
    filter.dueSoonDays,
    todayIso,
  );

  // Combine according to effectiveKind and statusLens
  let surveyItems: EvaluatedItemDeadline[];
  let leakItems: EvaluatedItemDeadline[];
  let rawActiveItems: EvaluatedItemDeadline[];
  let lensHasItems = true;

  if (effectiveKind === 'ldar') {
    surveyItems = sortEvaluatedItems(ldarSurveyItems);
    leakItems = sortEvaluatedItems(ldarLeakItems);
    if (filter.statusLens === 'surveys') {
      rawActiveItems = surveyItems;
    } else if (filter.statusLens === 'leaks') {
      rawActiveItems = leakItems;
      lensHasItems = leakItems.length > 0;
    } else {
      rawActiveItems = [...surveyItems, ...leakItems];
    }
  } else if (effectiveKind === 'spcc_inspection') {
    surveyItems = [spccInspectionItem];
    leakItems = [];
    rawActiveItems = surveyItems;
    if (filter.statusLens === 'leaks') {
      lensHasItems = false;
    }
  } else if (effectiveKind === 'spcc_plan') {
    surveyItems = sortEvaluatedItems(spccPlanItems);
    leakItems = [];
    rawActiveItems = surveyItems;
    if (filter.statusLens === 'leaks') {
      lensHasItems = false;
    }
  } else {
    // 'all' or 'custom'
    surveyItems = sortEvaluatedItems(
      canAccessLdar
        ? [...ldarSurveyItems, spccInspectionItem, ...spccPlanItems]
        : [spccInspectionItem, ...spccPlanItems],
    );
    leakItems = canAccessLdar ? sortEvaluatedItems(ldarLeakItems) : [];

    if (filter.statusLens === 'inspections') {
      rawActiveItems = [spccInspectionItem];
    } else if (filter.statusLens === 'plans') {
      rawActiveItems = spccPlanItems;
    } else if (filter.statusLens === 'surveys') {
      rawActiveItems = canAccessLdar
        ? [...ldarSurveyItems, spccInspectionItem]
        : [spccInspectionItem];
    } else if (filter.statusLens === 'leaks') {
      rawActiveItems = leakItems;
      lensHasItems = leakItems.length > 0;
    } else {
      rawActiveItems = [...surveyItems, ...leakItems];
    }
  }

  const activeItems = sortEvaluatedItems(rawActiveItems);
  const bucket: MapComplianceBucket = activeItems[0]?.bucket ?? 'no_deadline';
  const severityRank = BUCKET_SEVERITY_RANK[bucket];
  const daysUntilMostCritical = activeItems[0]?.daysUntilDue ?? null;
  const summaryLabel =
    activeItems.length > 0
      ? `${activeItems[0].title}: ${activeItems[0].countdownLabel}`
      : MAP_BUCKET_META[bucket].defaultLabel;

  const regionValue = resolveFacilityRegionLabel(facility, filter.regionDimension);
  const regionMatches =
    filter.selectedRegions === null || filter.selectedRegions.includes(regionValue);
  const matchesFilter =
    lensHasItems && Boolean(filter.enabledBuckets[bucket]) && regionMatches;

  return {
    facilityId: facility.id,
    bucket,
    severityRank,
    daysUntilMostCritical,
    summaryLabel,
    regulationsApplied,
    surveyItems,
    leakItems,
    activeItems,
    regionValue,
    matchesFilter,
  };
}
