import { createClient } from '@supabase/supabase-js';
import { createRecoveryTracker, recoveryCallbackPath } from './passwordRecovery';
import type { InspectionEvent } from '../utils/inspectionEvents';
import { isWalkthroughActive, WALKTHROUGH_BLOCKED_MESSAGE } from './walkthroughMode';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Missing Supabase environment variables');
}

let recoveryStorage: Storage | null = null;
try { recoveryStorage = window.sessionStorage; } catch { /* Private browsers may block storage. */ }
export const passwordRecovery = createRecoveryTracker(recoveryStorage);
const callbackUrl = new URL(window.location.href);
passwordRecovery.beginCallback(callbackUrl);
const callbackPath = recoveryCallbackPath(callbackUrl);
if (callbackPath) window.history.replaceState(window.history.state, '', callbackPath);

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: window.localStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
    storageKey: 'surveyroute-auth',
  }
});

// ── Walkthrough (presentation) read-only guard ─────────────────────────────
// While a guided walkthrough runs, every write path on this client resolves
// to an error instead of reaching the database, so a demo inside a client's
// real account cannot change their data. Reads are untouched. Outside a
// walkthrough every call passes straight through. See ./walkthroughMode.ts.
const TABLE_WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete']);
const STORAGE_WRITE_METHODS = new Set([
  'upload', 'update', 'remove', 'move', 'copy', 'uploadToSignedUrl', 'createSignedUploadUrl',
]);
// Only RPCs named as reads (get_*, is_*, list_*) run during a walkthrough;
// every other RPC is treated as a write and refused.
const READ_RPC_PATTERN = /^(get_|is_|list_)/;

function walkthroughBlockedResult(): unknown {
  const result = {
    data: null,
    error: { message: WALKTHROUGH_BLOCKED_MESSAGE, details: '', hint: '', code: 'WALKTHROUGH' },
    count: null,
    status: 403,
    statusText: 'Walkthrough mode',
  };
  // A chainable, awaitable stand-in for a query or storage builder: any method
  // call (.eq, .select, .single...) returns the same stand-in, and awaiting it
  // yields the error result above, the same shape a refused write returns.
  const chain: unknown = new Proxy(function walkthroughBlocked() { /* callable */ }, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve?: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(result).then(resolve, reject);
      }
      if (prop === 'catch') return (fn?: (e: unknown) => unknown) => Promise.resolve(result).catch(fn);
      if (prop === 'finally') return (fn?: () => void) => Promise.resolve(result).finally(fn);
      return () => chain;
    },
    apply() {
      return chain;
    },
  });
  return chain;
}

