/**
 * Example LDAR records for the guided walkthrough.
 *
 * These live only in memory. They are never written to the database (the app
 * is read-only while a walkthrough runs, see src/lib/walkthroughMode.ts) and
 * every id starts with DEMO_ID_PREFIX so components can tell an example apart
 * from a real record. Pad names say "Example" on purpose so nobody watching a
 * demo mistakes them for the client's own sites.
 *
 * Dates are built relative to today, so the examples always show the same
 * story: one pad mid-repair, one pad due soon with a delay-of-repair leak,
 * and one new well inside its 90-day startup window.
 */
import type {
  Facility,
  LDAREquipmentCertification,
  LDARLeak,
  LDARSurvey,
} from '../lib/supabase';
import {
  addDaysToIso,
  calculateStrictestLeakDeadlines,
  computeFacilityLdarScheduleDates,
  getTodayInAccountTimeZone,
} from './ldar';
import { isWalkthroughActive } from '../lib/walkthroughMode';

export const DEMO_ID_PREFIX = 'sr-demo-';

export function isDemoLdarId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(DEMO_ID_PREFIX);
}

export interface LdarWalkthroughDemoData {
  facilities: Facility[];
  surveys: LDARSurvey[];
  leaks: LDARLeak[];
  certifications: LDAREquipmentCertification[];
  /** The pad the facility steps open (mid-repair, OOOOa). */
  primaryFacility: Facility;
  /** The pad with a sub-facility, site plan and walking path (OOOOb). */
  sitePlanFacility: Facility;
  /** The leak the leak-lifecycle step opens. */
  featuredLeak: LDARLeak;
}

let cached: { key: string; data: LdarWalkthroughDemoData } | null = null;

export function getLdarWalkthroughDemoData(accountId: string): LdarWalkthroughDemoData {
  const today = getTodayInAccountTimeZone();
  const key = `${accountId}|${today}`;
  if (cached?.key === key) return cached.data;
  const data = buildDemoData(accountId, today);
  cached = { key, data };
  return data;
}

