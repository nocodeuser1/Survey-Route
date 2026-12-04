/**
 * Survey-Route AI Teammate — Supabase Edge Function (Gemini Function-Calling)
 *
 * Full UI <-> AI Action Parity across every feature in Survey-Route:
 *  - SPCC Plans (facility level + multi-berm `spcc_plans`), SPCC Inspections,
 *    Last Inspection Findings & Follow-up Check-offs (`inspection_item_followups`),
 *    Site Visit Checklists (`site_visit_checklist_progress`), Custom Survey Types & Data.
 *  - LDAR Mode (Schedules, OGI/AVO Surveys, 4-Stage Leaks, DOR governance,
 *    OGI Cameras/Certs, Site Plan & Observation Path status, Sub-Facilities,
 *    Process Units & Subpart W Inventory).
 *  - Route Planning (Build/Optimize Routes, Load/Rename Saved Routes, Add/Move
 *    Stops, Reset Route Status, Home Base Config, Workday Settings).
 *  - Live UI Control (Switch Views/Modes, Open Settings Sub-Tabs, Filter/Select
 *    Facilities Table, Toggle Invoice View, Open Facility/Hub/Findings Modals, Switch Accounts).
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.49.1';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
);

const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY') ?? '';

type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
interface ModelConfig {
  upstream: string;
  thinkingLevel: ThinkingLevel;
  maxOutputTokens: number;
}
const ALLOWED_MODELS: Record<string, ModelConfig> = {
  // Current Gemini 4 models (default: Gemini 4 Neon at medium thinking).
  // Gemini 4 models share a 1M context window across input + thinking + output
  // and reject `minimal` thinking; keep maxOutputTokens >= 32768 so reasoning
  // tokens never truncate tool calls or replies.
  'gemini-4-neon':         { upstream: 'gemini-4-neon',          thinkingLevel: 'medium',  maxOutputTokens: 32768 },
  'gemini-4-neon-high':    { upstream: 'gemini-4-neon',          thinkingLevel: 'high',    maxOutputTokens: 65536 },
  'gemini-4-hydrogen':     { upstream: 'gemini-4-hydrogen',      thinkingLevel: 'low',     maxOutputTokens: 32768 },
  // Legacy aliases retained so cached PWA / native clients never 400 on upgrade.
  'gemini-3.1-pro':        { upstream: 'gemini-4-neon',          thinkingLevel: 'high',    maxOutputTokens: 65536 },
  'gemini-3.1-flash':      { upstream: 'gemini-4-neon',          thinkingLevel: 'medium',  maxOutputTokens: 32768 },
  'gemini-3.1-flash-lite': { upstream: 'gemini-3.5-flash-lite',  thinkingLevel: 'minimal', maxOutputTokens: 8192 },
};
const DEFAULT_MODEL = 'gemini-4-neon';

function geminiEndpoint(upstream: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${upstream}:generateContent`;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

interface ToolBadgePayload {
  tool: string;
  summary: string;
  status: 'ok' | 'error';
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  toolBadges?: ToolBadgePayload[];
}

interface RequestBody {
  accountId: string;
  messages: ChatMessage[];
  model?: string;
  currentView?: string;
  currentMode?: string;
}

interface UIActionPayload {
  kind: string;
  [key: string]: unknown;
}

const LDAR_FREQ_DAYS: Record<string, { dueDays: number; windowDays: number }> = {
  weekly: { dueDays: 7, windowDays: 4 },
  monthly: { dueDays: 30, windowDays: 15 },
  bi_monthly: { dueDays: 60, windowDays: 40 },
  quarterly: { dueDays: 90, windowDays: 60 },
  semi_annual: { dueDays: 180, windowDays: 120 },
  annual: { dueDays: 365, windowDays: 300 },
};

const DEFAULT_CHECKLIST_ITEMS = [
  { id: 'containers_over_55', label: 'Are drums present on site?' },
  { id: 'day_tanks_inventory', label: 'Are day tanks present on site?' },
  { id: 'containment_measurements', label: 'Record containment measurements for each container' },
  { id: 'berm_dimensions', label: 'Measure berm dimensions (length, width, depth)' },
  { id: 'drain_valves_presence', label: 'Are drain valves present on the berms?' },
  { id: 'drain_valve_condition', label: 'Photograph condition and position of any drain valves present' },
  { id: 'ground_photos', label: 'Take updated ground photos' },
  { id: 'aerial_photos', label: 'Take updated drone / aerial photos' },
  { id: 'tank_plates', label: 'Photograph tank plates' },
  { id: 'related_equipment', label: 'Photograph related equipment' },
];

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

async function verifyAccountAccess(
  authUserId: string,
  accountId: string,
): Promise<{ status: 'ok' | 'not_owner' | 'no_access'; authorName: string; agencyId?: string }> {
  const { data: profile } = await supabase
    .from('users')
    .select('id, full_name, is_agency_owner, email')
    .eq('auth_user_id', authUserId)
    .maybeSingle();
  if (!profile) return { status: 'no_access', authorName: 'User' };
  if (!profile.is_agency_owner) return { status: 'not_owner', authorName: 'User' };
  const { data: acct } = await supabase
    .from('accounts')
    .select('agency_id, agencies!inner(owner_email)')
    .eq('id', accountId)
    .maybeSingle();
  if (!acct) return { status: 'no_access', authorName: 'User' };
  // @ts-expect-error nested join shape
  let ok =
    String(profile.email || '').trim().toLowerCase() ===
    String(acct.agencies?.owner_email || '').trim().toLowerCase();
  if (!ok && acct.agency_id) {
    const { data: coOwner } = await supabase
      .from('agency_co_owners')
      .select('id')
      .eq('agency_id', acct.agency_id)
      .eq('user_id', profile.id)
      .maybeSingle();
    ok = Boolean(coOwner);
  }
  return {
    status: ok ? 'ok' : 'no_access',
    authorName: profile.full_name || profile.email || 'Admin',
    agencyId: acct.agency_id,
  };
}

async function loadSnapshot(accountId: string, agencyId?: string) {
  const [
    facRes,
    acctRes,
    inspectionsRes,
    leaksRes,
    surveysRes,
    equipRes,
    routesRes,
    settingsRes,
    homeBasesRes,
    surveyTypesRes,
    agencyAccountsRes,
  ] = await Promise.all([
    supabase
      .from('facilities')
      .select(
        'id, name, camino_facility_id, facility_group, county, state_code, latitude, longitude, status, first_prod_date, spcc_due_date, spcc_pe_stamp_date, recertified_date, spcc_inspection_date, spcc_completion_type, spcc_workflow_status, recertification_decision, photos_taken, field_visit_date, site_visit_checklist_progress, berm_length, berm_width, berm_depth_inches, estimated_oil_per_day, ldar_survey_frequency, ldar_primary_method, ldar_facility_type, ldar_region_basin, ldar_last_survey_date, ldar_next_survey_due, ldar_earliest_window_date, ldar_open_leaks_count, ldar_dor_leaks_count, ldar_site_plan_completed, ldar_site_plan_url, ldar_observation_path_completed, ldar_applicable_regulations, ldar_equipment_inventory, plan_invoiced, plan_paid, inspection_invoiced, inspection_paid, ldar_invoiced, ldar_paid, tags, notes, day_assignment, team_assignment',
      )
      .eq('account_id', accountId)
      .order('name', { ascending: true }),
    supabase
      .from('accounts')
      .select('id, default_state_code, site_visit_checklist')
      .eq('id', accountId)
      .maybeSingle(),
    supabase
      .from('inspections')
      .select('id, facility_id, template_id, inspector_name, conducted_at, responses, status, flagged_items_count, actions_count')
      .eq('account_id', accountId)
      .eq('status', 'completed')
      .order('conducted_at', { ascending: false }),
    supabase
      .from('ldar_leaks')
      .select(
        'id, facility_id, leak_tag_id, component_type, component_subtype, component_size, equipment_unit, status, detected_at, faar_due_date, final_repair_due_date, confirmation_due_date, first_attempt_date, repaired_date, confirmed_date, repair_attempts, dor_status, dor_reason_code, dor_extended_due_date, estimated_co2e_mt_yr, location_description',
      )
      .eq('account_id', accountId)
      .order('detected_at', { ascending: false })
      .limit(300),
    supabase
      .from('ldar_surveys')
      .select('id, facility_id, survey_date, survey_method, survey_reason, status, inspector_name, camera_model, leaks_found_count')
      .eq('account_id', accountId)
      .order('survey_date', { ascending: false })
      .limit(80),
    supabase
      .from('ldar_equipment_certifications')
      .select('id, item_category, name, model, serial_number, assigned_to, expiration_date, daily_qa_verified_date, status')
      .eq('account_id', accountId),
    supabase
      .from('route_plans')
      .select('id, name, total_days, total_miles, total_facilities, is_last_viewed, created_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(20),
    supabase
      .from('user_settings')
      .select(
        'max_facilities_per_day, max_hours_per_day, default_visit_duration_minutes, inspection_visit_duration_minutes, plan_visit_duration_minutes, ldar_visit_duration_minutes, start_time, return_by_time, lunch_break_minutes, team_count',
      )
      .eq('account_id', accountId)
      .maybeSingle(),
    supabase
      .from('home_base')
      .select('id, team_number, team_label, address, latitude, longitude')
      .eq('account_id', accountId)
      .order('team_number', { ascending: true }),
    supabase
      .from('survey_types')
      .select('id, name, description, system_kind, enabled, show_as_route_mode, visit_duration_minutes')
      .eq('account_id', accountId)
      .order('sort_order', { ascending: true }),
    agencyId
      ? supabase
          .from('accounts')
          .select('id, account_name, company_name')
          .eq('agency_id', agencyId)
          .order('account_name', { ascending: true })
      : Promise.resolve({ data: [] }),
  ]);

  if (facRes.error) throw new Error(`facilities load failed: ${facRes.error.message}`);
  const rawFacilities = facRes.data ?? [];
  const facilityIds = rawFacilities.map((f) => f.id);
  const facNameById = new Map<string, string>(rawFacilities.map((f) => [f.id, f.name]));

  // Latest completed inspection per facility
  const latestInspectionByFac = new Map<string, Record<string, any>>();
  for (const ins of inspectionsRes.data ?? []) {
    if (!latestInspectionByFac.has(ins.facility_id)) {
      latestInspectionByFac.set(ins.facility_id, ins);
    }
  }
  const latestInspectionIds = Array.from(latestInspectionByFac.values()).map((i) => i.id);

  // Secondary queries keyed by facility_id / inspection_id
  const [bermPlansRes, commentsRes, followupsRes] = await Promise.all([
    facilityIds.length > 0
      ? supabase
          .from('spcc_plans')
          .select('id, facility_id, berm_index, berm_label, pe_stamp_date, recertified_date, recertification_decision, recertification_decision_notes, photos_taken, field_visit_date, workflow_status, assigned_well_indices')
          .in('facility_id', facilityIds)
          .order('berm_index', { ascending: true })
      : Promise.resolve({ data: [] }),
    facilityIds.length > 0
      ? supabase
          .from('facility_comments')
          .select('id, facility_id, author_name, body, resolved_at, created_at')
          .in('facility_id', facilityIds)
          .is('resolved_at', null)
          .order('created_at', { ascending: false })
          .limit(50)
      : Promise.resolve({ data: [] }),
    latestInspectionIds.length > 0
      ? supabase
          .from('inspection_item_followups')
          .select('inspection_id, question_id, completed_at')
          .in('inspection_id', latestInspectionIds)
      : Promise.resolve({ data: [] }),
  ]);

  const bermPlansByFac = new Map<string, Array<Record<string, any>>>();
  for (const bp of bermPlansRes.data ?? []) {
    const arr = bermPlansByFac.get(bp.facility_id) || [];
    arr.push(bp);
    bermPlansByFac.set(bp.facility_id, arr);
  }

  const followupsByIns = new Map<string, Set<string>>();
  for (const fu of followupsRes.data ?? []) {
    const set = followupsByIns.get(fu.inspection_id) ?? new Set<string>();
    set.add(String(fu.question_id));
    followupsByIns.set(fu.inspection_id, set);
  }

  const checklistTemplate: Array<{ id: string; label: string }> = Array.isArray(acctRes.data?.site_visit_checklist) &&
    acctRes.data.site_visit_checklist.length > 0
    ? acctRes.data.site_visit_checklist.map((item: any) => ({
        id: String(item.id || '').trim(),
        label: String(item.label || '').trim(),
      })).filter((i: any) => i.id && i.label)
    : DEFAULT_CHECKLIST_ITEMS;

  const today = new Date().toISOString().slice(0, 10);
  const oneYearAgo = addDaysIso(today, -365);

  let openFindingsSitesCount = 0;

  const facilities = rawFacilities.map((f) => {
    const snap: Record<string, unknown> = { id: f.id, name: f.name };
    if (f.camino_facility_id) snap.fid = f.camino_facility_id;
    if (f.facility_group) snap.grp = f.facility_group;
    if (f.county) snap.county = f.county;
    if (f.status && f.status !== 'active') snap.st = f.status;
    if (f.first_prod_date) snap.ip = f.first_prod_date;
    if (f.spcc_due_date) snap.due = f.spcc_due_date;
    if (f.spcc_pe_stamp_date) snap.pe = f.spcc_pe_stamp_date;
    if (f.recertified_date) snap.rc = f.recertified_date;
    if (f.spcc_inspection_date) snap.ins = f.spcc_inspection_date;
    if (f.spcc_completion_type) snap.ct = f.spcc_completion_type;
    if (f.spcc_workflow_status) snap.ws = f.spcc_workflow_status;
    if (f.recertification_decision) snap.rd = f.recertification_decision;
    if (f.photos_taken) snap.photos = true;
    if (f.field_visit_date) snap.fvd = f.field_visit_date;
    const berms = bermPlansByFac.get(f.id);
    if (berms && berms.length > 1) snap.berms = berms.length;

    const latestIns = latestInspectionByFac.get(f.id);
    if (latestIns && Array.isArray(latestIns.responses)) {
      const flagged = latestIns.responses.filter((r: any) => r && (r.answer === 'no' || r.action_required));
      if (flagged.length > 0) {
        const doneSet = followupsByIns.get(latestIns.id) ?? new Set<string>();
        const openCount = flagged.filter((r: any) => !doneSet.has(r.question_id)).length;
        const actionReqCount = flagged.filter((r: any) => r.action_required && !doneSet.has(r.question_id)).length;
        snap.insp_flags = flagged.length;
        snap.insp_open = openCount;
        if (actionReqCount > 0) snap.insp_actions = actionReqCount;
        if (openCount > 0 && f.status !== 'sold') openFindingsSitesCount++;
      }
    }

    if (f.site_visit_checklist_progress && typeof f.site_visit_checklist_progress === 'object') {
      const doneTicks = checklistTemplate.filter((item) => Boolean(f.site_visit_checklist_progress[item.id])).length;
      if (doneTicks > 0) snap.chk = `${doneTicks}/${checklistTemplate.length}`;
    }

    snap.ldar_freq = f.ldar_survey_frequency || 'quarterly';
    snap.ldar_meth = f.ldar_primary_method || 'OGI';
    if (f.ldar_last_survey_date) snap.ldar_last = f.ldar_last_survey_date;
    if (f.ldar_next_survey_due) snap.ldar_due = f.ldar_next_survey_due;
    if ((f.ldar_open_leaks_count ?? 0) > 0) snap.ldar_leaks = f.ldar_open_leaks_count;
    if ((f.ldar_dor_leaks_count ?? 0) > 0) snap.ldar_dor = f.ldar_dor_leaks_count;
    if (f.ldar_site_plan_completed || f.ldar_site_plan_url) snap.ldar_plan = true;
    if (f.ldar_observation_path_completed) snap.ldar_path = true;
    if (f.ldar_applicable_regulations?.length) snap.ldar_regs = f.ldar_applicable_regulations;
    if (f.ldar_region_basin) snap.basin = f.ldar_region_basin;
    if (f.plan_invoiced || f.plan_paid) snap.inv_plan = f.plan_paid ? 'paid' : 'invoiced';
    if (f.inspection_invoiced || f.inspection_paid) snap.inv_ins = f.inspection_paid ? 'paid' : 'invoiced';
    if (f.ldar_invoiced || f.ldar_paid) snap.inv_ldar = f.ldar_paid ? 'paid' : 'invoiced';
    if (f.tags?.length) snap.tags = f.tags;
    if (f.notes) snap.notes = String(f.notes).slice(0, 120);
    if (f.day_assignment != null && f.day_assignment > 0) snap.day = f.day_assignment;
    return snap;
  });

  const activeFacs = rawFacilities.filter((f) => f.status !== 'sold');
  const totals = {
    total: rawFacilities.length,
    active: activeFacs.length,
    sold: rawFacilities.length - activeFacs.length,
    spcc_with_plan: activeFacs.filter((f) => f.spcc_pe_stamp_date).length,
    spcc_inspection_current: activeFacs.filter((f) => f.spcc_inspection_date && f.spcc_inspection_date >= oneYearAgo).length,
    spcc_inspection_overdue_or_missing: activeFacs.filter((f) => !f.spcc_inspection_date || f.spcc_inspection_date < oneYearAgo).length,
    inspections_with_open_findings: openFindingsSitesCount,
    ldar_overdue: activeFacs.filter((f) => f.ldar_survey_frequency !== 'exempt' && f.ldar_next_survey_due && f.ldar_next_survey_due < today).length,
    ldar_pending_initial: activeFacs.filter((f) => f.ldar_survey_frequency !== 'exempt' && !f.ldar_last_survey_date && !f.ldar_next_survey_due).length,
    ldar_open_leaks_total: activeFacs.reduce((s, f) => s + (f.ldar_open_leaks_count ?? 0), 0),
    ldar_sites_with_leaks: activeFacs.filter((f) => (f.ldar_open_leaks_count ?? 0) > 0).length,
    plan_awaiting_invoice: activeFacs.filter((f) => !f.plan_invoiced && !f.plan_paid).length,
    inspection_awaiting_invoice: activeFacs.filter((f) => !f.inspection_invoiced && !f.inspection_paid).length,
    ldar_awaiting_invoice: activeFacs.filter((f) => !f.ldar_invoiced && !f.ldar_paid).length,
  };

  const leaks = (leaksRes.data ?? [])
    .map((l) => ({
      ...l,
      facility_name: facNameById.get(l.facility_id) || l.facility_id,
    }))
    .sort((a, b) => {
      const aOpen = a.status !== 'repaired' ? 0 : 1;
      const bOpen = b.status !== 'repaired' ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return String(b.detected_at || '').localeCompare(String(a.detected_at || ''));
    });

  const surveys = (surveysRes.data ?? []).map((s) => ({
    ...s,
    facility_name: facNameById.get(s.facility_id) || s.facility_id,
  }));

  const openComments = (commentsRes.data ?? []).map((c) => ({
    id: c.id,
    facility_name: facNameById.get(c.facility_id) || c.facility_id,
    author: c.author_name,
    body: c.body,
    date: String(c.created_at).slice(0, 10),
  }));

  return {
    rawFacilities,
    bermPlansByFac,
    latestInspectionByFac,
    followupsByIns,
    checklistTemplate,
    defaultStateCode: acctRes.data?.default_state_code || 'OK',
    facilities,
    totals,
    leaks,
    surveys,
    equipment: equipRes.data ?? [],
    routes: routesRes.data ?? [],
    settings: settingsRes.data ?? null,
    homeBases: homeBasesRes.data ?? [],
    surveyTypes: surveyTypesRes.data ?? [],
    openComments,
    agencyAccounts: agencyAccountsRes.data ?? [],
  };
}

const FUNCTION_DECLARATIONS = [
  {
    name: 'navigate_and_open_ui',
    description:
      'Control the live Survey-Route UI: switch top-level views (facilities, route-planning, survey, settings), open a specific Settings sub-tab, switch mode (all, spcc_plan, spcc_inspection, ldar), filter/search/select rows or toggle Invoice View in the Facilities table, open a facility modal (general, spcc_plan, ldar, or inspection_findings), open an account overview/reports hub, switch workspace account, or center the map on a facility.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action_type: {
          type: 'STRING',
          enum: [
            'navigate_view',
            'open_facility',
            'open_hub',
            'filter_facilities_table',
            'switch_account',
            'show_on_map',
          ],
          description: 'Which UI action to trigger.',
        },
        view: {
          type: 'STRING',
          enum: ['facilities', 'route-planning', 'survey', 'settings'],
        },
        settings_tab: {
          type: 'STRING',
          enum: [
            'route-planning',
            'navigation',
            'survey-types',
            'spcc-extraction',
            'report-display',
            'site-visit-checklist',
            'management-signature',
            'notifications',
            'account',
            'team',
            'security',
          ],
          description: 'Settings sub-tab when view is settings.',
        },
        mode: {
          type: 'STRING',
          enum: ['all', 'spcc_plan', 'spcc_inspection', 'ldar'],
        },
        facility_name: {
          type: 'STRING',
          description: 'Facility name or ID when opening a facility modal or centering map.',
        },
        facility_modal: {
          type: 'STRING',
          enum: ['general', 'spcc_plan', 'ldar', 'inspection_findings'],
        },
        tab: {
          type: 'STRING',
          description:
            'Tab inside modal or hub (schedule, surveys, leaks, site_plan, inventory for ldar facility; insights, leaks, dor, calendar, certifications for ldar_overview).',
        },
        hub: {
          type: 'STRING',
          enum: ['ldar_overview', 'ldar_reports', 'spcc_overview', 'inspections_overview'],
        },
        search_query: {
          type: 'STRING',
          description: 'Search query to apply to the live Facilities table.',
        },
        quick_filter: {
          type: 'STRING',
          description:
            'Quick status filter for Facilities table (e.g. overdue, due_soon, leaks, current, all).',
        },
        invoice_view: {
          type: 'BOOLEAN',
          description: 'Toggle focused Invoice View on/off in the Facilities table.',
        },
        invoice_filter: {
          type: 'STRING',
          enum: ['all', 'awaiting', 'unpaid', 'paid'],
        },
        select_facility_names: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Facilities to check/select in the Facilities table.',
        },
        open_bulk_ldar_modal: {
          type: 'BOOLEAN',
          description: 'When true with select_facility_names, opens the Bulk LDAR Actions modal.',
        },
        account_name: {
          type: 'STRING',
          description: 'Target workspace account name when action_type is switch_account.',
        },
      },
      required: ['action_type'],
    },
  },
  {
    name: 'create_facility',
    description:
      'Create/add a new facility to the account with coordinates, county/state, facility group, Initial Production (IP) date, well names, berm dimensions, and LDAR schedule.',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Facility name (required).' },
        camino_facility_id: { type: 'STRING', description: 'Operator Facility ID / code.' },
        facility_group: { type: 'STRING' },
        county: { type: 'STRING' },
        state_code: { type: 'STRING', description: '2-letter state code, e.g. OK, TX, NM.' },
        latitude: { type: 'NUMBER' },
        longitude: { type: 'NUMBER' },
        first_prod_date: { type: 'STRING', description: 'YYYY-MM-DD initial production date.' },
        spcc_due_date: { type: 'STRING', description: 'YYYY-MM-DD (auto-computed as IP + 180d if omitted).' },
        well_names: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Up to 6 well names.' },
        estimated_oil_per_day: { type: 'NUMBER' },
        berm_length: { type: 'NUMBER' },
        berm_width: { type: 'NUMBER' },
        berm_depth_inches: { type: 'NUMBER' },
        ldar_survey_frequency: {
          type: 'STRING',
          enum: ['weekly', 'monthly', 'bi_monthly', 'quarterly', 'semi_annual', 'annual', 'exempt'],
        },
        ldar_primary_method: {
          type: 'STRING',
          enum: ['OGI', 'Appendix K OGI', 'AVO', 'Method 21', 'Acoustic', 'Flyover'],
        },
        ldar_facility_type: { type: 'STRING' },
        ldar_region_basin: { type: 'STRING' },
        ldar_applicable_regulations: { type: 'ARRAY', items: { type: 'STRING' } },
        tags: { type: 'ARRAY', items: { type: 'STRING' } },
        notes: { type: 'STRING' },
      },
      required: ['name'],
    },
  },
  {
    name: 'update_facilities',
    description:
      'Update fields on one or many existing facilities: SPCC dates/workflow/berm dimensions, LDAR schedule/frequency/method/regulations/basin/site-plan/observation-path flags, active/sold status, coordinates, group, notes, or tags.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_names: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Facility names or IDs to update. Omit only if county_filter is provided.',
        },
        county_filter: {
          type: 'STRING',
          description: 'Optional county name to target all active facilities in that county.',
        },
        status: { type: 'STRING', enum: ['active', 'sold'] },
        county: { type: 'STRING' },
        facility_group: { type: 'STRING' },
        latitude: { type: 'NUMBER' },
        longitude: { type: 'NUMBER' },
        first_prod_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        spcc_pe_stamp_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        recertified_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        spcc_workflow_status: {
          type: 'STRING',
          enum: ['awaiting_pe_stamp', 'site_visited', 'pe_stamped', 'completed_uploaded'],
        },
        recertification_decision: { type: 'STRING', enum: ['no_changes', 'changes_found'] },
        photos_taken: { type: 'BOOLEAN' },
        field_visit_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        estimated_oil_per_day: { type: 'NUMBER' },
        berm_length: { type: 'NUMBER' },
        berm_width: { type: 'NUMBER' },
        berm_depth_inches: { type: 'NUMBER' },
        ldar_survey_frequency: {
          type: 'STRING',
          enum: ['weekly', 'monthly', 'bi_monthly', 'quarterly', 'semi_annual', 'annual', 'exempt'],
        },
        ldar_primary_method: {
          type: 'STRING',
          enum: ['OGI', 'Appendix K OGI', 'AVO', 'Method 21', 'Acoustic', 'Flyover'],
        },
        ldar_facility_type: { type: 'STRING' },
        ldar_region_basin: { type: 'STRING' },
        ldar_applicable_regulations: { type: 'ARRAY', items: { type: 'STRING' } },
        ldar_last_survey_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        ldar_next_survey_due: { type: 'STRING', description: 'YYYY-MM-DD' },
        ldar_site_plan_completed: { type: 'BOOLEAN' },
        ldar_observation_path_completed: { type: 'BOOLEAN' },
        notes: { type: 'STRING' },
        add_tags: { type: 'ARRAY', items: { type: 'STRING' } },
        remove_tags: { type: 'ARRAY', items: { type: 'STRING' } },
      },
    },
  },
  {
    name: 'manage_spcc_berm_plans',
    description:
      'Create or update a specific berm SPCC plan (multi-berm spcc_plans table, 1..6) on a facility; the DB trigger automatically mirrors worst-case berm status onto the parent facility.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_name: { type: 'STRING' },
        berm_index: { type: 'NUMBER', description: 'Berm index (1..6). Defaults to 1.' },
        berm_label: { type: 'STRING', description: 'Optional custom berm label (e.g. North Berm).' },
        pe_stamp_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        recertified_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        recertification_decision: { type: 'STRING', enum: ['no_changes', 'changes_found'] },
        recertification_decision_notes: { type: 'STRING' },
        photos_taken: { type: 'BOOLEAN' },
        field_visit_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        workflow_status: {
          type: 'STRING',
          enum: ['awaiting_pe_stamp', 'site_visited', 'pe_stamped', 'completed_uploaded'],
        },
        assigned_well_indices: {
          type: 'ARRAY',
          items: { type: 'NUMBER' },
          description: 'Well ordinals (1..6) covered by this berm.',
        },
      },
      required: ['facility_name'],
    },
  },
  {
    name: 'record_spcc_inspection_completion',
    description:
      'Record annual SPCC inspection completion (internal or external) on one or many facilities.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_names: { type: 'ARRAY', items: { type: 'STRING' } },
        completion_type: { type: 'STRING', enum: ['internal', 'external'] },
        inspection_date: { type: 'STRING', description: 'YYYY-MM-DD (defaults to today).' },
      },
      required: ['facility_names', 'completion_type'],
    },
  },
  {
    name: 'manage_inspection_findings',
    description:
      'Inspect detailed flagged items & action-required findings from a facility last completed SPCC inspection, or check off / uncheck follow-up items in inspection_item_followups without altering the signed inspection record.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['get_details', 'check_off', 'uncheck'],
          description: 'get_details to read full question text & notes; check_off or uncheck to update follow-up to-dos.',
        },
        facility_name: { type: 'STRING' },
        all_items: {
          type: 'BOOLEAN',
          description: 'When true with check_off/uncheck, applies to all flagged items on that inspection.',
        },
        question_matches: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Question text keywords or question IDs to check off / uncheck.',
        },
      },
      required: ['action', 'facility_name'],
    },
  },
  {
    name: 'update_site_visit_checklist',
    description:
      'Check off, answer Yes/No, or uncheck/reset Site Visit Checklist items on one or many facilities (stored in facilities.site_visit_checklist_progress against accounts.site_visit_checklist).',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_names: { type: 'ARRAY', items: { type: 'STRING' } },
        mark_all_completed: {
          type: 'BOOLEAN',
          description: 'When true, marks every standard checklist item on the facility as completed.',
        },
        reset_all: {
          type: 'BOOLEAN',
          description: 'When true, clears/resets all checklist progress on the facility.',
        },
        item_labels: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Specific checklist item labels or IDs to update.',
        },
        yes_no_answer: {
          type: 'STRING',
          enum: ['yes', 'no'],
          description: 'Optional answer when updating Yes/No checklist items such as drain valves.',
        },
        completed: { type: 'BOOLEAN', description: 'Target completion state (defaults to true).' },
      },
      required: ['facility_names'],
    },
  },
  {
    name: 'manage_invoicing',
    description:
      'Mark one or many facilities as invoiced, paid, or undo invoicing for spcc_plan, spcc_inspection, or ldar.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_names: { type: 'ARRAY', items: { type: 'STRING' } },
        domain: { type: 'STRING', enum: ['spcc_plan', 'spcc_inspection', 'ldar'] },
        action: { type: 'STRING', enum: ['mark_invoiced', 'mark_paid', 'undo'] },
      },
      required: ['facility_names', 'domain', 'action'],
    },
  },
  {
    name: 'log_ldar_surveys',
    description:
      'Log completed Routine, Re-Survey, or Initial LDAR surveys (OGI, Appendix K OGI, AVO, Method 21) for one or many facilities and roll their next due dates forward automatically.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_names: { type: 'ARRAY', items: { type: 'STRING' } },
        survey_date: { type: 'STRING', description: 'YYYY-MM-DD (defaults to today).' },
        survey_method: {
          type: 'STRING',
          enum: ['OGI', 'Appendix K OGI', 'AVO', 'Method 21', 'Acoustic', 'Flyover'],
        },
        survey_reason: {
          type: 'STRING',
          enum: ['Routine', 'Re-Survey', 'Initial', 'Non-Routine'],
        },
        inspector_name: { type: 'STRING' },
        camera_model: { type: 'STRING' },
        camera_serial: { type: 'STRING' },
        temp_f: { type: 'NUMBER' },
        wind_mph: { type: 'NUMBER' },
        sky_conditions: { type: 'STRING' },
        notes: { type: 'STRING' },
      },
      required: ['facility_names'],
    },
  },
  {
    name: 'manage_ldar_leak',
    description:
      'Create/tag a new fugitive leak, log a repair attempt, confirm a leak repaired/closed, or request/approve/deny Delay of Repair (DOR).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['create', 'log_repair', 'confirm_repaired', 'request_dor', 'approve_dor', 'deny_dor'],
        },
        facility_name: { type: 'STRING' },
        leak_tag_id: { type: 'STRING' },
        component_type: { type: 'STRING' },
        component_subtype: { type: 'STRING' },
        component_size: { type: 'STRING' },
        equipment_unit: { type: 'STRING' },
        location_description: { type: 'STRING' },
        detection_method: { type: 'STRING', enum: ['OGI', 'Appendix K OGI', 'Method 21', 'AVO', 'Acoustic'] },
        action_date: { type: 'STRING', description: 'YYYY-MM-DD (defaults to today).' },
        technician_name: { type: 'STRING' },
        repair_method: { type: 'STRING' },
        repair_succeeded: { type: 'BOOLEAN' },
        dor_reason_code: { type: 'STRING' },
        dor_justification: { type: 'STRING' },
        dor_parts_order_number: { type: 'STRING' },
        dor_planned_shutdown_date: { type: 'STRING', description: 'YYYY-MM-DD' },
        notes: { type: 'STRING' },
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_ldar_equipment',
    description:
      'Register a new OGI camera, Method 21 analyzer, calibration gas, or inspector certification, or mark today Appendix K Daily QA verified.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['register', 'verify_daily_qa'] },
        item_category: {
          type: 'STRING',
          enum: ['ogi_camera', 'method21_analyzer', 'cal_gas', 'inspector_cert'],
        },
        name: { type: 'STRING' },
        model: { type: 'STRING' },
        serial_number: { type: 'STRING' },
        assigned_to: { type: 'STRING' },
        expiration_date: { type: 'STRING', description: 'YYYY-MM-DD' },
      },
      required: ['action', 'name'],
    },
  },
  {
    name: 'manage_ldar_facility_inventory',
    description:
      'Add sub-facilities (split monitoring frequencies), process equipment units (e.g. SEP-101, Tank #1), or update EPA Subpart W component counts on a facility.',
    parameters: {
      type: 'OBJECT',
      properties: {
        facility_name: { type: 'STRING' },
        add_sub_facility_name: { type: 'STRING' },
        sub_facility_frequency: {
          type: 'STRING',
          enum: ['weekly', 'monthly', 'bi_monthly', 'quarterly', 'semi_annual', 'annual'],
        },
        sub_facility_method: {
          type: 'STRING',
          enum: ['OGI', 'Appendix K OGI', 'AVO', 'Method 21'],
        },
        add_unit_tag: { type: 'STRING', description: 'e.g. SEP-101, Oil Tank #2' },
        unit_equipment_type: { type: 'STRING', description: 'e.g. Separator, Wellhead, Oil Storage Tank' },
        valves: { type: 'NUMBER' },
        connectors: { type: 'NUMBER' },
        flanges: { type: 'NUMBER' },
        thief_hatches: { type: 'NUMBER' },
        prvs: { type: 'NUMBER' },
        pneumatics: { type: 'NUMBER' },
        pumps_compressors: { type: 'NUMBER' },
        open_ended_lines: { type: 'NUMBER' },
      },
      required: ['facility_name'],
    },
  },
  {
    name: 'build_route',
    description:
      'Build and optimize a new multi-day route in the live app for a list of facilities or a compliance preset (overdue_inspections, open_inspection_findings, overdue_plans, overdue_ldar, open_ldar_leaks, all_active) with optional county filter.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['all', 'spcc_plan', 'spcc_inspection', 'ldar'],
        },
        filter_preset: {
          type: 'STRING',
          enum: [
            'explicit_list',
            'overdue_inspections',
            'open_inspection_findings',
            'overdue_plans',
            'overdue_ldar',
            'open_ldar_leaks',
            'all_active',
          ],
        },
        facility_names: { type: 'ARRAY', items: { type: 'STRING' } },
        county: { type: 'STRING' },
      },
      required: ['mode', 'filter_preset'],
    },
  },
  {
    name: 'manage_routes_and_home_base',
    description:
      'Load a saved route by name, rename a saved route, add facilities to the currently active route, move stops to another Day on the active route, reset route completion status (spcc_inspection, spcc_plan, ldar, or all), or set/update a Team Home Base.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: [
            'load_saved_route',
            'rename_saved_route',
            'add_stops_to_current_route',
            'move_stops_to_day',
            'reset_route_status',
            'set_home_base',
          ],
        },
        route_name: { type: 'STRING', description: 'Saved route name to load or rename.' },
        new_route_name: { type: 'STRING', description: 'New name when renaming a saved route.' },
        facility_names: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Facilities to add or move on the active route.' },
        to_day: { type: 'NUMBER', description: 'Target day number (1, 2, 3...) when moving stops.' },
        reset_scope: {
          type: 'STRING',
          enum: ['spcc_inspection', 'spcc_plan', 'ldar', 'all'],
          description: 'Route status domain to reset.',
        },
        team_number: { type: 'NUMBER', description: 'Team number for Home Base (defaults to 1).' },
        home_base_address: { type: 'STRING' },
        home_base_latitude: { type: 'NUMBER' },
        home_base_longitude: { type: 'NUMBER' },
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_custom_surveys',
    description:
      'Create or toggle a custom survey type, add a field to a custom survey type, or record custom survey field data for a facility.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['create_survey_type', 'toggle_survey_type', 'add_field', 'record_facility_data'],
        },
        survey_type_name: { type: 'STRING' },
        description: { type: 'STRING' },
        visit_duration_minutes: { type: 'NUMBER' },
        enabled: { type: 'BOOLEAN' },
        field_name: { type: 'STRING' },
        field_type: {
          type: 'STRING',
          enum: ['text', 'textarea', 'number', 'date', 'datetime', 'select', 'checkbox'],
        },
        field_required: { type: 'BOOLEAN' },
        facility_name: { type: 'STRING' },
        field_value: { type: 'STRING' },
      },
      required: ['action', 'survey_type_name'],
    },
  },
  {
    name: 'manage_facility_comments',
    description: 'Add a comment/note to a facility or mark existing open comments on a facility as resolved.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', enum: ['add', 'resolve_all_for_facility'] },
        facility_name: { type: 'STRING' },
        body: { type: 'STRING' },
      },
      required: ['action', 'facility_name'],
    },
  },
  {
    name: 'update_route_settings',
    description:
      'Update account-wide route planning and workday constraint settings (start time, return-by time, max hours/day, max facilities/day, lunch break, team count, and visit durations for All, Inspections, Plans, and LDAR).',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_time: { type: 'STRING' },
        return_by_time: { type: 'STRING' },
        max_hours_per_day: { type: 'NUMBER' },
        max_facilities_per_day: { type: 'NUMBER' },
        lunch_break_minutes: { type: 'NUMBER' },
        default_visit_duration_minutes: { type: 'NUMBER' },
        inspection_visit_duration_minutes: { type: 'NUMBER' },
        plan_visit_duration_minutes: { type: 'NUMBER' },
        ldar_visit_duration_minutes: { type: 'NUMBER' },
        team_count: { type: 'NUMBER' },
      },
    },
  },
];

function matchFacilities(
  rawFacilities: Array<Record<string, any>>,
  names?: string[],
  countyFilter?: string,
): Array<Record<string, any>> {
  let pool = rawFacilities;
  if (countyFilter && countyFilter.trim()) {
    const cf = countyFilter.trim().toLowerCase();
    pool = pool.filter((f) => f.status !== 'sold' && String(f.county || '').toLowerCase().includes(cf));
  }
  if (!names || names.length === 0) {
    return countyFilter ? pool : [];
  }
  const matched = new Map<string, Record<string, any>>();
  for (const rawQuery of names) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) continue;
    const exact =
      pool.find(
        (f) =>
          f.id.toLowerCase() === q ||
          String(f.name || '').trim().toLowerCase() === q ||
          String(f.camino_facility_id || '').trim().toLowerCase() === q,
      ) ||
      pool.find(
        (f) =>
          String(f.name || '').toLowerCase().includes(q) ||
          String(f.camino_facility_id || '').toLowerCase().includes(q),
      );
    if (exact) matched.set(exact.id, exact);
  }
  return Array.from(matched.values());
}

async function executeToolCall(
  name: string,
  args: Record<string, any>,
  context: {
    accountId: string;
    authUserId: string;
    authorName: string;
    snapshot: Awaited<ReturnType<typeof loadSnapshot>>;
    uiActions: UIActionPayload[];
    toolBadges: ToolBadgePayload[];
  },
): Promise<Record<string, unknown>> {
  const { accountId, authUserId, authorName, snapshot, uiActions, toolBadges } = context;
  const today = new Date().toISOString().slice(0, 10);

  try {
    if (name === 'navigate_and_open_ui') {
      const actionType = args.action_type;
      if (actionType === 'navigate_view') {
        const view = args.view || 'facilities';
        const mode = args.mode;
        const settingsTab = args.settings_tab;
        const label = `Open ${view}${settingsTab ? ` → ${settingsTab}` : ''}${mode ? ` (${mode.toUpperCase()})` : ''}`;
        uiActions.push({ kind: 'navigate_view', view, mode, settingsTab, label });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, navigated_to: view, mode, settings_tab: settingsTab };
      }
      if (actionType === 'filter_facilities_table') {
        const selected = args.select_facility_names?.length
          ? matchFacilities(snapshot.rawFacilities, args.select_facility_names).map((f) => f.id)
          : undefined;
        const label = `Update Facilities Table View${args.mode ? ` (${args.mode.toUpperCase()})` : ''}`;
        uiActions.push({
          kind: 'filter_facilities_table',
          mode: args.mode,
          searchQuery: args.search_query,
          quickFilter: args.quick_filter,
          invoiceView: args.invoice_view,
          invoiceFilter: args.invoice_filter,
          selectFacilityIds: selected,
          openBulkLdarModal: args.open_bulk_ldar_modal,
          label,
        });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, filtered: true, selected_count: selected?.length ?? 0 };
      }
      if (actionType === 'switch_account') {
        const q = String(args.account_name || '').trim().toLowerCase();
        const targetAcct = snapshot.agencyAccounts.find(
          (a: any) =>
            String(a.account_name || '').toLowerCase().includes(q) ||
            String(a.company_name || '').toLowerCase().includes(q),
        );
        if (!targetAcct) {
          return {
            success: false,
            error: `Account "${args.account_name}" not found. Available accounts: ${snapshot.agencyAccounts.map((a: any) => a.company_name || a.account_name).join(', ')}`,
          };
        }
        const acctLabel = targetAcct.company_name || targetAcct.account_name;
        const label = `Switch to ${acctLabel}`;
        uiActions.push({
          kind: 'switch_account',
          accountId: targetAcct.id,
          accountName: acctLabel,
          label,
        });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, switched_to: acctLabel };
      }
      if (actionType === 'open_hub') {
        const hub = args.hub || 'ldar_overview';
        const tab = args.tab;
        const hubNames: Record<string, string> = {
          ldar_overview: 'LDAR Insights & Hub',
          ldar_reports: 'LDAR Reports',
          spcc_overview: 'SPCC Plans Overview',
          inspections_overview: 'Inspections Overview',
        };
        const label = `Open ${hubNames[hub] || hub}${tab ? ` (${tab})` : ''}`;
        uiActions.push({ kind: 'open_hub', hub, tab, label });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, opened_hub: hub, tab };
      }
      const matched = matchFacilities(snapshot.rawFacilities, [args.facility_name || ''])[0];
      if (!matched) {
        return { success: false, error: `No facility found matching "${args.facility_name}"` };
      }
      if (actionType === 'show_on_map') {
        if (matched.latitude == null || matched.longitude == null) {
          return { success: false, error: `${matched.name} has no GPS coordinates on file.` };
        }
        const label = `Show ${matched.name} on Map`;
        uiActions.push({
          kind: 'show_on_map',
          latitude: Number(matched.latitude),
          longitude: Number(matched.longitude),
          facilityName: matched.name,
          label,
        });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, facility: matched.name };
      }
      const modal = args.facility_modal || 'general';
      const modalLabels: Record<string, string> = {
        ldar: 'LDAR',
        spcc_plan: 'SPCC Plan',
        inspection_findings: 'Inspection Findings',
        general: 'Details',
      };
      const label = `Open ${matched.name} (${modalLabels[modal] || 'Details'})`;
      uiActions.push({
        kind: 'open_facility',
        facilityId: matched.id,
        facilityName: matched.name,
        modal,
        tab: args.tab,
        label,
      });
      toolBadges.push({ tool: name, summary: label, status: 'ok' });
      return { success: true, facility: matched.name, modal, tab: args.tab };
    }

    if (name === 'create_facility') {
      if (!args.name?.trim()) return { success: false, error: 'Facility name is required.' };
      const ipDate = args.first_prod_date || null;
      const spccDue =
        args.spcc_due_date || (ipDate ? addDaysIso(ipDate, 180) : null);
      const wells: Record<string, string | null> = {};
      if (Array.isArray(args.well_names)) {
        args.well_names.slice(0, 6).forEach((w: string, i: number) => {
          wells[`well_name_${i + 1}`] = String(w).trim() || null;
        });
      }
      const { data: created, error } = await supabase
        .from('facilities')
        .insert({
          account_id: accountId,
          user_id: authUserId,
          upload_batch_id: crypto.randomUUID(),
          name: args.name.trim(),
          camino_facility_id: args.camino_facility_id || null,
          facility_group: args.facility_group || null,
          county: args.county || null,
          state_code: args.state_code || snapshot.defaultStateCode || 'OK',
          latitude: args.latitude ?? 35.4676,
          longitude: args.longitude ?? -97.5164,
          first_prod_date: ipDate,
          spcc_due_date: spccDue,
          estimated_oil_per_day: args.estimated_oil_per_day ?? null,
          berm_length: args.berm_length ?? null,
          berm_width: args.berm_width ?? null,
          berm_depth_inches: args.berm_depth_inches ?? null,
          status: 'active',
          visit_duration_minutes: 30,
          ldar_survey_frequency: args.ldar_survey_frequency || 'quarterly',
          ldar_primary_method: args.ldar_primary_method || 'OGI',
          ldar_facility_type: args.ldar_facility_type || 'Well Site',
          ldar_region_basin: args.ldar_region_basin || null,
          ldar_applicable_regulations: args.ldar_applicable_regulations || ['EPA NSPS OOOOb'],
          tags: args.tags || [],
          notes: args.notes || null,
          ...wells,
        })
        .select('*')
        .single();
      if (error) throw new Error(error.message);
      const summary = `Created facility ${created.name}`;
      uiActions.push({ kind: 'refresh_data', summary });
      uiActions.push({
        kind: 'open_facility',
        facilityId: created.id,
        facilityName: created.name,
        modal: 'general',
        label: `Open ${created.name}`,
      });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, facility: created };
    }

    if (name === 'update_facilities') {
      const targets = matchFacilities(
        snapshot.rawFacilities,
        args.facility_names,
        args.county_filter,
      );
      if (targets.length === 0) {
        return { success: false, error: 'No matching facilities found.' };
      }
      const nowIso = new Date().toISOString();
      const basePatch: Record<string, unknown> = {};
      if (args.status) {
        basePatch.status = args.status;
        basePatch.sold_at = args.status === 'sold' ? nowIso : null;
      }
      if (args.county !== undefined) basePatch.county = args.county || null;
      if (args.facility_group !== undefined) basePatch.facility_group = args.facility_group || null;
      if (args.latitude !== undefined) basePatch.latitude = args.latitude;
      if (args.longitude !== undefined) basePatch.longitude = args.longitude;
      if (args.first_prod_date !== undefined) basePatch.first_prod_date = args.first_prod_date || null;
      if (args.spcc_pe_stamp_date !== undefined) basePatch.spcc_pe_stamp_date = args.spcc_pe_stamp_date || null;
      if (args.recertified_date !== undefined) basePatch.recertified_date = args.recertified_date || null;
      if (args.spcc_workflow_status !== undefined) {
        basePatch.spcc_workflow_status = args.spcc_workflow_status;
        basePatch.spcc_workflow_status_overridden = true;
      }
      if (args.recertification_decision !== undefined) {
        basePatch.recertification_decision = args.recertification_decision;
        basePatch.recertification_decision_at = nowIso;
      }
      if (args.photos_taken !== undefined) basePatch.photos_taken = Boolean(args.photos_taken);
      if (args.field_visit_date !== undefined) basePatch.field_visit_date = args.field_visit_date || null;
      if (args.estimated_oil_per_day !== undefined) basePatch.estimated_oil_per_day = args.estimated_oil_per_day;
      if (args.berm_length !== undefined) basePatch.berm_length = args.berm_length;
      if (args.berm_width !== undefined) basePatch.berm_width = args.berm_width;
      if (args.berm_depth_inches !== undefined) basePatch.berm_depth_inches = args.berm_depth_inches;
      if (args.ldar_survey_frequency !== undefined) basePatch.ldar_survey_frequency = args.ldar_survey_frequency;
      if (args.ldar_primary_method !== undefined) basePatch.ldar_primary_method = args.ldar_primary_method;
      if (args.ldar_facility_type !== undefined) basePatch.ldar_facility_type = args.ldar_facility_type;
      if (args.ldar_region_basin !== undefined) basePatch.ldar_region_basin = args.ldar_region_basin || null;
      if (args.ldar_applicable_regulations !== undefined) basePatch.ldar_applicable_regulations = args.ldar_applicable_regulations;
      if (args.ldar_last_survey_date !== undefined) basePatch.ldar_last_survey_date = args.ldar_last_survey_date || null;
      if (args.ldar_next_survey_due !== undefined) basePatch.ldar_next_survey_due = args.ldar_next_survey_due || null;
      if (args.ldar_site_plan_completed !== undefined) {
        const done = Boolean(args.ldar_site_plan_completed);
        basePatch.ldar_site_plan_completed = done;
        basePatch.ldar_site_plan_completed_at = done ? nowIso : null;
        basePatch.ldar_site_plan_completed_by = done ? authUserId : null;
      }
      if (args.ldar_observation_path_completed !== undefined) {
        const done = Boolean(args.ldar_observation_path_completed);
        basePatch.ldar_observation_path_completed = done;
        basePatch.ldar_observation_path_completed_at = done ? nowIso : null;
        basePatch.ldar_observation_path_completed_by = done ? authUserId : null;
      }
      if (args.notes !== undefined) basePatch.notes = args.notes;

      for (const fac of targets) {
        const facPatch = { ...basePatch };
        const effectiveFreq = (args.ldar_survey_frequency ?? fac.ldar_survey_frequency ?? 'quarterly') as string;
        const effectiveLast = (args.ldar_last_survey_date ?? fac.ldar_last_survey_date) as string | null;
        if (
          (args.ldar_survey_frequency !== undefined || args.ldar_last_survey_date !== undefined) &&
          args.ldar_next_survey_due === undefined
        ) {
          if (effectiveFreq === 'exempt') {
            facPatch.ldar_next_survey_due = null;
            facPatch.ldar_earliest_window_date = null;
          } else if (effectiveLast && LDAR_FREQ_DAYS[effectiveFreq]) {
            facPatch.ldar_next_survey_due = addDaysIso(effectiveLast, LDAR_FREQ_DAYS[effectiveFreq].dueDays);
            facPatch.ldar_earliest_window_date = addDaysIso(effectiveLast, LDAR_FREQ_DAYS[effectiveFreq].windowDays);
          }
        }
        if (args.add_tags?.length || args.remove_tags?.length) {
          const existingTags = new Set<string>(Array.isArray(fac.tags) ? fac.tags : []);
          for (const t of args.add_tags ?? []) if (t) existingTags.add(String(t).trim());
          for (const t of args.remove_tags ?? []) existingTags.delete(String(t).trim());
          facPatch.tags = Array.from(existingTags);
        }
        const { error } = await supabase.from('facilities').update(facPatch).eq('id', fac.id);
        if (error) throw new Error(error.message);
      }

      const summary = `Updated ${targets.length} facilit${targets.length === 1 ? 'y' : 'ies'}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return {
        success: true,
        updated_count: targets.length,
        facilities: targets.map((f) => f.name),
      };
    }

    if (name === 'manage_spcc_berm_plans') {
      const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name])[0];
      if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
      const bermIdx = Math.max(1, Math.min(6, Number(args.berm_index) || 1));
      const existingBerms = snapshot.bermPlansByFac.get(fac.id) || [];
      const targetBerm = existingBerms.find((b) => b.berm_index === bermIdx);
      const nowIso = new Date().toISOString();

      const bermPayload: Record<string, unknown> = {
        facility_id: fac.id,
        berm_index: bermIdx,
        updated_at: nowIso,
      };
      if (args.berm_label !== undefined) bermPayload.berm_label = args.berm_label;
      if (args.pe_stamp_date !== undefined) bermPayload.pe_stamp_date = args.pe_stamp_date || null;
      if (args.recertified_date !== undefined) bermPayload.recertified_date = args.recertified_date || null;
      if (args.recertification_decision !== undefined) {
        bermPayload.recertification_decision = args.recertification_decision;
        bermPayload.recertification_decision_at = nowIso;
      }
      if (args.recertification_decision_notes !== undefined) {
        bermPayload.recertification_decision_notes = args.recertification_decision_notes;
      }
      if (args.photos_taken !== undefined) bermPayload.photos_taken = Boolean(args.photos_taken);
      if (args.field_visit_date !== undefined) bermPayload.field_visit_date = args.field_visit_date || null;
      if (args.workflow_status !== undefined) {
        bermPayload.workflow_status = args.workflow_status;
        bermPayload.workflow_status_overridden = true;
      }
      if (Array.isArray(args.assigned_well_indices)) {
        bermPayload.assigned_well_indices = args.assigned_well_indices;
      }

      if (targetBerm) {
        const { error } = await supabase.from('spcc_plans').update(bermPayload).eq('id', targetBerm.id);
        if (error) throw new Error(error.message);
      } else {
        const { error } = await supabase.from('spcc_plans').insert({
          photos_taken: false,
          workflow_status_overridden: false,
          assigned_well_indices: [1],
          ...bermPayload,
        });
        if (error) throw new Error(error.message);
      }

      const summary = `Updated SPCC Berm #${bermIdx} on ${fac.name}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, facility: fac.name, berm_index: bermIdx };
    }

    if (name === 'record_spcc_inspection_completion') {
      const targets = matchFacilities(snapshot.rawFacilities, args.facility_names);
      if (targets.length === 0) return { success: false, error: 'No matching facilities found.' };
      const dateStr = args.inspection_date || today;
      const compType = args.completion_type === 'external' ? 'external' : 'internal';
      const ids = targets.map((t) => t.id);
      const { error } = await supabase
        .from('facilities')
        .update({
          spcc_inspection_date: dateStr,
          spcc_completion_type: compType,
        })
        .in('id', ids);
      if (error) throw new Error(error.message);
      const summary = `Marked ${targets.length} SPCC inspection${targets.length === 1 ? '' : 's'} completed (${compType})`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, updated_count: targets.length, facilities: targets.map((f) => f.name) };
    }

    if (name === 'manage_inspection_findings') {
      const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name])[0];
      if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
      const latestIns = snapshot.latestInspectionByFac.get(fac.id);
      if (!latestIns) {
        return { success: false, error: `No completed SPCC inspection on file for ${fac.name}.` };
      }

      const { data: tmpl } = await supabase
        .from('inspection_templates')
        .select('questions')
        .eq('id', latestIns.template_id)
        .maybeSingle();
      const qMap = new Map<string, { text: string; category?: string }>();
      for (const q of (tmpl?.questions as any[]) ?? []) {
        if (q?.id) qMap.set(String(q.id), { text: String(q.text || q.id), category: q.category });
      }

      const flagged: Array<Record<string, any>> = (latestIns.responses ?? []).filter(
        (r: any) => r && (r.answer === 'no' || r.action_required),
      );
      const doneSet = snapshot.followupsByIns.get(latestIns.id) ?? new Set<string>();

      if (args.action === 'get_details') {
        const detailed = flagged.map((fItem, idx) => {
          const qInfo = qMap.get(fItem.question_id);
          return {
            index: idx + 1,
            question_id: fItem.question_id,
            category: qInfo?.category || null,
            question_text: qInfo?.text || fItem.question_id,
            answer: fItem.answer,
            action_required: Boolean(fItem.action_required),
            action_notes: fItem.action_notes || null,
            comments: fItem.comments || null,
            checked_off: doneSet.has(fItem.question_id),
          };
        });
        uiActions.push({
          kind: 'open_facility',
          facilityId: fac.id,
          facilityName: fac.name,
          modal: 'inspection_findings',
          label: `Open Findings Modal (${fac.name})`,
        });
        toolBadges.push({
          tool: name,
          summary: `Loaded ${detailed.length} inspection finding(s) for ${fac.name}`,
          status: 'ok',
        });
        return {
          success: true,
          facility: fac.name,
          conducted_at: String(latestIns.conducted_at).slice(0, 10),
          inspector: latestIns.inspector_name,
          findings: detailed,
        };
      }

      if (flagged.length === 0) {
        return { success: true, facility: fac.name, message: 'No flagged items on the latest inspection.' };
      }

      const targetItems = args.all_items
        ? flagged
        : flagged.filter((fItem) => {
            const qText = (qMap.get(fItem.question_id)?.text || fItem.question_id).toLowerCase();
            return (args.question_matches || []).some((m: string) => {
              const needle = String(m || '').toLowerCase().trim();
              return needle && (qText.includes(needle) || String(fItem.question_id).toLowerCase() === needle);
            });
          });

      if (targetItems.length === 0) {
        return { success: false, error: 'No matching flagged items found for those keywords.' };
      }

      if (args.action === 'check_off') {
        const nowIso = new Date().toISOString();
        const rows = targetItems.map((it) => ({
          inspection_id: latestIns.id,
          question_id: it.question_id,
          completed_at: nowIso,
          completed_by: authUserId,
        }));
        const { error } = await supabase
          .from('inspection_item_followups')
          .upsert(rows, { onConflict: 'inspection_id,question_id' });
        if (error) throw new Error(error.message);
      } else {
        const { error } = await supabase
          .from('inspection_item_followups')
          .delete()
          .eq('inspection_id', latestIns.id)
          .in('question_id', targetItems.map((it) => it.question_id));
        if (error) throw new Error(error.message);
      }

      const verb = args.action === 'check_off' ? 'Checked off' : 'Unchecked';
      const summary = `${verb} ${targetItems.length} inspection finding(s) on ${fac.name}`;
      uiActions.push({ kind: 'refresh_data', summary });
      uiActions.push({
        kind: 'open_facility',
        facilityId: fac.id,
        facilityName: fac.name,
        modal: 'inspection_findings',
        label: `View Findings (${fac.name})`,
      });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, facility: fac.name, updated_count: targetItems.length };
    }

    if (name === 'update_site_visit_checklist') {
      const targets = matchFacilities(snapshot.rawFacilities, args.facility_names);
      if (targets.length === 0) return { success: false, error: 'No matching facilities found.' };
      const template = snapshot.checklistTemplate;
      const targetCompleted = args.completed !== false;
      const nowIso = new Date().toISOString();

      for (const fac of targets) {
        if (args.reset_all) {
          const { error } = await supabase
            .from('facilities')
            .update({ site_visit_checklist_progress: {} })
            .eq('id', fac.id);
          if (error) throw new Error(error.message);
          continue;
        }

        const nextProgress: Record<string, string> =
          fac.site_visit_checklist_progress && typeof fac.site_visit_checklist_progress === 'object'
            ? { ...fac.site_visit_checklist_progress }
            : {};

        for (const item of template) {
          const matches =
            args.mark_all_completed ||
            (args.item_labels || []).some((lbl: string) => {
              const q = String(lbl || '').toLowerCase().trim();
              return q && (item.label.toLowerCase().includes(q) || item.id.toLowerCase() === q);
            });
          if (!matches) continue;

          if (targetCompleted) {
            nextProgress[item.id] = nowIso;
            if (item.id === 'drain_valves_presence' || args.yes_no_answer) {
              const ans = args.yes_no_answer === 'no' ? 'no' : 'yes';
              nextProgress[`__answer:${item.id}`] = JSON.stringify({ answer: ans, answeredAt: nowIso });
            }
          } else {
            delete nextProgress[item.id];
            delete nextProgress[`__answer:${item.id}`];
          }
        }

        const { error } = await supabase
          .from('facilities')
          .update({ site_visit_checklist_progress: nextProgress })
          .eq('id', fac.id);
        if (error) throw new Error(error.message);
      }

      const summary = `Updated site visit checklist on ${targets.length} facilit${targets.length === 1 ? 'y' : 'ies'}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, count: targets.length, facilities: targets.map((f) => f.name) };
    }

    if (name === 'manage_invoicing') {
      const targets = matchFacilities(snapshot.rawFacilities, args.facility_names);
      if (targets.length === 0) return { success: false, error: 'No matching facilities found.' };
      const nowIso = new Date().toISOString();
      const prefix =
        args.domain === 'spcc_plan'
          ? 'plan'
          : args.domain === 'spcc_inspection'
            ? 'inspection'
            : 'ldar';
      const patch =
        args.action === 'mark_paid'
          ? {
              [`${prefix}_invoiced`]: true,
              [`${prefix}_invoiced_at`]: nowIso,
              [`${prefix}_paid`]: true,
              [`${prefix}_paid_at`]: nowIso,
            }
          : args.action === 'mark_invoiced'
            ? {
                [`${prefix}_invoiced`]: true,
                [`${prefix}_invoiced_at`]: nowIso,
              }
            : {
                [`${prefix}_invoiced`]: false,
                [`${prefix}_invoiced_at`]: null,
                [`${prefix}_paid`]: false,
                [`${prefix}_paid_at`]: null,
              };
      const { error } = await supabase
        .from('facilities')
        .update(patch)
        .in(
          'id',
          targets.map((t) => t.id),
        );
      if (error) throw new Error(error.message);
      const summary = `${args.action.replace('_', ' ')} (${prefix.toUpperCase()}) for ${targets.length} site${targets.length === 1 ? '' : 's'}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, count: targets.length, facilities: targets.map((f) => f.name) };
    }

    if (name === 'log_ldar_surveys') {
      const targets = matchFacilities(snapshot.rawFacilities, args.facility_names);
      if (targets.length === 0) return { success: false, error: 'No matching facilities found.' };
      const surveyDate = args.survey_date || today;
      const nowIso = new Date().toISOString();
      const startedIso = new Date(`${surveyDate}T08:00:00Z`).toISOString();
      const rows = targets.map((fac) => ({
        account_id: accountId,
        facility_id: fac.id,
        survey_method: args.survey_method || fac.ldar_primary_method || 'OGI',
        survey_reason: args.survey_reason || 'Routine',
        status: 'completed',
        inspector_name: args.inspector_name || authorName,
        additional_inspectors: [],
        survey_date: surveyDate,
        started_at: startedIso,
        ended_at: nowIso,
        camera_model: (args.survey_method || fac.ldar_primary_method) === 'AVO' ? null : args.camera_model || 'FLIR GF320',
        camera_serial: args.camera_serial || null,
        daily_qa_completed: true,
        daily_qa_mode: 'operating_envelope',
        temp_start_f: args.temp_f ?? null,
        temp_end_f: args.temp_f ?? null,
        wind_speed_avg_mph: args.wind_mph ?? null,
        wind_speed_max_mph: args.wind_mph ?? null,
        sky_conditions: args.sky_conditions || 'Clear',
        deviated_from_plan: false,
        leaks_found_count: 0,
        leaks_repaired_during_survey: 0,
        notes: args.notes || null,
        created_by: authUserId,
        updated_at: nowIso,
      }));
      const { error: insErr } = await supabase.from('ldar_surveys').insert(rows);
      if (insErr) throw new Error(insErr.message);

      const surveyReason = args.survey_reason || 'Routine';
      for (const fac of targets) {
        if (surveyReason !== 'Routine' && fac.ldar_last_survey_date) continue;
        if (fac.ldar_last_survey_date && surveyDate < fac.ldar_last_survey_date) continue;
        const freq = (fac.ldar_survey_frequency || 'quarterly') as string;
        const cfg = LDAR_FREQ_DAYS[freq] || LDAR_FREQ_DAYS.quarterly;
        const patch =
          freq === 'exempt'
            ? { ldar_last_survey_date: surveyDate }
            : {
                ldar_last_survey_date: surveyDate,
                ldar_next_survey_due: addDaysIso(surveyDate, cfg.dueDays),
                ldar_earliest_window_date: addDaysIso(surveyDate, cfg.windowDays),
              };
        await supabase.from('facilities').update(patch).eq('id', fac.id);
      }

      const summary = `Logged completed LDAR survey (${surveyDate}) for ${targets.length} site${targets.length === 1 ? '' : 's'}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, count: targets.length, facilities: targets.map((f) => f.name) };
    }

    if (name === 'manage_ldar_leak') {
      const action = args.action;
      const actionDate = args.action_date || today;
      const tech = args.technician_name || authorName;

      if (action === 'create') {
        const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name || ''])[0];
        if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
        const tagId = args.leak_tag_id || `LT-${Math.floor(100000 + Math.random() * 900000)}`;
        const faarDue = addDaysIso(actionDate, 15);
        const repairDue = addDaysIso(actionDate, 30);
        const confirmDue = addDaysIso(repairDue, 15);
        const isDor = Boolean(args.dor_reason_code || args.dor_justification);
        const { data: created, error } = await supabase
          .from('ldar_leaks')
          .insert({
            account_id: accountId,
            facility_id: fac.id,
            leak_tag_id: tagId,
            component_type: args.component_type || 'Valve',
            component_subtype: args.component_subtype || 'Ball Valve',
            component_size: args.component_size || '2"',
            equipment_unit: args.equipment_unit || null,
            location_description: args.location_description || null,
            detection_method: args.detection_method || 'OGI',
            detected_at: actionDate,
            detected_by: tech,
            status: isDor ? 'dor_pending' : 'detected',
            applicable_regulations: fac.ldar_applicable_regulations?.length
              ? fac.ldar_applicable_regulations
              : ['EPA NSPS OOOOb'],
            faar_due_date: faarDue,
            final_repair_due_date: repairDue,
            confirmation_due_date: confirmDue,
            dor_status: isDor ? 'pending' : 'none',
            dor_requested_at: isDor ? new Date().toISOString() : null,
            dor_requested_by: isDor ? tech : null,
            dor_reason_code: args.dor_reason_code || null,
            dor_justification: args.dor_justification || null,
            dor_parts_order_number: args.dor_parts_order_number || null,
            dor_planned_shutdown_date: args.dor_planned_shutdown_date || null,
            estimated_co2e_mt_yr: 4.5,
            notes: args.notes || null,
            created_by: authUserId,
          })
          .select('*')
          .single();
        if (error) throw new Error(error.message);
        const summary = `Tagged fugitive leak ${tagId} at ${fac.name}`;
        uiActions.push({ kind: 'refresh_data', summary });
        uiActions.push({
          kind: 'open_facility',
          facilityId: fac.id,
          facilityName: fac.name,
          modal: 'ldar',
          tab: 'leaks',
          label: `View Leaks at ${fac.name}`,
        });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, leak: created };
      }

      let existingLeak = snapshot.leaks.find(
        (l) => args.leak_tag_id && l.leak_tag_id.toLowerCase() === String(args.leak_tag_id).toLowerCase(),
      );
      if (!existingLeak && args.facility_name) {
        const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name])[0];
        if (fac) {
          existingLeak = snapshot.leaks.find((l) => l.facility_id === fac.id && l.status !== 'repaired');
        }
      }
      if (!existingLeak) {
        return { success: false, error: 'Matching open leak not found.' };
      }

      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (action === 'log_repair') {
        const succeeded = args.repair_succeeded !== false;
        const methodUsed = args.repair_method || 'Tightened Packing / Gland Nut';
        const prevAttempts = Array.isArray((existingLeak as any).repair_attempts)
          ? (existingLeak as any).repair_attempts
          : [];
        patch.repair_attempts = [
          ...prevAttempts,
          {
            id: crypto.randomUUID(),
            attempt_date: actionDate,
            technician_name: tech,
            repair_action: methodUsed,
            repair_succeeded: succeeded,
            ...(args.notes ? { notes: args.notes } : {}),
          },
        ];
        if (!existingLeak.first_attempt_date) {
          patch.first_attempt_date = actionDate;
          patch.first_attempt_by = tech;
        }
        if (succeeded) {
          patch.repaired_date = actionDate;
          patch.repaired_by = tech;
          patch.repair_method = methodUsed;
          patch.status = 'pending_confirmation';
          patch.confirmation_due_date = addDaysIso(actionDate, 15);
        } else {
          patch.status = 'repair_attempted';
        }
      } else if (action === 'confirm_repaired') {
        patch.status = 'repaired';
        patch.repaired_date = existingLeak.repaired_date || actionDate;
        patch.confirmed_date = actionDate;
        patch.confirmed_by = tech;
        patch.confirmation_method = args.detection_method || 'OGI';
        patch.confirmation_reading = 0;
        patch.confirmation_passed = true;
      } else if (action === 'request_dor') {
        patch.status = 'dor_pending';
        patch.dor_status = 'pending';
        patch.dor_requested_at = new Date().toISOString();
        patch.dor_requested_by = tech;
        patch.dor_reason_code = args.dor_reason_code || 'Requires Facility / Process Unit Shutdown';
        patch.dor_justification = args.dor_justification || args.notes || null;
        patch.dor_parts_order_number = args.dor_parts_order_number || null;
        patch.dor_planned_shutdown_date = args.dor_planned_shutdown_date || null;
      } else if (action === 'approve_dor') {
        patch.status = 'dor_approved';
        patch.dor_status = 'approved';
        patch.dor_reviewed_by = tech;
        patch.dor_reviewed_at = new Date().toISOString();
        patch.dor_extended_due_date =
          args.dor_planned_shutdown_date || addDaysIso(existingLeak.detected_at, 730);
      } else if (action === 'deny_dor') {
        patch.status = existingLeak.first_attempt_date ? 'repair_attempted' : 'detected';
        patch.dor_status = 'denied';
        patch.dor_reviewed_by = tech;
        patch.dor_reviewed_at = new Date().toISOString();
      }

      const { error: upErr } = await supabase.from('ldar_leaks').update(patch).eq('id', existingLeak.id);
      if (upErr) throw new Error(upErr.message);

      const summary = `Updated leak ${existingLeak.leak_tag_id} (${action.replace('_', ' ')})`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, leak_tag_id: existingLeak.leak_tag_id, new_status: patch.status };
    }

    if (name === 'manage_ldar_equipment') {
      if (args.action === 'verify_daily_qa') {
        const found = snapshot.equipment.find((e: any) =>
          String(e.name || '').toLowerCase().includes(String(args.name || '').toLowerCase()),
        );
        if (!found) return { success: false, error: `Equipment "${args.name}" not found.` };
        const { error } = await supabase
          .from('ldar_equipment_certifications')
          .update({ daily_qa_verified_date: today })
          .eq('id', found.id);
        if (error) throw new Error(error.message);
        const summary = `Verified Daily QA for ${found.name}`;
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, equipment: found.name, daily_qa_verified_date: today };
      }

      const { error } = await supabase.from('ldar_equipment_certifications').insert({
        account_id: accountId,
        item_category: args.item_category || 'ogi_camera',
        name: args.name,
        model: args.model || 'FLIR GF320',
        serial_number: args.serial_number || null,
        assigned_to: args.assigned_to || authorName,
        expiration_date: args.expiration_date || null,
        daily_qa_verified_date: today,
        status: 'active',
        created_by: authUserId,
      });
      if (error) throw new Error(error.message);
      const summary = `Registered ${args.name}`;
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, registered: args.name };
    }

    if (name === 'manage_ldar_facility_inventory') {
      const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name])[0];
      if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
      const currentInv =
        fac.ldar_equipment_inventory && typeof fac.ldar_equipment_inventory === 'object'
          ? { ...fac.ldar_equipment_inventory }
          : {};
      const subFacilities = Array.isArray(currentInv.sub_facilities) ? [...currentInv.sub_facilities] : [];
      const equipmentUnits = Array.isArray(currentInv.equipment_units) ? [...currentInv.equipment_units] : [];
      const componentCounts = {
        valves: 24,
        connectors: 68,
        flanges: 16,
        thief_hatches: 4,
        prvs: 2,
        pneumatics: 4,
        pumps_compressors: 1,
        open_ended_lines: 0,
        ...(currentInv.component_counts || {}),
      };

      if (args.add_sub_facility_name?.trim()) {
        subFacilities.push({
          id: crypto.randomUUID(),
          name: args.add_sub_facility_name.trim(),
          frequency: args.sub_facility_frequency || 'monthly',
          method: args.sub_facility_method || 'OGI',
        });
      }
      if (args.add_unit_tag?.trim()) {
        equipmentUnits.push({
          id: crypto.randomUUID(),
          unit_tag: args.add_unit_tag.trim(),
          equipment_type: args.unit_equipment_type || 'Separator',
          operating_status: 'active',
        });
      }
      for (const k of [
        'valves',
        'connectors',
        'flanges',
        'thief_hatches',
        'prvs',
        'pneumatics',
        'pumps_compressors',
        'open_ended_lines',
      ]) {
        if (args[k] !== undefined) componentCounts[k] = Number(args[k]);
      }

      const nextInv = {
        sub_facilities: subFacilities,
        equipment_units: equipmentUnits,
        component_counts: componentCounts,
      };
      const { error } = await supabase
        .from('facilities')
        .update({ ldar_equipment_inventory: nextInv })
        .eq('id', fac.id);
      if (error) throw new Error(error.message);

      const summary = `Updated LDAR equipment & component inventory on ${fac.name}`;
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, facility: fac.name, inventory: nextInv };
    }

    if (name === 'build_route') {
      const mode = (args.mode || 'all') as 'all' | 'spcc_plan' | 'spcc_inspection' | 'ldar';
      const preset = args.filter_preset || 'explicit_list';
      const oneYearAgo = addDaysIso(today, -365);
      let pool = snapshot.rawFacilities.filter((f) => f.status !== 'sold');
      if (args.county) {
        const cf = String(args.county).toLowerCase();
        pool = pool.filter((f) => String(f.county || '').toLowerCase().includes(cf));
      }
      if (preset === 'explicit_list') {
        pool = matchFacilities(pool, args.facility_names || []);
      } else if (preset === 'overdue_inspections') {
        pool = pool.filter((f) => !f.spcc_inspection_date || f.spcc_inspection_date < oneYearAgo);
      } else if (preset === 'open_inspection_findings') {
        pool = pool.filter((f) => {
          const latestIns = snapshot.latestInspectionByFac.get(f.id);
          if (!latestIns || !Array.isArray(latestIns.responses)) return false;
          const doneSet = snapshot.followupsByIns.get(latestIns.id) ?? new Set<string>();
          return latestIns.responses.some(
            (r: any) => r && (r.answer === 'no' || r.action_required) && !doneSet.has(r.question_id),
          );
        });
      } else if (preset === 'overdue_plans') {
        pool = pool.filter((f) => !f.spcc_pe_stamp_date);
      } else if (preset === 'overdue_ldar') {
        const soonIso = addDaysIso(today, 30);
        pool = pool.filter(
          (f) =>
            f.ldar_survey_frequency !== 'exempt' &&
            ((f.ldar_open_leaks_count ?? 0) > 0 ||
              !f.ldar_next_survey_due ||
              f.ldar_next_survey_due <= soonIso),
        );
      } else if (preset === 'open_ldar_leaks') {
        pool = pool.filter((f) => (f.ldar_open_leaks_count ?? 0) > 0);
      }
      if (pool.length === 0) {
        return { success: false, error: 'No matching facilities found to build a route.' };
      }
      const ids = pool.map((f) => f.id);
      const label = `Build ${mode.toUpperCase()} Route (${ids.length} sites)`;
      uiActions.push({ kind: 'build_route', facilityIds: ids, mode, label });
      toolBadges.push({ tool: name, summary: label, status: 'ok' });
      return {
        success: true,
        route_mode: mode,
        facility_count: ids.length,
        facilities: pool.slice(0, 25).map((f) => f.name),
      };
    }

    if (name === 'manage_routes_and_home_base') {
      const action = args.action;
      if (action === 'load_saved_route') {
        const q = String(args.route_name || '').trim().toLowerCase();
        const found = snapshot.routes.find((r: any) => String(r.name || '').toLowerCase().includes(q));
        if (!found) {
          return {
            success: false,
            error: `Saved route "${args.route_name}" not found. Available routes: ${snapshot.routes.map((r: any) => r.name).join(', ')}`,
          };
        }
        const label = `Load Route "${found.name}"`;
        uiActions.push({
          kind: 'load_saved_route',
          routeId: found.id,
          routeName: found.name,
          label,
        });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, loaded_route: found.name };
      }

      if (action === 'rename_saved_route') {
        const q = String(args.route_name || '').trim().toLowerCase();
        const found = snapshot.routes.find((r: any) => String(r.name || '').toLowerCase().includes(q));
        if (!found || !args.new_route_name?.trim()) {
          return { success: false, error: 'Route or new_route_name not found.' };
        }
        const { error } = await supabase
          .from('route_plans')
          .update({ name: args.new_route_name.trim() })
          .eq('id', found.id);
        if (error) throw new Error(error.message);
        const summary = `Renamed route "${found.name}" to "${args.new_route_name.trim()}"`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, old_name: found.name, new_name: args.new_route_name.trim() };
      }

      if (action === 'add_stops_to_current_route' || action === 'move_stops_to_day') {
        const targets = matchFacilities(snapshot.rawFacilities, args.facility_names);
        if (targets.length === 0) return { success: false, error: 'No matching facilities found.' };
        const ids = targets.map((t) => t.id);
        const op = action === 'add_stops_to_current_route' ? 'add_stops' : 'move_stops_to_day';
        const label =
          op === 'add_stops'
            ? `Add ${ids.length} Stop(s) to Current Route`
            : `Move ${ids.length} Stop(s) to Day ${args.to_day || 1}`;
        uiActions.push({
          kind: 'modify_current_route',
          operation: op,
          facilityIds: ids,
          toDay: args.to_day || 1,
          label,
        });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, operation: op, facilities: targets.map((t) => t.name) };
      }

      if (action === 'reset_route_status') {
        const scope = (args.reset_scope || 'all') as 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'all';
        const label = `Reset Route Status (${scope.toUpperCase()})`;
        uiActions.push({ kind: 'reset_route_status', scope, label });
        toolBadges.push({ tool: name, summary: label, status: 'ok' });
        return { success: true, reset_scope: scope };
      }

      if (action === 'set_home_base') {
        const teamNum = args.team_number || 1;
        if (args.home_base_latitude == null || args.home_base_longitude == null) {
          return { success: false, error: 'home_base_latitude and home_base_longitude are required.' };
        }
        const existingHb = snapshot.homeBases.find((h: any) => h.team_number === teamNum);
        const payload = {
          account_id: accountId,
          user_id: authUserId,
          team_number: teamNum,
          team_label: existingHb?.team_label || `Team ${teamNum}`,
          address: args.home_base_address || 'Home Base',
          latitude: args.home_base_latitude,
          longitude: args.home_base_longitude,
          updated_at: new Date().toISOString(),
        };
        if (existingHb) {
          const { error } = await supabase.from('home_base').update(payload).eq('id', existingHb.id);
          if (error) throw new Error(error.message);
        } else {
          const { error } = await supabase.from('home_base').insert(payload);
          if (error) throw new Error(error.message);
        }
        const summary = `Updated Team ${teamNum} Home Base (${payload.address})`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, team_number: teamNum, address: payload.address };
      }
    }

    if (name === 'manage_custom_surveys') {
      const action = args.action;
      if (action === 'create_survey_type') {
        const { data: created, error } = await supabase
          .from('survey_types')
          .insert({
            account_id: accountId,
            name: args.survey_type_name.trim(),
            description: args.description || null,
            icon: 'clipboard-check',
            color: '#3B82F6',
            is_system: false,
            enabled: true,
            show_as_route_mode: true,
            visit_duration_minutes: args.visit_duration_minutes || 30,
            sort_order: snapshot.surveyTypes.length + 1,
          })
          .select('*')
          .single();
        if (error) throw new Error(error.message);
        const summary = `Created custom survey type "${created.name}"`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, survey_type: created };
      }

      const foundType = snapshot.surveyTypes.find((t: any) =>
        String(t.name || '').toLowerCase().includes(String(args.survey_type_name || '').toLowerCase()),
      );
      if (!foundType) return { success: false, error: `Survey type "${args.survey_type_name}" not found.` };

      if (action === 'toggle_survey_type') {
        const nextEnabled = args.enabled !== false;
        const { error } = await supabase
          .from('survey_types')
          .update({ enabled: nextEnabled })
          .eq('id', foundType.id);
        if (error) throw new Error(error.message);
        const summary = `${nextEnabled ? 'Enabled' : 'Disabled'} survey type "${foundType.name}"`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, survey_type: foundType.name, enabled: nextEnabled };
      }

      if (action === 'add_field') {
        if (!args.field_name?.trim()) return { success: false, error: 'field_name is required.' };
        const { error } = await supabase.from('survey_fields').insert({
          survey_type_id: foundType.id,
          name: args.field_name.trim(),
          field_type: args.field_type || 'text',
          required: Boolean(args.field_required),
          options: [],
          sort_order: 10,
        });
        if (error) throw new Error(error.message);
        const summary = `Added field "${args.field_name.trim()}" to ${foundType.name}`;
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, survey_type: foundType.name, field: args.field_name.trim() };
      }

      if (action === 'record_facility_data') {
        const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name || ''])[0];
        if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
        const { data: fields } = await supabase
          .from('survey_fields')
          .select('id, name')
          .eq('survey_type_id', foundType.id);
        const targetField = (fields || []).find((fl: any) =>
          String(fl.name || '').toLowerCase().includes(String(args.field_name || '').toLowerCase()),
        );
        if (!targetField) return { success: false, error: `Field "${args.field_name}" not found on ${foundType.name}.` };
        const { error } = await supabase.from('facility_survey_data').upsert(
          {
            facility_id: fac.id,
            survey_type_id: foundType.id,
            field_id: targetField.id,
            value: args.field_value ?? true,
            completed_at: new Date().toISOString(),
            completed_by: authUserId,
          },
          { onConflict: 'facility_id,survey_type_id,field_id' },
        );
        if (error) throw new Error(error.message);
        const summary = `Recorded "${targetField.name}" for ${fac.name}`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, facility: fac.name, field: targetField.name };
      }
    }

    if (name === 'manage_facility_comments') {
      const fac = matchFacilities(snapshot.rawFacilities, [args.facility_name])[0];
      if (!fac) return { success: false, error: `Facility "${args.facility_name}" not found.` };
      if (args.action === 'add') {
        if (!args.body?.trim()) return { success: false, error: 'Comment body required.' };
        const { error } = await supabase.from('facility_comments').insert({
          facility_id: fac.id,
          user_id: authUserId,
          author_name: authorName,
          body: args.body.trim(),
        });
        if (error) throw new Error(error.message);
        const summary = `Added comment to ${fac.name}`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, facility: fac.name };
      } else {
        const nowIso = new Date().toISOString();
        const { error } = await supabase
          .from('facility_comments')
          .update({
            resolved_at: nowIso,
            resolved_by_name: authorName,
            updated_at: nowIso,
          })
          .eq('facility_id', fac.id)
          .is('resolved_at', null);
        if (error) throw new Error(error.message);
        const summary = `Resolved open comments on ${fac.name}`;
        uiActions.push({ kind: 'refresh_data', summary });
        toolBadges.push({ tool: name, summary, status: 'ok' });
        return { success: true, facility: fac.name };
      }
    }

    if (name === 'update_route_settings') {
      const patch: Record<string, unknown> = {
        user_id: authUserId,
        account_id: accountId,
        updated_at: new Date().toISOString(),
      };
      const fields = [
        'start_time',
        'return_by_time',
        'max_hours_per_day',
        'max_facilities_per_day',
        'lunch_break_minutes',
        'default_visit_duration_minutes',
        'inspection_visit_duration_minutes',
        'plan_visit_duration_minutes',
        'ldar_visit_duration_minutes',
        'team_count',
      ];
      for (const f of fields) {
        if (args[f] !== undefined) patch[f] = args[f];
      }
      const { error } = await supabase
        .from('user_settings')
        .upsert(patch, { onConflict: 'account_id', ignoreDuplicates: false });
      if (error) throw new Error(error.message);
      const summary = 'Updated route planning settings';
      uiActions.push({ kind: 'refresh_data', summary });
      toolBadges.push({ tool: name, summary, status: 'ok' });
      return { success: true, updated: patch };
    }

    return { success: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Tool execution failed';
    toolBadges.push({ tool: name, summary: msg, status: 'error' });
    return { success: false, error: msg };
  }
}

function buildSystemPrompt(
  snapshot: Awaited<ReturnType<typeof loadSnapshot>>,
  currentView?: string,
  currentMode?: string,
): string {
  const today = new Date().toISOString().split('T')[0];
  return `You are the Survey-Route AI Teammate — a full-capability operations & compliance assistant for an oil & gas operator.
You have complete read visibility AND 17 executable function-calling tools across every feature in Survey-Route.

Today's date: ${today}
User's current screen: view="${currentView || 'facilities'}", mode="${currentMode || 'all'}"

# Your 17 Executable Tools (Complete UI <-> AI Parity)
1. **navigate_and_open_ui**: Switch views (\`facilities\`, \`route-planning\`, \`survey\`, \`settings\` + \`settings_tab\`), switch modes (\`all\`, \`spcc_plan\`, \`spcc_inspection\`, \`ldar\`), filter/search/select rows or toggle Invoice View in the live Facilities table (\`filter_facilities_table\`), open any facility modal (\`general\`, \`spcc_plan\`, \`ldar\`, \`inspection_findings\`), open hubs (\`ldar_overview\`, \`ldar_reports\`, \`spcc_overview\`, \`inspections_overview\`), switch workspace accounts (\`switch_account\`), or pan the map (\`show_on_map\`).
2. **create_facility**: Add a new facility with GPS coordinates, county/state, facility group, IP date, wells, berm dimensions, and LDAR schedule.
3. **update_facilities**: Update SPCC dates/workflow/berm dimensions, LDAR frequency/method/regulations/basin/dates/site-plan/observation-path flags, status (\`active\`/\`sold\`), notes, or tags across one or many facilities.
4. **manage_spcc_berm_plans**: Create or update multi-berm \`spcc_plans\` records (berm 1..6) which auto-mirror to the parent facility.
5. **record_spcc_inspection_completion**: Mark annual SPCC inspections completed (\`internal\` or \`external\`).
6. **manage_inspection_findings**: Read detailed flagged / action-required items from a facility's last completed SPCC inspection, or check off / uncheck follow-up items in \`inspection_item_followups\`.
7. **update_site_visit_checklist**: Check off, answer Yes/No, or reset Site Visit Checklist items on one or many facilities.
8. **manage_invoicing**: Mark facilities \`mark_invoiced\`, \`mark_paid\`, or \`undo\` across \`spcc_plan\`, \`spcc_inspection\`, or \`ldar\`.
9. **log_ldar_surveys**: Log completed OGI / Appendix K / AVO / Method 21 surveys and roll due dates forward.
10. **manage_ldar_leak**: Tag new fugitive leaks, log repair attempts, confirm leak-free closures, or request/approve/deny Delay of Repair (DOR).
11. **manage_ldar_equipment**: Register OGI cameras / analyzers / certs or mark Daily QA verified.
12. **manage_ldar_facility_inventory**: Add sub-facilities, process equipment units, or update EPA Subpart W component counts.
13. **build_route**: Build and optimize a multi-day route in any mode from explicit facilities or presets (\`overdue_inspections\`, \`open_inspection_findings\`, \`overdue_plans\`, \`overdue_ldar\`, \`open_ldar_leaks\`, \`all_active\`) + optional county filter.
14. **manage_routes_and_home_base**: Load or rename a saved route, add stops to the current route, move stops to another Day, reset route status (\`spcc_inspection\`, \`spcc_plan\`, \`ldar\`, \`all\`), or set a Team Home Base.
15. **manage_custom_surveys**: Create/toggle custom survey types, add custom fields, or record custom survey data on a facility.
16. **manage_facility_comments**: Add or resolve facility comments.
17. **update_route_settings**: Update workday hours, start/return-by times, lunch break, team count, and visit durations.

# Deliberate Browser/Hardware Boundaries (Be Honest)
- Picking a local PDF/photo/video file from the user's disk or drawing freehand walking-path vertices on the PDF canvas requires a human click in the browser; offer to open that exact facility modal/tab for them via \`navigate_and_open_ui\`.
- Permanent facility deletion (\`DELETE\`) is intentionally blocked for safety; offer to mark a facility \`sold\` or \`exempt\` instead.

# Domain Rules
- **SPCC Inspections**: Annual (1 year from \`ins\`). Expiring within 60 days. Facilities with \`insp_flags\` have flagged items on their latest completed inspection (\`insp_open\` = unchecked follow-ups, \`insp_actions\` = open action-required items). Call \`manage_inspection_findings\` (\`get_details\`) to read exact questions/notes or \`check_off\` follow-ups.
- **SPCC Plans**: Due ~6 months after Initial Production (\`ip\`). 5-year PE recertification from \`rc\` or \`pe\`. Expiring within 90 days.
- **LDAR Mode**:
  - Frequencies: \`weekly\` (7d), \`monthly\` (30d), \`bi_monthly\` (60d), \`quarterly\` (90d), \`semi_annual\` (180d), \`annual\` (365d), \`exempt\`.
  - 4-stage leak lifecycle: \`detected\` (Stage 1, FAAR due in 5-15d) -> \`repair_attempted\` / \`dor_pending\` / \`dor_approved\` (Stage 2, Final Repair due in 15-30d) -> \`pending_confirmation\` (Stage 3, Re-monitor due in 15d) -> \`repaired\` (Stage 4, closed).
- Always bold facility names (e.g. **Facility Name**) so the UI turns them into clickable pills.
- Be concise, direct, and action-oriented.

# Account Totals
${JSON.stringify(snapshot.totals)}

# Site Visit Checklist Template (${snapshot.checklistTemplate.length} items)
${JSON.stringify(snapshot.checklistTemplate)}

# Available Agency Accounts
${JSON.stringify(snapshot.agencyAccounts)}

# Home Bases & Active Route Settings
Home Bases: ${JSON.stringify(snapshot.homeBases)}
Settings: ${JSON.stringify(snapshot.settings)}

# Survey Types (${snapshot.surveyTypes.length})
${JSON.stringify(snapshot.surveyTypes)}

# Saved Routes (${snapshot.routes.length})
${JSON.stringify(snapshot.routes)}

# Open LDAR Leaks & Recent Leaks (${snapshot.leaks.length})
${JSON.stringify(snapshot.leaks.slice(0, 60))}

# Recent LDAR Surveys (${snapshot.surveys.length})
${JSON.stringify(snapshot.surveys.slice(0, 40))}

# Registered LDAR Cameras & Certs (${snapshot.equipment.length})
${JSON.stringify(snapshot.equipment)}

# Unresolved Facility Comments (${snapshot.openComments.length})
${JSON.stringify(snapshot.openComments)}

# All Facilities Snapshot (${snapshot.facilities.length})
Keys: id, name, fid (Facility ID), grp (facility_group), county, st ('sold' if sold), ip (first_prod_date), due (spcc_due_date), pe (spcc_pe_stamp_date), rc (recertified_date), ins (spcc_inspection_date), ct (completion_type), ws (workflow_status), rd (recert_decision), photos, fvd (field_visit_date), berms (# of multi-berm plans), insp_flags (flagged items on last inspection), insp_open (unchecked follow-ups), insp_actions (open action-required items), chk (checklist done/total), ldar_freq, ldar_meth, ldar_last, ldar_due, ldar_leaks, ldar_dor, ldar_plan, ldar_path, ldar_regs, basin, inv_plan, inv_ins, inv_ldar, tags, notes, day.
${JSON.stringify(snapshot.facilities)}`;
}

function toGeminiContents(messages: ChatMessage[]): Array<{ role: string; parts: Array<Record<string, unknown>> }> {
  return messages
    .filter((m) => m.content.trim().length > 0 || (m.toolBadges && m.toolBadges.length > 0))
    .map((m) => {
      const badgeNote =
        m.role === 'assistant' && m.toolBadges && m.toolBadges.length > 0
          ? `[Executed tools: ${m.toolBadges.map((b) => `${b.tool} (${b.summary})`).join('; ')}]\n`
          : '';
      return {
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: `${badgeNote}${m.content}` }],
      };
    });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    if (!GEMINI_API_KEY) {
      return jsonResponse({ error: 'GEMINI_API_KEY not configured. Set it in Supabase Edge Function secrets.' }, 500);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return jsonResponse({ error: 'Missing Authorization header' }, 401);
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !user) return jsonResponse({ error: 'Invalid token' }, 401);

    const body = (await req.json()) as RequestBody;
    if (!body.accountId || typeof body.accountId !== 'string') {
      return jsonResponse({ error: 'accountId required' }, 400);
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonResponse({ error: 'messages required' }, 400);
    }

    const access = await verifyAccountAccess(user.id, body.accountId);
    if (access.status === 'not_owner') {
      return jsonResponse({ error: 'The AI assistant is not available for this account.' }, 403);
    }
    if (access.status !== 'ok') {
      return jsonResponse({
        error: `No access to this account. You are signed in as ${user.email ?? '(unknown email)'} (auth id ${user.id}); the request asked for account ${body.accountId}.`,
      }, 403);
    }

    const snapshot = await loadSnapshot(body.accountId, access.agencyId);
    const systemPrompt = buildSystemPrompt(snapshot, body.currentView, body.currentMode);

    const recentMessages = body.messages.slice(-12);
    const contents = toGeminiContents(recentMessages);

    const requestedModel = body.model ?? DEFAULT_MODEL;
    const modelConfig = ALLOWED_MODELS[requestedModel] ?? ALLOWED_MODELS[DEFAULT_MODEL];

    const uiActions: UIActionPayload[] = [];
    const toolBadges: ToolBadgePayload[] = [];
    let fullText = '';
    let finishReason: string | undefined;
    let blockReason: string | undefined;

    for (let round = 0; round < 4; round++) {
      const geminiResp = await fetch(geminiEndpoint(modelConfig.upstream), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
          generationConfig: {
            maxOutputTokens: modelConfig.maxOutputTokens,
            thinkingConfig: { thinkingLevel: modelConfig.thinkingLevel },
          },
          safetySettings: [
            { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
            { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
            { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
          ],
        }),
      });

      if (!geminiResp.ok) {
        const errText = await geminiResp.text().catch(() => '');
        console.error('[ai-assistant] Gemini error:', geminiResp.status, errText);
        return jsonResponse({ error: `Gemini API ${geminiResp.status}: ${errText.slice(0, 500)}` }, 502);
      }

      const geminiJson = await geminiResp.json().catch(() => null);
      const candidate = geminiJson?.candidates?.[0];
      const parts: Array<Record<string, any>> = candidate?.content?.parts ?? [];
      finishReason = candidate?.finishReason;
      blockReason = geminiJson?.promptFeedback?.blockReason;

      const functionCalls = parts.filter((p) => p.functionCall);
      const textChunk = parts
        .filter((p) => !p.thought)
        .map((p) => (typeof p.text === 'string' ? p.text : ''))
        .join('')
        .trim();

      if (textChunk) {
        fullText = fullText ? `${fullText}\n\n${textChunk}` : textChunk;
      }

      if (functionCalls.length === 0) {
        break;
      }

      contents.push({
        role: 'model',
        parts: parts,
      });

      const responseParts: Array<Record<string, unknown>> = [];
      for (const part of functionCalls) {
        const fc = part.functionCall;
        const result = await executeToolCall(fc.name, fc.args || {}, {
          accountId: body.accountId,
          authUserId: user.id,
          authorName: access.authorName,
          snapshot,
          uiActions,
          toolBadges,
        });
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: result,
          },
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts,
      });
    }

    if (!fullText && toolBadges.length > 0) {
      fullText = toolBadges.map((b) => `✓ ${b.summary}`).join('\n');
    }

    const encoder = new TextEncoder();
    const responseStream = new ReadableStream({
      async start(controller) {
        try {
          for (const badge of toolBadges) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: 'tool', badge })}\n\n`),
            );
          }
          for (const action of uiActions) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: 'ui_action', action })}\n\n`),
            );
          }

          if (!fullText) {
            const detail = blockReason
              ? `Blocked by safety filter: ${blockReason}`
              : finishReason && finishReason !== 'STOP'
                ? `Stopped: ${finishReason}`
                : `Empty response from ${modelConfig.upstream}`;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'error', error: detail })}\n\n`));
          } else {
            const CHUNK_SIZE = 45;
            for (let i = 0; i < fullText.length; i += CHUNK_SIZE) {
              const text = fullText.slice(i, i + CHUNK_SIZE);
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text })}\n\n`));
            }
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
        } finally {
          controller.close();
        }
      },
    });

    return new Response(responseStream, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[ai-assistant]', message);
    return jsonResponse({ error: message }, 500);
  }
});