function guardWrites<T extends object>(builder: T, writeMethods: Set<string>): T {
  return new Proxy(builder, {
    get(target, prop) {
      if (typeof prop === 'string' && writeMethods.has(prop) && isWalkthroughActive()) {
        return () => walkthroughBlockedResult();
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

{
  type AnyFn = (...args: unknown[]) => unknown;
  const client = supabase as unknown as Record<string, unknown>;

  const originalFrom = (client.from as AnyFn).bind(supabase);
  client.from = (relation: unknown) => guardWrites(originalFrom(relation) as object, TABLE_WRITE_METHODS);

  const originalRpc = (client.rpc as AnyFn).bind(supabase);
  client.rpc = (fn: unknown, ...rest: unknown[]) => {
    if (isWalkthroughActive() && !(typeof fn === 'string' && READ_RPC_PATTERN.test(fn))) {
      return walkthroughBlockedResult();
    }
    return originalRpc(fn, ...rest);
  };

  // `storage` and `functions` may be prototype getters that build a fresh
  // client on each access, so shadow them with own getters that wrap it.
  const proto = Object.getPrototypeOf(supabase) as object;
  const readOriginal = (key: 'storage' | 'functions'): (() => unknown) => {
    const own = Object.getOwnPropertyDescriptor(supabase, key);
    if (own && 'value' in own) return () => own.value;
    const inherited = Object.getOwnPropertyDescriptor(proto, key);
    return () => inherited?.get?.call(supabase);
  };

  const getStorage = readOriginal('storage');
  Object.defineProperty(supabase, 'storage', {
    configurable: true,
    get() {
      const storage = getStorage() as Record<string, unknown>;
      if (!storage || typeof storage.from !== 'function') return storage;
      return new Proxy(storage, {
        get(target, prop) {
          if (prop === 'from') {
            return (bucket: unknown) =>
              guardWrites((target.from as AnyFn).call(target, bucket) as object, STORAGE_WRITE_METHODS);
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? (value as AnyFn).bind(target) : value;
        },
      });
    },
  });

  const getFunctions = readOriginal('functions');
  Object.defineProperty(supabase, 'functions', {
    configurable: true,
    get() {
      const functionsClient = getFunctions() as Record<string, unknown>;
      if (!functionsClient || typeof functionsClient.invoke !== 'function') return functionsClient;
      return new Proxy(functionsClient, {
        get(target, prop) {
          if (prop === 'invoke' && isWalkthroughActive()) {
            return () => Promise.resolve({ data: null, error: new Error(WALKTHROUGH_BLOCKED_MESSAGE) });
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? (value as AnyFn).bind(target) : value;
        },
      });
    },
  });
}

// Subscribe before async SDK initialization finishes so the page cannot miss
// PASSWORD_RECOVERY and mistake an unrelated signed-in session for a reset.
supabase.auth.onAuthStateChange((event, session) => {
  passwordRecovery.handleAuthEvent(event, session);
});

export type { InspectionEvent };

export interface RouteVisitEvent {
  id: string;
  facility_id: string;
  account_id: string;
  recorded_by?: string | null;
  visited_at: string;
}

export type PlanRouteRunStatus = 'active' | 'completed' | 'abandoned';
export type PlanRouteStopStatus = 'pending' | 'completed' | 'removed' | 'skipped';
export type RouteStatusScope = 'spcc_inspection' | 'spcc_plan' | 'ldar';
export type ResetRouteStatusScope = RouteStatusScope | 'all';

export interface PlanRouteRun {
  id: string;
  account_id: string;
  route_plan_id: string | null;
  survey_type: RouteStatusScope;
  team_number: number;
  status: PlanRouteRunStatus;
  started_at: string;
  started_by?: string | null;
  ended_at?: string | null;
  ended_by?: string | null;
  created_at: string;
}

export interface PlanRouteRunStop {
  id: string;
  account_id: string;
  route_run_id: string;
  route_plan_id?: string | null;
  team_number?: number | null;
  survey_type?: RouteStatusScope | null;
  facility_id: string | null;
  facility_name_snapshot: string;
  planned_day?: number | null;
  planned_position?: number | null;
  status: PlanRouteStopStatus;
  completed_at?: string | null;
  completed_by?: string | null;
  removed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type RouteStatusRun = PlanRouteRun;
export type RouteStatusRunStop = PlanRouteRunStop;

export interface RouteStatusResetDomainResult {
  survey_type: RouteStatusScope;
  run: RouteStatusRun;
  stops: RouteStatusRunStop[];
}

export interface RouteStatusResetResult {
  account_id: string;
  route_plan_id: string;
  team_number: number;
  requested_scope: ResetRouteStatusScope;
  runs: RouteStatusResetDomainResult[];
  unique_facility_count: number;
  domain_stop_count: number;
}

export interface PhotoVisitEvent {
  id: string;
  account_id: string;
  facility_id?: string | null;
  facility_name_snapshot: string;
  spcc_plan_id?: string | null;
  berm_index?: number | null;
  route_run_id?: string | null;
  route_stop_id?: string | null;
  event_type: 'photos_recorded' | 'route_reopened' | 'timestamp_corrected' | 'legacy';
  occurred_at?: string | null;
  occurred_on?: string | null;
  occurred_time?: string | null;
  account_timezone?: string | null;
  recorded_at: string;
  recorded_by?: string | null;
  source: string;
  supersedes_event_id?: string | null;
  metadata: Record<string, unknown>;
}

export interface PhotoVisitEventRevision {
  id: string;
  account_id: string;
  event_id: string;
  action: 'edit' | 'delete';
  occurred_at?: string | null;
  occurred_on?: string | null;
  occurred_time?: string | null;
  reason?: string | null;
  previous_values: Record<string, unknown>;
  changed_at: string;
  changed_by?: string | null;
}

/**
 * Walking-path overlay drawn on top of the LDAR site plan PDF. All coords
 * are normalized 0..1 to the source page so the overlay scales with any
 * zoom/window-resize. See migration 20260521020000_ldar_observation_path.sql
 * and src/components/LDARObservationPathEditor.tsx.
 */
export interface LDARObservationPathStop {
  /** Stable id (uuid-ish) so React keys + selection survive reorders. */
  id: string;
  /** User-set number shown in the red circle. The legend lists stops in
   *  ascending order by this number. Users may edit it to fix AI mistakes,
   *  so duplicates and gaps are allowed. */
  number: number;
  /** Normalized 0..1 position on the source page. */
  x: number;
  y: number;
  /** Short label used in the legend (e.g. "Wellheads (2x)", "Combustor System"). */
  label: string;
  /** When true, this stop is kept in the legend but removed from the drawn
   *  path + the numbered marker on the map (and the exported PDF). Lets the
   *  user take a point off the route while still listing it in the legend,
   *  then delete it from the legend separately. Defaults to false/undefined
   *  (on the path). */
  offPath?: boolean;
}

export interface LDARObservationPathWaypoint {
  /** Stable id for React keys + drag refs. */
  id: string;
  x: number;
  y: number;
  /** The stop this waypoint trails — it sits on the segment leaving the stop
   *  with this id, toward the next stop in path (array) order. This is the
   *  stable, id-based association used now; it survives renumbering (a stop's
   *  `number` can change without breaking the route shape). */
  afterStopId?: string;
  /** Legacy / fallback: the NUMBER of the stop this waypoint trails. Used to
   *  migrate older data to `afterStopId` on load and as a fallback when no
   *  id is present. New waypoints set `afterStopId`. */
  afterStop?: number;
}

export interface LDARObservationPathLegend {
  /** Normalized 0..1 bounds of the legend box. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Optional title shown at the top of the legend. */
  title?: string;
}

/** Position override (normalized 0..1) for one of the title-block text
 *  substitutions the editor bakes into the exported PDF. When set, the
 *  override takes precedence over the auto-detected position from
 *  findTextInPdfPage — so users can drag the overlay into place on
 *  facilities where the auto-detect is off by a few pixels. */
export interface LDARTitleBlockOverride {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A user-added free text/date field placed on the plan (e.g. an extra date
 *  cell). Position + size are normalized 0..1; `text` is the stamped value
 *  (defaults to the document date, editable inline). */
export interface LDARCustomTextBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

export interface LDARObservationPathData {
  stops: LDARObservationPathStop[];
  /** Shape-only points along the curve between the first and last stop.
   *  The smoothed path is computed as catmull-rom through:
   *  [firstStop, ...waypoints, lastStop] (in the order they're laid out
   *  by following stop.number ascending). */
  waypoints: LDARObservationPathWaypoint[];
  legend: LDARObservationPathLegend;
  /** Override for the "FACILITY SITE PLAN → LDAR OBSERVATION PLAN" title
   *  cover. Null/missing = use auto-detected position. */
  titleBoxOverride?: LDARTitleBlockOverride | null;
  /** Override for the date-cell cover (where the original PDF's date
   *  gets replaced with today's date on export). */
  dateBoxOverride?: LDARTitleBlockOverride | null;
  /** Custom text to stamp in the date cell. When set, overrides the
   *  auto-computed "today's date" value (the user double-clicked the date
   *  in the editor and typed their own). Null/undefined → use today's date. */
  dateValueOverride?: string | null;
  /** User-added extra text/date fields placed anywhere on the plan
   *  ("Add Date" in the editor). Each is draggable + double-click editable. */
  customTextBoxes?: LDARCustomTextBox[];
  /** Schema version. v2+ means the route + legend follow the stops ARRAY
   *  order (number is a display-only label) and waypoints link by
   *  `afterStopId`. Absent / <2 is legacy (route was number-sorted); the
   *  editor canonicalizes it to array order once on load. */
  schemaVersion?: number;
  /** Pixel size of the source page render that produced these coords.
   *  Used for diagnostics only — the overlay re-renders at the current
   *  display size using normalized coords. */
  imageSize?: { w: number; h: number };
  /** Upstream Gemini model that generated this path (for support / model rollout). */
  model?: string;
  generated_at?: string;
  /** Bumped on every save so we can detect concurrent edits if we ever need to. */
  edited_at?: string;
  /** Public URL of the most recent FLATTENED / annotated PDF the editor
   *  baked on Save. Lives at a separate storage path from the source
   *  PDF (see ldar_site_plan_url) so the source stays clean for
   *  re-editing while the LDAR Site Plan section can link the user to
   *  the rendered version with the walking-path overlay. Null when no
   *  annotated export has been baked yet. */
  annotated_pdf_url?: string | null;
  /** Last upload timestamp for the annotated PDF — used as a
   *  cache-buster on the public URL when rendering the link. */
  annotated_pdf_uploaded_at?: string | null;
}

export interface Facility {
  id: string;
  user_id: string;
  account_id?: string;
  name: string;
  address?: string;
  // Null when the facility has no coordinates on file (cleared by a user, or
  // imported without coordinate columns). Use the helpers in
  // src/utils/coordinates.ts rather than reading these directly.
  latitude: number | null;
  longitude: number | null;
  visit_duration_minutes: number;
  upload_batch_id: string;
  day_assignment: number | null;
  team_assignment?: number | null;
  created_at: string;
  // Well information
  matched_facility_name?: string | null;
  well_name_1?: string | null;
  well_name_2?: string | null;
  well_name_3?: string | null;
  well_name_4?: string | null;
  well_name_5?: string | null;
  well_name_6?: string | null;
  well_name_7?: string | null;
  well_name_8?: string | null;
  well_name_9?: string | null;
  well_name_10?: string | null;
  // API numbers
  well_api_1?: string | null;
  well_api_2?: string | null;
  well_api_3?: string | null;
  well_api_4?: string | null;
  well_api_5?: string | null;
  well_api_6?: string | null;
  well_api_7?: string | null;
  well_api_8?: string | null;
  well_api_9?: string | null;
  well_api_10?: string | null;
  api_numbers_combined?: string | null;
  // Alternative coordinates
  lat_well_sheet?: number | null;
  long_well_sheet?: number | null;
  // Date fields
  first_prod_date?: string | null;
  spcc_due_date?: string | null;
  spcc_inspection_date?: string | null;
  // Completion type tracking
  spcc_completion_type?: 'internal' | 'external' | null;
  spcc_plan_url?: string | null;
  spcc_pe_stamp_date?: string | null;
  spcc_workflow_status?: 'awaiting_pe_stamp' | 'site_visited' | 'pe_stamped' | 'completed_uploaded' | null;
  spcc_workflow_status_overridden?: boolean | null;
  // LDAR site plan — parallel to (and intentionally independent of) the SPCC
  // plan workflow. Added 2026-05-21. See migration
  // 20260521010000_ldar_site_plans.sql for details and the
  // src/components/InlineLDARSitePlanUpload.tsx component for the upload UX.
  // Upload is optional: a facility can be ldar_site_plan_completed=true with
  // ldar_site_plan_url=null when the work was done but no file was attached.
  ldar_site_plan_completed?: boolean;
  ldar_site_plan_completed_at?: string | null;
  ldar_site_plan_completed_by?: string | null;
  ldar_site_plan_url?: string | null;
  ldar_site_plan_filename?: string | null;
  ldar_site_plan_uploaded_at?: string | null;
  /** Which page of the multi-page SPCC plan the LDAR source was extracted
   *  from. Set when the user picks a page in LDARSourceSelector (or by the
   *  first auto-detection). Used so re-generating doesn't re-detect and
   *  silently switch back to the auto page. */
  ldar_site_plan_source_page?: number | null;
  // AI-generated + user-edited walking-path overlay drawn on top of the LDAR
  // site plan PDF. NULL = "no path yet". See migration
  // 20260521020000_ldar_observation_path.sql for the JSON shape and
  // src/components/LDARObservationPathEditor.tsx for the editor.
  ldar_observation_path_data?: LDARObservationPathData | null;
  // Parallel completion-status surface for the observation path. Set
  // implicitly when a walking path is drawn + saved, OR explicitly via the
  // "Mark Completed (no path needed)" toggle when the client has the
  // document on their end and there's no need to redraw it in-app. See
  // migration 20260522010000_ldar_observation_path_completion.sql.
  ldar_observation_path_completed?: boolean;
  ldar_observation_path_completed_at?: string | null;
  ldar_observation_path_completed_by?: string | null;
  // Invoice tracking — plans and inspections are billed separately so each
  // has its own (invoiced, paid) state machine. UI lights up when the
  // boolean flips; the timestamps drive "Invoiced 6/1/26" subtitles.
  // See migration 20260605010000_facility_invoice_tracking.sql.
  plan_invoiced?: boolean;
  plan_invoiced_at?: string | null;
  plan_paid?: boolean;
  plan_paid_at?: string | null;
  inspection_invoiced?: boolean;
  inspection_invoiced_at?: string | null;
  inspection_paid?: boolean;
  inspection_paid_at?: string | null;
  ldar_invoiced?: boolean;
  ldar_invoiced_at?: string | null;
  ldar_paid?: boolean;
  ldar_paid_at?: string | null;
  // LDAR scheduling, compliance & inventory fields
  ldar_applicable_regulations?: string[] | null;
  ldar_survey_frequency?: 'weekly' | 'monthly' | 'bi_monthly' | 'quarterly' | 'semi_annual' | 'annual' | 'exempt' | null;
  ldar_primary_method?: 'OGI' | 'Appendix K OGI' | 'AVO' | 'Method 21' | 'Acoustic' | 'Flyover' | null;
  ldar_last_survey_date?: string | null;
  ldar_next_survey_due?: string | null;
  ldar_earliest_window_date?: string | null;
  ldar_avo_frequency?: LDARAvoFrequency | null;
  ldar_last_avo_date?: string | null;
  ldar_next_avo_due?: string | null;
  ldar_facility_type?: string | null;
  ldar_region_basin?: string | null;
  ldar_planned_shutdown_date?: string | null;
  ldar_open_leaks_count?: number;
  ldar_dor_leaks_count?: number;
  ldar_equipment_inventory?: LDARFacilityInventory | null;
  // History imported from an external LDAR system.
  ldar_external_source?: string | null;
  ldar_external_id?: string | null;
  ldar_external_status?: string | null;
  ldar_startup_date?: string | null;
  ldar_regulation_schedule?: Array<{ regulation: string; survey_method?: string | null; effective_date?: string | null }> | null;
  ldar_source_metadata?: Record<string, unknown> | null;
  // Detail fields
  /** AND-aggregate across berms: TRUE only when every berm has photos. */
  photos_taken?: boolean;
  field_visit_date?: string | null;
  field_visit_time?: string | null;
  /** Total number of berms on this facility (mirrored from spcc_plans).
   *  Used together with `berms_with_photos_count` to render an
   *  all/partial/none photos status. See migration
   *  20260508010000_facility_photos_partial_counts.sql. */
  berms_total_count?: number;
  /** Number of berms whose photos_taken is TRUE. */
  berms_with_photos_count?: number;
  estimated_oil_per_day?: number | null;
  berm_depth_inches?: number | null;
  berm_length?: number | null;
  berm_width?: number | null;
  initial_inspection_completed?: string | null;
  company_signature_date?: string | null;
  recertified_date?: string | null;
  // Recertification self-certification (5-year SPCC plan review window).
  // Informational only — does NOT auto-set recertified_date. See migration
  // 20260429000000_add_recertification_decision_to_facilities.sql.
  recertification_decision?: 'no_changes' | 'changes_found' | null;
  recertification_decision_notes?: string | null;
  recertification_decision_at?: string | null;
  county?: string | null;
  /** 2-letter US state code (e.g. 'OK'). Auto-defaulted from
   *  `accounts.default_state_code` on insert; editable per facility. */
  state_code?: string | null;
  camino_facility_id?: string | null;
  /** Optional account-visible grouping tag used for filtering facility lists. */
  facility_group?: string | null;
  /** Free-form labels applied in bulk from the facilities table. */
  tags?: string[] | null;
  /** Site-visit checklist ticks and reserved string-encoded Yes/No answers.
   *  See ChecklistProgress in utils/siteVisitChecklist. Template lives on
   *  the account (accounts.site_visit_checklist). */
  site_visit_checklist_progress?: Record<string, string> | null;
  /**
   * Prior facility name preserved when a rename happens (manual edit or a
   * data import like the 2026-04-25 Camino backfill). Display-only — the
   * `name` column is the source of truth. Toggleable column in
   * `FacilitiesManager`.
   */
  historical_name?: string | null;
  // Inspection tracking
  inspection_frequency_days?: number;
  last_inspection_date?: string | null;
  next_inspection_due?: string | null;
  inspection_due_notification_sent_at?: string | null;
  spcc_external_completion?: boolean;
  day?: number;
  status?: FacilityStatus;
  sold_at?: string | null;
  notes?: string | null;
  has_gate_lock?: boolean;
  gate_code?: string | null;
}

export type FacilityStatus = 'active' | 'shut_in' | 'sold';

/**
 * One row per berm on a facility.
 *
 * Facilities with a single berm have a single row; facilities with multiple
 * berms have one row per berm. Each row tracks its own PDF, PE stamp date,
 * workflow status, and which wells on the parent facility it covers.
 *
 * A DB trigger (`sync_facility_from_spcc_plans`) mirrors the worst-case berm
 * (earliest PE date, least-advanced workflow status) back onto the legacy
 * `facilities.spcc_*` columns so compliance calculations, route filters, and
 * reports keep working unchanged during the transition.
 */
export interface SPCCPlan {
  id: string;
  facility_id: string;
  /** 1-based ordinal within the facility (Berm 1, Berm 2, ...). 1..6. */
  berm_index: number;
  /** Optional user-supplied label (e.g. "North Berm"). Display-only. */
  berm_label: string | null;
  plan_url: string | null;
  pe_stamp_date: string | null;
  workflow_status: 'awaiting_pe_stamp' | 'site_visited' | 'pe_stamped' | 'completed_uploaded' | null;
  workflow_status_overridden: boolean;
  /** Array of well ordinals (1..6) on the parent facility this plan covers. */
  assigned_well_indices: number[];
  /** Per-berm "photos taken" flag. Mirrored up to facilities.photos_taken
   *  (TRUE only when every berm has it set). See migration
   *  20260508000000_per_berm_photos.sql. */
  photos_taken: boolean;
  /** Per-berm field visit date — the day the photos for this berm were
   *  taken. Mirrored to facilities.field_visit_date as MIN across berms. */
  field_visit_date: string | null;
  // Per-berm recertification (5-year cycle from pe_stamp_date). See migration
  // 20260430010000_per_berm_recertification.sql. The mirror trigger rolls
  // these up onto facilities.* as a worst-case summary; edits happen here.
  recertification_decision: 'no_changes' | 'changes_found' | null;
  recertification_decision_notes: string | null;
  recertification_decision_at: string | null;
  recertified_date: string | null;
  /** Timestamp set by the in-app recertification workflow on successful
   *  generate/regenerate. Null means no PDF generation has ever happened
   *  through the workflow (a facility-level recertified_date may still be
   *  mirrored onto this berm). Gates the "Regenerate Recertification PDF"
   *  button. See migration 20260430030000_track_recertification_pdf_generated.sql. */
  recertification_pdf_generated_at: string | null;
  /** Timestamp of the most recent successful management-signature stamp on
   *  this berm's plan PDF. Set by BermPlanCard's runMgmtSignatureStamp
   *  alongside workflow_status='completed_uploaded'. NULL = signature has
   *  not been applied (UI shows the "Add Mgmt Signature" button). See
   *  migration 20260520020000_add_mgmt_signature_applied_at.sql. */
  management_signature_applied_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Max berms supported per facility (matches the 6 well column cap). */
export const MAX_BERMS_PER_FACILITY = 6;

export interface FacilityRegulation {
  id: string;
  facility_id: string;
  name: string;
  type: string;
  effective_date: string | null;
  notes: string | null;
}

export interface FacilityDocument {
  id: string;
  facility_id: string;
  name: string;
  url: string;
  type: string;
  uploaded_at: string;
}

export interface FacilityComment {
  id: string;
  facility_id: string;
  user_id: string;
  author_name: string;
  body: string;
  created_at: string;
  updated_at: string;
  /** When the comment was checked off / resolved (null = still open). */
  resolved_at?: string | null;
  /** Display name of whoever checked it off. */
  resolved_by_name?: string | null;
}

export interface HomeBase {
  id: string;
  user_id: string;
  address: string;
  latitude: number;
  longitude: number;
  team_number: number;
  team_label: string;
  updated_at: string;
}

export interface RoutePlan {
  id: string;
  user_id: string;
  upload_batch_id: string;
  plan_data: any;
  total_days: number;
  total_miles: number;
  total_facilities: number;
  name: string;
  is_last_viewed: boolean;
  settings: any;
  home_base_data: any;
  created_at: string;
}

export interface UserSettings {
  id: string;
  user_id: string;
  account_id?: string;
  max_facilities_per_day: number;
  max_hours_per_day: number;
  default_visit_duration_minutes: number;
  use_facilities_constraint: boolean;
  use_hours_constraint: boolean;
  map_preference: 'google' | 'apple';
  include_google_earth: boolean;
  location_permission_granted: boolean;
  clustering_tightness?: number;
  cluster_balance_weight?: number;
  show_road_routes?: boolean;
  dark_mode?: boolean;
  start_time?: string;
  sunset_offset_minutes?: number;
  auto_refresh_route?: boolean;
  exclude_completed_facilities?: boolean;
  exclude_completed_type?: 'inspection' | 'plan' | 'both';
  exclude_externally_completed?: boolean;
  selected_report_type?: 'none' | 'spcc_plan' | 'spcc_inspection' | 'ldar';
  navigation_mode_enabled?: boolean;
  speed_unit?: 'mph' | 'kmh';
  estimate_speed_limits?: boolean;
  auto_start_navigation?: boolean;
  map_rotation_sensitivity?: number;
  team_count?: number;
  hide_report_timestamps?: boolean;
  lunch_break_minutes?: number;
  max_drive_time_minutes?: number;
  return_by_time?: string;
  inspection_visit_duration_minutes?: number;
  plan_visit_duration_minutes?: number;
  ldar_visit_duration_minutes?: number;
  spcc_extraction_config?: {
    facility_name: {
      page: number;
      anchor_text: string;
      anchor_region: { x: number; y: number; width: number; height: number };
      value_offset: { dx: number; dy: number };
      value_size: { width: number; height: number };
      multi_line?: boolean;
    };
    pe_stamp_date: {
      page: number;
      anchor_text: string;
      anchor_region: { x: number; y: number; width: number; height: number };
      value_offset: { dx: number; dy: number };
      value_size: { width: number; height: number };
      multi_line?: boolean;
    };
  } | null;
  facilities_ui_preferences?: {
    sort_column?: string | null;
    sort_direction?: 'asc' | 'desc';
    hide_empty_fields?: boolean;
    columns?: Record<string, {
      visible?: string[];
      order?: string[];
    }>;
    search_query?: string;
    status_filter?: string;
    spcc_plan_filter?: string;
    show_sold_facilities?: boolean;
  } | null;
  updated_at: string;
}

export interface InspectionQuestion {
  id: string;
  text: string;
  category: string;
  type?: 'yes_no_na' | 'comment' | string;
  optional?: boolean;
}

export interface InspectionTemplate {
  id: string;
  name: string;
  questions: InspectionQuestion[];
  created_at: string;
}

export interface InspectionPhoto {
  id: string;
  inspection_id: string;
  question_id: string;
  photo_url: string;
  file_name: string;
  file_size: number;
  created_at: string;
}

export interface InspectionResponse {
  question_id: string;
  answer: 'yes' | 'no' | 'na' | null;
  comments: string;
  action_required: boolean;
  action_notes: string;
  photos?: InspectionPhoto[];
  /** Events after the first; the first event is `comments` (see utils/inspectionEvents). */
  events?: InspectionEvent[];
}

export interface Inspection {
  id: string;
  facility_id: string;
  user_id: string;
  account_id: string;
  team_number: number;
  template_id: string;
  inspector_name: string;
  inspector_email?: string | null;
  conducted_at: string;
  manual_timestamp?: string | null;
  responses: InspectionResponse[];
  signature_data: string | null;
  status: 'draft' | 'completed';
  flagged_items_count: number;
  actions_count: number;
  last_edited_by?: string | null;
  last_edited_at?: string | null;
  edit_count?: number;
  created_at: string;
  updated_at: string;
}

export interface InspectionEdit {
  id: string;
  inspection_id: string;
  edited_by: string;
  edited_at: string;
  changes_summary: any;
  edit_reason?: string | null;
  created_at: string;
}

export interface TeamSignature {
  id: string;
  user_id: string;
  account_id: string;
  team_number: number;
  inspector_name: string;
  signature_data: string;
  created_at: string;
  updated_at: string;
}

export interface TeamMember {
  id: string;
  user_id: string;
  name: string;
  title: string | null;
  signature_data: string;
  created_at: string;
  updated_at: string;
}

export interface Account {
  id: string;
  agency_id: string;
  account_name: string;
  company_name?: string;
  logo_url?: string;
  timezone?: string;
  /** 2-letter US state code applied to new facilities by default. Editable per facility. */
  default_state_code?: string | null;
  /** Public URL of the transparent PNG used as the management signature on SPCC plans. */
  management_signature_url?: string | null;
  created_by: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface UserInvitation {
  id: string;
  email: string;
  account_id: string;
  role: 'account_admin' | 'user';
  temporary_password: string;
  invited_by: string;
  token: string;
  status: 'pending' | 'accepted' | 'expired' | 'revoked';
  expires_at: string;
  created_at: string;
}

export interface UserSignature {
  id: string;
  user_id: string;
  account_id: string;
  signature_name: string;
  signature_data: string;
  created_at: string;
  updated_at: string;
}

export interface AccountUser {
  user_id: string;
  account_id: string;
  role: 'account_admin' | 'user';
  team_assignment?: number | null;
  joined_at: string;
}

export interface NotificationPreferences {
  id: string;
  user_id: string;
  account_id: string;
  receive_spcc_reminders: boolean;
  receive_inspection_reminders: boolean;
  receive_ldar_reminders?: boolean;
  reminder_days_before: number[];
  email_enabled: boolean;
  in_app_enabled: boolean;
  daily_digest_enabled: boolean;
  daily_digest_time: string;
  notify_for_team_only: boolean;
  /** Bulk deadline emails (bi-weekly Monday + 1st of month). Absent until its migration runs. */
  deadline_digest_enabled?: boolean;
  created_at: string;
  updated_at: string;
}

export interface NotificationQueue {
  id: string;
  account_id: string;
  user_id: string;
  facility_id?: string | null;
  notification_type: 'spcc_initial_due' | 'spcc_renewal_due' | 'spcc_overdue' | 'inspection_due' | 'inspection_overdue' | 'daily_digest';
  subject: string;
  message: string;
  scheduled_for: string;
  sent_at?: string | null;
  status: 'pending' | 'sent' | 'failed';
  error_message?: string | null;
  retry_count: number;
  metadata: any;
  created_at: string;
}

export interface NotificationHistory {
  id: string;
  account_id: string;
  user_id: string;
  facility_id?: string | null;
  notification_type: 'spcc_initial_due' | 'spcc_renewal_due' | 'spcc_overdue' | 'inspection_due' | 'inspection_overdue' | 'daily_digest';
  subject: string;
  message: string;
  sent_at: string;
  read_at?: string | null;
  dismissed_at?: string | null;
  metadata: any;
  created_at: string;
}

export interface FacilityInspectionSchedule {
  id: string;
  facility_id: string;
  account_id: string;
  inspection_type: 'spcc' | 'safety' | 'environmental' | 'general' | 'custom';
  frequency_days: number;
  last_inspection_date?: string | null;
  next_due_date?: string | null;
  is_overdue: boolean;
  reminder_sent_at?: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Discriminator for legacy SPCC-specific filter/duration logic.
 * - null  → custom (user-created) type, uses generic completion-based filtering
 * - 'spcc_plan'        → seeded SPCC Plan row; uses getSPCCPlanStatus filter
 * - 'spcc_inspection'  → seeded SPCC Inspection row; uses facilityNeedsInspection filter
 */
export type SurveyTypeSystemKind = 'spcc_plan' | 'spcc_inspection' | 'ldar' | null;

export interface SurveyType {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  icon: string;
  color: string;
  is_system: boolean;
  enabled: boolean;
  hands_free_enabled: boolean;
  sort_order: number;
  /** See SurveyTypeSystemKind. Added 2026-05-20. */
  system_kind: SurveyTypeSystemKind;
  /** Visit duration in minutes for route planning. NULL falls back to facility/account default. Added 2026-05-20. */
  visit_duration_minutes: number | null;
  /** If true, this type renders as a tab in Route Results. Defaults true. Added 2026-05-20. */
  show_as_route_mode: boolean;
  created_at: string;
  updated_at: string;
}

export interface SurveyField {
  id: string;
  survey_type_id: string;
  name: string;
  description: string | null;
  field_type: 'text' | 'textarea' | 'number' | 'date' | 'datetime' | 'select' | 'multi_select' | 'checkbox' | 'photo' | 'signature' | 'location' | 'rating';
  options: any;
  required: boolean;
  is_system: boolean;
  sort_order: number;
  voice_input_enabled: boolean;
  photo_capture_enabled: boolean;
  voice_keywords: string[] | null;
  created_at: string;
  updated_at: string;
}

export interface FacilitySurveyData {
  id: string;
  facility_id: string;
  survey_type_id: string;
  field_id: string;
  value: any;
  photos: any;
  completed_by: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SPCCComplianceTracking {
  id: string;
  facility_id: string;
  account_id: string;
  initial_production_date?: string | null;
  initial_spcc_due_date?: string | null;
  initial_spcc_inspection_date?: string | null;
  renewal_cycle_number: number;
  current_renewal_due_date?: string | null;
  current_renewal_completed_date?: string | null;
  is_compliant: boolean;
  compliance_status: 'not_started' | 'initial_due' | 'initial_complete' | 'renewal_due' | 'renewal_complete' | 'overdue' | 'expiring';
  days_until_due?: number | null;
  pe_stamp_date?: string | null;
  plan_url?: string | null;
  notification_sent_at?: string | null;
  notes?: string | null;
  created_at: string;
  updated_at: string;
}

// ============================================================================
// LDAR Mode Interfaces
// ============================================================================

export type LDARSurveyFrequency =
  | 'weekly'
  | 'monthly'
  | 'bi_monthly'
  | 'quarterly'
  | 'semi_annual'
  | 'annual'
  | 'exempt';

export type LDARSurveyMethod =
  | 'OGI'
  | 'Appendix K OGI'
  | 'AVO'
  | 'Method 21'
  | 'Acoustic'
  | 'Flyover';

export type LDARSurveyReason = 'Routine' | 'Re-Survey' | 'Non-Routine' | 'Initial';

export type LDARLeakStatus =
  | 'detected'
  | 'repair_attempted'
  | 'pending_confirmation'
  | 'repaired'
  | 'dor_pending'
  | 'dor_approved';

export type LDARAvoFrequency =
  | 'none'
  | 'weekly'
  | 'monthly'
  | 'bi_monthly'
  | 'quarterly'
  | 'semi_annual'
  | 'annual';

export interface LDARSubFacility {
  id: string;
  name: string;
  sub_type?: string | null;
  frequency: LDARSurveyFrequency;
  method: LDARSurveyMethod;
  latitude?: number | null;
  longitude?: number | null;
  last_survey_date?: string | null;
  next_survey_due?: string | null;
  applicable_regulations?: string[] | null;
  notes?: string;
}

export interface LDAREquipmentUnit {
  id: string;
  unit_tag: string;
  equipment_type: string;
  serial_number?: string;
  install_date?: string;
  operating_status: 'active' | 'standby' | 'out_of_service';
  sub_facility_name?: string;
}

export interface LDARComponentCounts {
  valves: number;
  connectors: number;
  flanges: number;
  thief_hatches: number;
  prvs: number;
  pneumatics: number;
  pumps_compressors: number;
  open_ended_lines: number;
}

export interface LDARFacilityInventory {
  sub_facilities?: LDARSubFacility[];
  equipment_units?: LDAREquipmentUnit[];
  component_counts?: LDARComponentCounts;
}

export interface LDARWeatherObservation {
  timestamp: string;
  label: 'Start' | 'Mid' | 'End';
  temp_f: number | null;
  humidity_pct: number | null;
  wind_avg_mph: number | null;
  wind_max_mph: number | null;
  wind_direction: string;
  sky_conditions: string;
}

export interface LDARSurvey {
  id: string;
  account_id: string;
  facility_id: string;
  sub_facility_name?: string | null;
  survey_method: LDARSurveyMethod;
  survey_reason: LDARSurveyReason;
  status: 'draft' | 'completed';
  inspector_name: string;
  additional_inspectors?: string[] | null;
  survey_date: string;
  started_at: string;
  ended_at?: string | null;
  equipment_id?: string | null;
  camera_model?: string | null;
  camera_serial?: string | null;
  daily_qa_completed: boolean;
  daily_qa_mode?: 'operating_envelope' | 'field_check' | null;
  delta_t_f?: number | null;
  max_viewing_distance_ft?: number | null;
  qa_gas_flow_rate_ghr?: number | null;
  qa_video_reference?: string | null;
  temp_start_f?: number | null;
  temp_end_f?: number | null;
  humidity_pct?: number | null;
  wind_speed_avg_mph?: number | null;
  wind_speed_max_mph?: number | null;
  wind_direction?: string | null;
  sky_conditions?: string | null;
  deviated_from_plan: boolean;
  deviation_justification?: string | null;
  leaks_found_count: number;
  leaks_repaired_during_survey: number;
  site_photo_url?: string | null;
  signature_data?: string | null;
  notes?: string | null;
  weather_log?: LDARWeatherObservation[] | null;
  attachments?: Array<{ name: string; url: string; type: string }> | null;
  created_by?: string | null;
  created_at: string;
  external_source?: string | null;
  external_ref?: string | null;
  regulations?: string[] | null;
  open_leaks_at_survey?: number | null;
  resurveyed_leaks_count?: number | null;
  source_metadata?: Record<string, unknown> | null;
  updated_at: string;
}

export interface LDARRepairAttempt {
  id: string;
  attempt_date: string;
  technician_name: string;
  repair_action: string;
  repair_succeeded: boolean;
  notes?: string;
}

export interface LDARLeak {
  id: string;
  account_id: string;
  facility_id: string;
  survey_id?: string | null;
  leak_tag_id: string;
  sub_facility_name?: string | null;
  equipment_unit?: string | null;
  component_type: string;
  component_subtype?: string | null;
  component_size?: string | null;
  gas_stream_type?: string | null;
  detection_method: string;
  detected_at: string;
  detected_by?: string | null;
  flow_rate_value?: number | null;
  flow_rate_unit?: 'scfh' | 'ppm' | 'g/hr' | 'scfm' | 'slpm' | null;
  estimated_co2e_mt_yr?: number | null;
  location_description?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  optical_photo_url?: string | null;
  infrared_photo_url?: string | null;
  infrared_video_url?: string | null;
  status: LDARLeakStatus;
  applicable_regulations?: string[] | null;
  faar_due_date?: string | null;
  final_repair_due_date?: string | null;
  confirmation_due_date?: string | null;
  first_attempt_date?: string | null;
  first_attempt_by?: string | null;
  first_attempt_notes?: string | null;
  repaired_date?: string | null;
  repaired_by?: string | null;
  repair_method?: string | null;
  repair_attempts?: LDARRepairAttempt[] | null;
  confirmed_date?: string | null;
  confirmed_by?: string | null;
  confirmation_method?: string | null;
  confirmation_reading?: number | null;
  confirmation_unit?: string | null;
  confirmation_passed?: boolean | null;
  dor_requested_at?: string | null;
  dor_requested_by?: string | null;
  dor_status: 'none' | 'pending' | 'approved' | 'denied';
  dor_reason_code?: string | null;
  dor_justification?: string | null;
  dor_parts_order_number?: string | null;
  dor_parts_eta?: string | null;
  dor_planned_shutdown_date?: string | null;
  dor_extended_due_date?: string | null;
  dor_reviewed_by?: string | null;
  dor_reviewed_at?: string | null;
  dor_review_notes?: string | null;
  notes?: string | null;
  created_by?: string | null;
  created_at: string;
  external_source?: string | null;
  external_ref?: string | null;
  external_survey_ref?: string | null;
  original_tag?: string | null;
  source_metadata?: Record<string, unknown> | null;
  updated_at: string;
}

export interface LDAREquipmentCertification {
  id: string;
  account_id: string;
  item_category: 'ogi_camera' | 'method21_analyzer' | 'cal_gas' | 'inspector_cert';
  name: string;
  model?: string | null;
  serial_number?: string | null;
  assigned_to?: string | null;
  certification_date?: string | null;
  expiration_date?: string | null;
  daily_qa_verified_date?: string | null;
  daily_qa_notes?: string | null;
  operating_envelope?: Record<string, unknown> | null;
  status: 'active' | 'expiring' | 'expired' | 'maintenance';
  notes?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}