function buildDemoData(accountId: string, today: string): LdarWalkthroughDemoData {
  const d = (offsetDays: number) => addDaysToIso(today, offsetDays);
  const ts = (offsetDays: number, hour = 9) => `${d(offsetDays)}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const createdAt = ts(-400);
  const inspector = 'Example Technician';

  const baseFacility = {
    user_id: '00000000-0000-0000-0000-000000000001',
    account_id: accountId,
    visit_duration_minutes: 45,
    upload_batch_id: `${DEMO_ID_PREFIX}batch`,
    day_assignment: null,
    created_at: createdAt,
    status: 'active',
  };

  // ── Pad A: OOOOa, semi-annual OGI, mid-repair ────────────────────────────
  const padALast = d(-6);
  const padASched = computeFacilityLdarScheduleDates({ frequency: 'semi_annual', lastSurveyDate: padALast });
  const padA = {
    ...baseFacility,
    id: `${DEMO_ID_PREFIX}pad-a`,
    name: 'Example Pad A (walkthrough)',
    latitude: 35.0526,
    longitude: -97.9364,
    first_prod_date: '2019-08-14',
    ldar_applicable_regulations: ['EPA NSPS OOOOa', 'OK OAC 252:100'],
    ldar_survey_frequency: 'semi_annual',
    ldar_primary_method: 'OGI',
    ldar_last_survey_date: padASched.lastSurveyDate,
    ldar_next_survey_due: padASched.nextSurveyDue,
    ldar_earliest_window_date: padASched.earliestWindowDate,
    ldar_avo_frequency: 'none',
    ldar_facility_type: 'Well Site',
    ldar_region_basin: 'Anadarko Basin',
    ldar_open_leaks_count: 2,
    ldar_dor_leaks_count: 0,
    ldar_site_plan_completed: false,
    ldar_observation_path_completed: false,
    ldar_equipment_inventory: {
      sub_facilities: [],
      equipment_units: [
        { id: `${DEMO_ID_PREFIX}unit-a1`, unit_tag: 'SEP-1', equipment_type: 'Separator', operating_status: 'active' },
        { id: `${DEMO_ID_PREFIX}unit-a2`, unit_tag: 'TK-101', equipment_type: 'Storage Tank', operating_status: 'active' },
        { id: `${DEMO_ID_PREFIX}unit-a3`, unit_tag: 'HT-1', equipment_type: 'Heater Treater', operating_status: 'active' },
      ],
      component_counts: {
        valves: 64, connectors: 210, flanges: 38, thief_hatches: 4,
        prvs: 6, pneumatics: 3, pumps_compressors: 0, open_ended_lines: 2,
      },
    },
  } as unknown as Facility;

  // ── Pad B: OOOOb, quarterly OGI + bi-monthly AVO, site plan + sub-facility ─
  const padBLast = d(-78);
  const padBSched = computeFacilityLdarScheduleDates({ frequency: 'quarterly', lastSurveyDate: padBLast });
  const padBAvoLast = d(-20);
  const padB = {
    ...baseFacility,
    id: `${DEMO_ID_PREFIX}pad-b`,
    name: 'Example Pad B (walkthrough)',
    latitude: 35.0912,
    longitude: -97.8841,
    first_prod_date: '2024-03-02',
    ldar_applicable_regulations: ['EPA NSPS OOOOb', 'OK OAC 252:100'],
    ldar_survey_frequency: 'quarterly',
    ldar_primary_method: 'OGI',
    ldar_last_survey_date: padBSched.lastSurveyDate,
    ldar_next_survey_due: padBSched.nextSurveyDue,
    ldar_earliest_window_date: padBSched.earliestWindowDate,
    ldar_avo_frequency: 'bi_monthly',
    ldar_last_avo_date: padBAvoLast,
    ldar_next_avo_due: addDaysToIso(padBAvoLast, 60),
    ldar_facility_type: 'Tank Battery',
    ldar_region_basin: 'Anadarko Basin',
    ldar_planned_shutdown_date: d(120),
    ldar_open_leaks_count: 2,
    ldar_dor_leaks_count: 1,
    ldar_site_plan_completed: true,
    ldar_site_plan_completed_at: ts(-300),
    ldar_site_plan_completed_by: inspector,
    ldar_observation_path_completed: true,
    ldar_observation_path_completed_at: ts(-300),
    ldar_observation_path_completed_by: inspector,
    ldar_equipment_inventory: {
      sub_facilities: [
        {
          id: `${DEMO_ID_PREFIX}sub-b1`,
          name: 'Example Compressor Skid',
          sub_type: 'Compressor',
          frequency: 'monthly',
          method: 'OGI',
          latitude: 35.0918,
          longitude: -97.8836,
          last_survey_date: d(-24),
          next_survey_due: d(6),
          applicable_regulations: ['EPA NSPS OOOOb'],
          notes: 'Surveyed on its own clock, separate from the well pad.',
        },
      ],
      equipment_units: [
        { id: `${DEMO_ID_PREFIX}unit-b1`, unit_tag: 'SEP-2', equipment_type: 'Separator', operating_status: 'active' },
        { id: `${DEMO_ID_PREFIX}unit-b2`, unit_tag: 'VRU-1', equipment_type: 'Vapor Recovery Unit', operating_status: 'active' },
        { id: `${DEMO_ID_PREFIX}unit-b3`, unit_tag: 'C-1', equipment_type: 'Compressor', operating_status: 'active', sub_facility_name: 'Example Compressor Skid' },
      ],
      component_counts: {
        valves: 118, connectors: 402, flanges: 71, thief_hatches: 8,
        prvs: 12, pneumatics: 0, pumps_compressors: 2, open_ended_lines: 3,
      },
    },
  } as unknown as Facility;

  // ── Pad C: new well inside its 90-day initial startup window ────────────
  const padC = {
    ...baseFacility,
    id: `${DEMO_ID_PREFIX}pad-c`,
    name: 'Example Pad C (walkthrough)',
    latitude: 35.0207,
    longitude: -97.9912,
    first_prod_date: d(-50),
    ldar_startup_date: d(-50),
    ldar_applicable_regulations: ['EPA NSPS OOOOb'],
    ldar_survey_frequency: 'quarterly',
    ldar_primary_method: 'OGI',
    ldar_last_survey_date: null,
    ldar_next_survey_due: d(40),
    ldar_earliest_window_date: d(-20),
    ldar_avo_frequency: 'bi_monthly',
    ldar_facility_type: 'Well Site',
    ldar_region_basin: 'Anadarko Basin',
    ldar_open_leaks_count: 0,
    ldar_dor_leaks_count: 0,
    ldar_site_plan_completed: false,
    ldar_observation_path_completed: false,
  } as unknown as Facility;

  // ── Equipment & certifications ──────────────────────────────────────────
  const certBase = { account_id: accountId, created_at: createdAt, updated_at: ts(-1) };
  const certifications: LDAREquipmentCertification[] = [
    {
      ...certBase,
      id: `${DEMO_ID_PREFIX}cert-ogi`,
      item_category: 'ogi_camera',
      name: 'Example OGI Camera',
      model: 'OGI camera (example)',
      serial_number: 'EX-OGI-0001',
      assigned_to: inspector,
      certification_date: d(-200),
      expiration_date: d(165),
      daily_qa_verified_date: d(-6),
      daily_qa_notes: 'Daily operating-envelope check passed before the survey.',
      status: 'active',
    },
    {
      ...certBase,
      id: `${DEMO_ID_PREFIX}cert-m21`,
      item_category: 'method21_analyzer',
      name: 'Example Method 21 Analyzer',
      model: 'Method 21 analyzer (example)',
      serial_number: 'EX-M21-0002',
      assigned_to: inspector,
      certification_date: d(-90),
      expiration_date: d(275),
      daily_qa_verified_date: d(-12),
      status: 'active',
    },
    {
      ...certBase,
      id: `${DEMO_ID_PREFIX}cert-tech`,
      item_category: 'inspector_cert',
      name: 'Example Technician OGI Training',
      assigned_to: inspector,
      certification_date: d(-340),
      expiration_date: d(25),
      status: 'expiring',
      notes: 'Renewal due within 30 days.',
    },
  ];

  // ── Surveys ─────────────────────────────────────────────────────────────
  const surveyBase = {
    account_id: accountId,
    status: 'completed' as const,
    inspector_name: inspector,
    daily_qa_completed: true,
    daily_qa_mode: 'operating_envelope' as const,
    deviated_from_plan: false,
    leaks_repaired_during_survey: 0,
    created_at: createdAt,
    updated_at: createdAt,
  };
  const weather = (temp: number, wind: number, sky: string) => ({
    temp_start_f: temp,
    temp_end_f: temp + 6,
    humidity_pct: 48,
    wind_speed_avg_mph: wind,
    wind_speed_max_mph: wind + 5,
    wind_direction: 'S',
    sky_conditions: sky,
  });
  const surveys: LDARSurvey[] = [
    {
      ...surveyBase,
      ...weather(54, 6, 'Clear'),
      id: `${DEMO_ID_PREFIX}survey-a1`,
      facility_id: padA.id,
      survey_method: 'OGI',
      survey_reason: 'Routine',
      survey_date: padALast,
      started_at: ts(-6, 9),
      ended_at: ts(-6, 10),
      equipment_id: `${DEMO_ID_PREFIX}cert-ogi`,
      camera_model: 'OGI camera (example)',
      camera_serial: 'EX-OGI-0001',
      max_viewing_distance_ft: 30,
      leaks_found_count: 1,
      notes: 'Semi-annual OGI survey. One thief hatch leak tagged on TK-101.',
    },
    {
      ...surveyBase,
      ...weather(91, 9, 'Partly cloudy'),
      id: `${DEMO_ID_PREFIX}survey-a2`,
      facility_id: padA.id,
      survey_method: 'OGI',
      survey_reason: 'Routine',
      survey_date: d(-186),
      started_at: ts(-186, 8),
      ended_at: ts(-186, 9),
      equipment_id: `${DEMO_ID_PREFIX}cert-ogi`,
      camera_model: 'OGI camera (example)',
      max_viewing_distance_ft: 30,
      leaks_found_count: 0,
      notes: 'Clean survey, no leaks found.',
    },
    {
      ...surveyBase,
      ...weather(47, 11, 'Overcast'),
      id: `${DEMO_ID_PREFIX}survey-b1`,
      facility_id: padB.id,
      survey_method: 'AVO',
      survey_reason: 'Routine',
      survey_date: padBAvoLast,
      started_at: ts(-20, 13),
      ended_at: ts(-20, 13),
      daily_qa_completed: false,
      daily_qa_mode: null,
      leaks_found_count: 2,
      notes: 'Bi-monthly audio, visual and olfactory walk-around. Two leaks tagged.',
    },
    {
      ...surveyBase,
      ...weather(63, 7, 'Clear'),
      id: `${DEMO_ID_PREFIX}survey-b2`,
      facility_id: padB.id,
      survey_method: 'OGI',
      survey_reason: 'Routine',
      survey_date: padBLast,
      started_at: ts(-78, 9),
      ended_at: ts(-78, 11),
      equipment_id: `${DEMO_ID_PREFIX}cert-ogi`,
      camera_model: 'OGI camera (example)',
      max_viewing_distance_ft: 30,
      leaks_found_count: 0,
      notes: 'Quarterly OGI survey following the site plan walking path. Clean.',
    },
    {
      ...surveyBase,
      ...weather(88, 5, 'Clear'),
      id: `${DEMO_ID_PREFIX}survey-b3`,
      facility_id: padB.id,
      survey_method: 'OGI',
      survey_reason: 'Routine',
      survey_date: d(-168),
      started_at: ts(-168, 9),
      ended_at: ts(-168, 11),
      equipment_id: `${DEMO_ID_PREFIX}cert-ogi`,
      camera_model: 'OGI camera (example)',
      max_viewing_distance_ft: 30,
      leaks_found_count: 1,
      notes: 'One connector leak tagged, repaired and confirmed on re-monitor.',
    },
  ];

  // ── Leaks ───────────────────────────────────────────────────────────────
  const leakBase = {
    account_id: accountId,
    detected_by: inspector,
    dor_status: 'none' as const,
    created_at: createdAt,
    updated_at: createdAt,
  };
  const withDeadlines = (
    leak: Omit<LDARLeak, 'faar_due_date' | 'final_repair_due_date' | 'confirmation_due_date' | 'dor_extended_due_date'>,
    opts: { dorApproved?: boolean; plannedShutdownDate?: string | null } = {},
  ): LDARLeak => {
    const dl = calculateStrictestLeakDeadlines({
      detectedAt: leak.detected_at,
      applicableRegulations: leak.applicable_regulations,
      firstAttemptDate: leak.first_attempt_date,
      repairedDate: leak.repaired_date,
      dorApproved: opts.dorApproved,
      plannedShutdownDate: opts.plannedShutdownDate,
    });
    return {
      ...leak,
      faar_due_date: dl.faarDueDate,
      final_repair_due_date: dl.finalRepairDueDate,
      confirmation_due_date: dl.confirmationDueDate,
      dor_extended_due_date: opts.dorApproved ? dl.dorExtendedDueDate : null,
    } as LDARLeak;
  };

  const featuredLeak = withDeadlines({
    ...leakBase,
    id: `${DEMO_ID_PREFIX}leak-a1`,
    facility_id: padA.id,
    survey_id: `${DEMO_ID_PREFIX}survey-a1`,
    leak_tag_id: 'EX-0001',
    equipment_unit: 'TK-101',
    component_type: 'Thief Hatch / Tank Vent',
    component_subtype: 'Weighted Hatch Gasket',
    component_size: '8"',
    gas_stream_type: 'Flash Gas',
    detection_method: 'OGI',
    detected_at: padALast,
    location_description: 'Top of TK-101, thief hatch gasket on the north side.',
    status: 'repair_attempted',
    applicable_regulations: padA.ldar_applicable_regulations,
    first_attempt_date: d(-4),
    first_attempt_by: inspector,
    first_attempt_notes: 'Cleaned and reseated the gasket. Still a small plume on OGI.',
    repair_attempts: [
      {
        id: `${DEMO_ID_PREFIX}attempt-a1`,
        attempt_date: d(-4),
        technician_name: inspector,
        repair_action: 'Cleaned & Reseated Thief Hatch Gasket',
        repair_succeeded: false,
        notes: 'Replacement seal ordered for the final repair.',
      },
    ],
  } as unknown as LDARLeak);

  const leaks: LDARLeak[] = [
    featuredLeak,
    withDeadlines({
      ...leakBase,
      id: `${DEMO_ID_PREFIX}leak-a2`,
      facility_id: padA.id,
      leak_tag_id: 'EX-0002',
      equipment_unit: 'SEP-1',
      component_type: 'Connector',
      component_subtype: 'Threaded Union',
      gas_stream_type: 'Sales Gas',
      detection_method: 'AVO',
      detected_at: d(-1),
      location_description: 'Separator dump line union, heard during the AVO walk.',
      status: 'detected',
      applicable_regulations: padA.ldar_applicable_regulations,
    } as unknown as LDARLeak),
    withDeadlines({
      ...leakBase,
      id: `${DEMO_ID_PREFIX}leak-b1`,
      facility_id: padB.id,
      survey_id: `${DEMO_ID_PREFIX}survey-b1`,
      leak_tag_id: 'EX-0003',
      equipment_unit: 'VRU-1',
      component_type: 'Connector',
      component_subtype: 'Compression Fitting',
      gas_stream_type: 'Flash Gas',
      detection_method: 'AVO',
      detected_at: padBAvoLast,
      location_description: 'VRU suction line compression fitting.',
      status: 'pending_confirmation',
      applicable_regulations: padB.ldar_applicable_regulations,
      first_attempt_date: d(-18),
      first_attempt_by: inspector,
      repaired_date: d(-12),
      repaired_by: inspector,
      repair_method: 'Torqued Flange / Union Bolts',
    } as unknown as LDARLeak),
    withDeadlines(
      {
        ...leakBase,
        id: `${DEMO_ID_PREFIX}leak-b2`,
        facility_id: padB.id,
        survey_id: `${DEMO_ID_PREFIX}survey-b1`,
        leak_tag_id: 'EX-0004',
        equipment_unit: 'SEP-2',
        component_type: 'Valve',
        component_subtype: 'Control Valve',
        gas_stream_type: 'Sales Gas',
        detection_method: 'AVO',
        detected_at: padBAvoLast,
        location_description: 'Separator control valve packing. Repair needs the unit shut down.',
        status: 'dor_approved',
        applicable_regulations: padB.ldar_applicable_regulations,
        first_attempt_date: d(-17),
        first_attempt_by: inspector,
        dor_status: 'approved',
        dor_requested_at: ts(-16),
        dor_requested_by: inspector,
        dor_reason_code: 'Requires Facility / Process Unit Shutdown',
        dor_justification: 'Valve packing cannot be replaced while the separator is in service. Repair scheduled for the next planned shutdown.',
        dor_planned_shutdown_date: d(120),
        dor_reviewed_by: 'Example Supervisor',
        dor_reviewed_at: ts(-15),
        dor_review_notes: 'Approved. Repair at the planned shutdown.',
      } as unknown as LDARLeak,
      { dorApproved: true, plannedShutdownDate: d(120) },
    ),
    withDeadlines({
      ...leakBase,
      id: `${DEMO_ID_PREFIX}leak-b3`,
      facility_id: padB.id,
      survey_id: `${DEMO_ID_PREFIX}survey-b3`,
      leak_tag_id: 'EX-0005',
      equipment_unit: 'SEP-2',
      component_type: 'Connector',
      component_subtype: 'Tubing Fitting',
      gas_stream_type: 'Fuel Gas',
      detection_method: 'OGI',
      detected_at: d(-168),
      location_description: 'Fuel gas tubing fitting at the separator.',
      status: 'repaired',
      applicable_regulations: padB.ldar_applicable_regulations,
      first_attempt_date: d(-166),
      first_attempt_by: inspector,
      repaired_date: d(-166),
      repaired_by: inspector,
      repair_method: 'Torqued Flange / Union Bolts',
      confirmed_date: d(-160),
      confirmed_by: inspector,
      confirmation_method: 'OGI',
      confirmation_passed: true,
    } as unknown as LDARLeak),
  ];

  return {
    facilities: [padA, padB, padC],
    surveys,
    leaks,
    certifications,
    primaryFacility: padA,
    sitePlanFacility: padB,
    featuredLeak,
  };
}

type DemoRecordKind = 'surveys' | 'leaks' | 'certifications';
type DemoRecordOf<K extends DemoRecordKind> = K extends 'surveys'
  ? LDARSurvey
  : K extends 'leaks'
    ? LDARLeak
    : LDAREquipmentCertification;

/**
 * While a walkthrough runs, add the in-memory example records to a list a
 * component just loaded, so example pads show their survey history, leaks and
 * cameras. Outside a walkthrough this returns `rows` unchanged. Never pass the
 * result to an offline cache write: examples must stay out of storage.
 */
export function withWalkthroughDemoRecords<K extends DemoRecordKind>(
  accountId: string | null | undefined,
  kind: K,
  rows: DemoRecordOf<K>[],
  facilityId?: string | null,
): DemoRecordOf<K>[] {
  if (!accountId || !isWalkthroughActive()) return rows;
  const demo = getLdarWalkthroughDemoData(accountId);
  let extra = demo[kind] as unknown as Array<DemoRecordOf<K> & { facility_id?: string }>;
  if (facilityId && kind !== 'certifications') {
    extra = extra.filter(r => r.facility_id === facilityId);
  }
  const seen = new Set(rows.map(r => r.id));
  return [...rows, ...extra.filter(r => !seen.has(r.id))];
}
