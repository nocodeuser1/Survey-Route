/**
 * Survey-Route Account Manager AI — Supabase Edge Function
 *
 * Architecture:
 *  - Powered by Gemini 4 Neon (`gemini-4-neon`, thinking_level: "medium") via the
 *    Gemini Interactions API (`/v1beta/interactions`, Api-Revision: 2026-05-20).
 *  - Zero-trust permissions: ALL data reads & mutations execute through a per-request
 *    User-JWT Supabase client (`Authorization: Bearer <user_jwt>`) so Postgres RLS
 *    strictly enforces everything the signed-in user can see and edit — and nothing more.
 *  - Per-account access toggle:
 *      - Agency owners & co-owners: always enabled
 *      - Account admins: enabled by default (`accounts.ai_enabled_for_admins`, default true)
 *      - Regular users: disabled by default (`accounts.ai_enabled_for_users`, default false)
 *  - Zero hardcoded skills: 6 universal schema-driven tools (`inspect_schema`,
 *    `summarize_account`, `query_data`, `propose_changes`, `undo_changes`,
 *    `build_excel_dashboard`) combined with native Gemini built-in tools
 *    (`google_search`, `url_context`, `google_maps`, `code_execution`).
 *  - Safe mass edits: EVERY write batch returns an inline Preview & Approve card
 *    with exact before -> after diffs, and every applied batch records `before_rows`
 *    for instant 1-click Undo.
 *  - Native Excel dashboards: `build_excel_dashboard` launches Gemini Managed Agent
 *    (`antigravity-preview-09-2026` running `gemini-4-neon`) in a remote Linux/Python
 *    sandbox with `openpyxl`/`xlsxwriter`/`pandas` to create styled multi-tab Excel
 *    dashboards with native editable charts, dynamic formulas, conditional formatting,
 *    and clickable `=HYPERLINK(...)` deep links back into Survey-Route.
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.49.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_ANON_KEY =
  Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? '';
const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY') ?? '';

const INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const ENVIRONMENTS_BASE = 'https://generativelanguage.googleapis.com/v1beta/environments';
const INTERACTIONS_API_REVISION = '2026-05-20';
const MANAGED_EXCEL_AGENT = 'antigravity-preview-09-2026';
const DEFAULT_APP_ORIGIN = 'https://survey-route.com';

type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
interface ModelConfig {
  upstream: string;
  thinkingLevel: ThinkingLevel;
  maxOutputTokens: number;
}

const ALLOWED_MODELS: Record<string, ModelConfig> = {
  'gemini-4-neon':         { upstream: 'gemini-4-neon',         thinkingLevel: 'medium',  maxOutputTokens: 32768 },
  'gemini-4-neon-high':    { upstream: 'gemini-4-neon',         thinkingLevel: 'high',    maxOutputTokens: 65536 },
  'gemini-4-hydrogen':     { upstream: 'gemini-4-hydrogen',     thinkingLevel: 'low',     maxOutputTokens: 32768 },
  // Legacy aliases kept so cached PWA / native clients never 400 on upgrade.
  'gemini-3.1-pro':        { upstream: 'gemini-4-neon',         thinkingLevel: 'high',    maxOutputTokens: 65536 },
  'gemini-3.1-flash':      { upstream: 'gemini-4-neon',         thinkingLevel: 'medium',  maxOutputTokens: 32768 },
  'gemini-3.1-flash-lite': { upstream: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal', maxOutputTokens: 8192 },
};
const DEFAULT_MODEL = 'gemini-4-neon';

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

// ─── Security boundaries (defense in depth on top of Postgres RLS) ───────────

const DENIED_TABLES = new Set([
  'users',
  'agencies',
  'agency_co_owners',
  'agency_ownership_transfers',
  'account_users',
  'invitations',
  'user_invitations',
  'pending_signup_requests',
  'signature_tokens',
  'user_signatures',
  'team_signatures',
  'stripe_customers',
  'stripe_orders',
  'stripe_subscriptions',
  'ai_change_batches',
  'ai_excel_jobs',
]);

const READ_ONLY_TABLES = new Set([
  'user_activity_logs',
  'notification_history',
  'photo_visit_event_revisions',
]);

const PROTECTED_WRITE_COLUMNS = new Set([
  'id',
  'account_id',
  'agency_id',
  'created_at',
  'created_by',
  'is_agency_owner',
  'auth_user_id',
  'ai_enabled_for_admins',
  'ai_enabled_for_users',
]);

/** Tables whose tenant boundary is enforced via `facility_id -> facilities.account_id`. */
const FACILITY_SCOPED_TABLES = new Set([
  'spcc_plans',
  'facility_comments',
  'facility_survey_data',
  'facility_documents',
  'facility_regulations',
  'facility_inspection_schedules',
]);

/** Tables scoped via `inspection_id -> inspections.account_id`. */
const INSPECTION_SCOPED_TABLES = new Set([
  'inspection_item_followups',
  'inspection_edits',
  'inspection_photos',
]);

/** Tables scoped via `survey_type_id -> survey_types.account_id`. */
const SURVEY_TYPE_SCOPED_TABLES = new Set(['survey_fields']);

/** Tables scoped via `run_id -> plan_route_runs.account_id`. */
const RUN_SCOPED_TABLES = new Set(['plan_route_run_stops', 'plan_route_stop_action_requests']);

const ACCOUNT_DIRECT_TABLES = new Set([
  'accounts',
  'facilities',
  'inspections',
  'inspection_templates',
  'ldar_surveys',
  'ldar_leaks',
  'ldar_equipment_certifications',
  'ldar_external_facility_links',
  'route_plans',
  'home_base',
  'user_settings',
  'survey_types',
  'company_notification_settings',
  'notification_preferences',
  'plan_route_runs',
  'route_visit_events',
  'photo_visit_events',
  'spcc_compliance_tracking',
  'team_members',
]);

const FALLBACK_SCHEMA_TABLES: Array<{ table: string; scope: string; description: string }> = [
  { table: 'facilities', scope: 'account_id', description: 'Oil & gas sites/pads with GPS, county, state_code, SPCC plan & inspection dates, workflow, berms, LDAR schedule/leaks, invoicing flags, tags, notes.' },
  { table: 'spcc_plans', scope: 'facility_id', description: 'Multi-berm SPCC plans (berm_index 1..6, pe_stamp_date, recertified_date, recertification_decision, field_visit_date, photos_taken, workflow_status, assigned_well_indices).' },
  { table: 'inspections', scope: 'account_id', description: 'Completed and draft SPCC inspections with responses jsonb, inspector_name, conducted_at, status, flagged_items_count, actions_count.' },
  { table: 'inspection_templates', scope: 'account_id', description: 'SPCC inspection question templates.' },
  { table: 'inspection_item_followups', scope: 'inspection_id', description: 'Check-off tracking for flagged Last Inspection Findings.' },
  { table: 'ldar_surveys', scope: 'account_id', description: 'LDAR OGI/AVO/Method 21 survey logs with date, inspector, camera, weather, leaks_found_count, status (draft/completed).' },
  { table: 'ldar_leaks', scope: 'account_id', description: '4-stage fugitive leak lifecycle (detected -> repair_attempted/dor -> pending_confirmation -> repaired), FAAR/repair/confirmation deadlines, CO2e estimates.' },
  { table: 'ldar_equipment_certifications', scope: 'account_id', description: 'OGI cameras, Method 21 analyzers, calibration gas, inspector certifications, Daily QA verification dates.' },
  { table: 'ldar_external_facility_links', scope: 'account_id', description: 'External LeakTracker / compliance system ID mappings per facility.' },
  { table: 'route_plans', scope: 'account_id', description: 'Saved multi-day route plans (name, total_days, total_miles, total_facilities, plan_data).' },
  { table: 'plan_route_runs', scope: 'account_id', description: 'Active and historical route outing runs.' },
  { table: 'home_base', scope: 'account_id', description: 'Team home base addresses and GPS coordinates.' },
  { table: 'user_settings', scope: 'account_id', description: 'Account route planning & workday settings (start_time, return_by_time, max_hours_per_day, durations).' },
  { table: 'survey_types', scope: 'account_id', description: 'System modes and custom survey types.' },
  { table: 'survey_fields', scope: 'survey_type_id', description: 'Custom fields belonging to a survey_type.' },
  { table: 'facility_survey_data', scope: 'facility_id', description: 'Recorded custom survey field values per facility.' },
  { table: 'facility_comments', scope: 'facility_id', description: 'Facility comments/notes and resolved_at status.' },
  { table: 'company_notification_settings', scope: 'account_id', description: 'Account reminder intervals for SPCC plans & inspections (admin-editable).' },
  { table: 'accounts', scope: 'id', description: 'Account profile (company_name, timezone, default_state_code, site_visit_checklist).' },
];

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

function assertAllowedTable(table: string, mode: 'read' | 'write') {
  const clean = String(table || '').trim().toLowerCase();
  if (!IDENTIFIER_RE.test(clean)) {
    throw new Error(`Invalid table name: "${table}"`);
  }
  if (DENIED_TABLES.has(clean)) {
    throw new Error(`Table "${clean}" is restricted and cannot be accessed by the AI.`);
  }
  if (mode === 'write' && READ_ONLY_TABLES.has(clean)) {
    throw new Error(`Table "${clean}" is read-only for the AI.`);
  }
  return clean;
}

function sanitizeWriteObject(obj: Record<string, unknown>, isInsert = false): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (!IDENTIFIER_RE.test(key)) {
      throw new Error(`Invalid column name: "${key}"`);
    }
    if (PROTECTED_WRITE_COLUMNS.has(key)) {
      if (isInsert && key === 'id') continue; // drop client-supplied id
      throw new Error(`Column "${key}" is protected and cannot be modified by the AI.`);
    }
    clean[key] = value;
  }
  if (Object.keys(clean).length === 0) {
    throw new Error('At least one editable column must be provided.');
  }
  return clean;
}

function sanitizeOrigin(raw?: string): string {
  if (!raw || typeof raw !== 'string') return DEFAULT_APP_ORIGIN;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      return u.origin;
    }
  } catch {
    // ignore malformed origin
  }
  return DEFAULT_APP_ORIGIN;
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface ToolBadgePayload {
  tool: string;
  summary: string;
  status: 'ok' | 'error';
}

interface AttachmentInput {
  name: string;
  mimeType?: string;
  textContent: string;
}

interface FilterSpec {
  column: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'ilike' | 'in' | 'is' | 'contains';
  value: unknown;
}

interface BatchOperation {
  op: 'insert' | 'update' | 'upsert';
  table: string;
  /** For update: optional explicit row IDs. */
  row_ids?: string[];
  /** For update: optional filter predicates (must match at least 1 row). */
  filters?: FilterSpec[];
  /** For update: column -> new value patch applied to all matched rows. */
  patch?: Record<string, unknown>;
  /** For insert / upsert: rows to insert or upsert. */
  rows?: Array<Record<string, unknown>>;
  /** Optional conflict target for upsert (comma-separated columns). */
  on_conflict?: string;
}

interface DiffSampleRow {
  table: string;
  op: 'insert' | 'update' | 'upsert';
  rowId?: string;
  label: string;
  changes: Array<{ field: string; before: unknown; after: unknown }>;
}

interface ChangeProposalPayload {
  batchId: string;
  persisted: boolean;
  summary: string;
  rowCount: number;
  tables: string[];
  previewDiff: DiffSampleRow[];
  operations: BatchOperation[];
  status: 'pending' | 'applied' | 'cancelled' | 'rolled_back';
}

interface ExcelJobPayload {
  jobId: string;
  interactionId: string;
  environmentId?: string;
  title: string;
  filename: string;
  status: 'building' | 'ready' | 'failed';
  downloadUrl?: string;
  base64Content?: string;
  sizeBytes?: number;
  error?: string;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  toolBadges?: ToolBadgePayload[];
}

interface RequestBody {
  action?: 'chat' | 'approve_batch' | 'cancel_batch' | 'undo_batch' | 'poll_excel_job';
  accountId: string;
  messages?: ChatMessage[];
  previousInteractionId?: string | null;
  model?: string;
  currentView?: string;
  currentMode?: string;
  appOrigin?: string;
  attachments?: AttachmentInput[];
  // Direct action fields
  batchId?: string;
  fallbackProposal?: ChangeProposalPayload;
  fallbackBeforeRows?: Array<{ table: string; op: string; id: string; before?: Record<string, unknown> }>;
  jobId?: string;
  interactionId?: string;
  filename?: string;
}

interface AccessResult {
  allowed: boolean;
  reason?: string;
  role: 'agency_owner' | 'agency_admin' | 'account_admin' | 'user' | 'none';
  authorName: string;
  userRowId?: string;
  account: Record<string, any> | null;
}

// ─── Per-Request User-JWT Client & Access Gate ───────────────────────────────

function createUserClient(authHeader: string) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function verifyUserAndAccountAccess(
  userSupabase: ReturnType<typeof createUserClient>,
  authUser: { id: string; email?: string | null },
  accountId: string,
): Promise<AccessResult> {
  // 1. Load account through the caller's own RLS-enforced client.
  //    Try reading the new AI toggle columns first; gracefully fall back if
  //    the 20261204000000 migration has not yet been applied in SQL editor.
  let accountRow: Record<string, any> | null = null;
  const acctWithToggles = await userSupabase
    .from('accounts')
    .select(
      'id, agency_id, account_name, company_name, default_state_code, timezone, site_visit_checklist, ai_enabled_for_admins, ai_enabled_for_users',
    )
    .eq('id', accountId)
    .maybeSingle();

  if (acctWithToggles.error && String(acctWithToggles.error.message || '').includes('ai_enabled_for_')) {
    const acctFallback = await userSupabase
      .from('accounts')
      .select('id, agency_id, account_name, company_name, default_state_code, timezone, site_visit_checklist')
      .eq('id', accountId)
      .maybeSingle();
    accountRow = acctFallback.data ? { ...acctFallback.data, ai_enabled_for_admins: true, ai_enabled_for_users: false } : null;
  } else {
    accountRow = acctWithToggles.data ?? null;
  }

  if (!accountRow) {
    return { allowed: false, reason: 'No access to this account.', role: 'none', authorName: 'User', account: null };
  }

  // 2. Load caller profile from public.users (RLS allows reading own row)
  const { data: profile } = await userSupabase
    .from('users')
    .select('id, full_name, email, is_agency_owner')
    .eq('auth_user_id', authUser.id)
    .maybeSingle();

  const authorName = profile?.full_name || profile?.email || authUser.email || 'User';

  // 3. Determine role: agency admin / owner -> account_admin -> user
  let isAgencyAdmin = false;
  try {
    const rpcRes = await userSupabase.rpc('is_agency_admin_for_account', {
      target_account_id: accountId,
    });
    if (!rpcRes.error && rpcRes.data === true) {
      isAgencyAdmin = true;
    }
  } catch {
    // RPC optional in test mocks
  }

  if (isAgencyAdmin) {
    return {
      allowed: true,
      role: profile?.is_agency_owner ? 'agency_owner' : 'agency_admin',
      authorName,
      userRowId: profile?.id,
      account: accountRow,
    };
  }

  // Fallback agency owner check if RPC was unavailable in a minimal test mock
  if (profile?.is_agency_owner) {
    const { data: agencyRow } = await userSupabase
      .from('agencies')
      .select('id, owner_email')
      .eq('id', accountRow.agency_id)
      .maybeSingle();
    if (
      agencyRow &&
      String(agencyRow.owner_email || '').trim().toLowerCase() ===
        String(profile.email || authUser.email || '').trim().toLowerCase()
    ) {
      return {
        allowed: true,
        role: 'agency_owner',
        authorName,
        userRowId: profile.id,
        account: accountRow,
      };
    }
  }

  // Check explicit account_users membership
  let membershipRole: 'account_admin' | 'user' | null = null;
  if (profile?.id) {
    const { data: membership } = await userSupabase
      .from('account_users')
      .select('role')
      .eq('account_id', accountId)
      .eq('user_id', profile.id)
      .maybeSingle();
    if (membership?.role === 'account_admin' || membership?.role === 'user') {
      membershipRole = membership.role;
    }
  }

  const enabledForAdmins = accountRow.ai_enabled_for_admins !== false; // default true
  const enabledForUsers = accountRow.ai_enabled_for_users === true;    // default false

  if (membershipRole === 'account_admin') {
    if (!enabledForAdmins) {
      return {
        allowed: false,
        reason: 'The AI Account Manager is disabled for account admins on this account.',
        role: 'account_admin',
        authorName,
        userRowId: profile?.id,
        account: accountRow,
      };
    }
    return {
      allowed: true,
      role: 'account_admin',
      authorName,
      userRowId: profile?.id,
      account: accountRow,
    };
  }

  if (membershipRole === 'user') {
    if (!enabledForUsers) {
      return {
        allowed: false,
        reason: 'The AI Account Manager is not enabled for regular users on this account. An admin can turn it on in Settings → Account.',
        role: 'user',
        authorName,
        userRowId: profile?.id,
        account: accountRow,
      };
    }
    return {
      allowed: true,
      role: 'user',
      authorName,
      userRowId: profile?.id,
      account: accountRow,
    };
  }

  return {
    allowed: false,
    reason: 'No active account membership found for this account.',
    role: 'none',
    authorName,
    account: null,
  };
}

// ─── Account Scoping Helpers ─────────────────────────────────────────────────

async function getAccountScopeIds(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  cache: { facilityIds?: string[]; inspectionIds?: string[]; surveyTypeIds?: string[]; runIds?: string[] },
  kind: 'facility' | 'inspection' | 'survey_type' | 'run',
): Promise<string[]> {
  if (kind === 'facility') {
    if (!cache.facilityIds) {
      const { data } = await userSupabase.from('facilities').select('id').eq('account_id', accountId);
      cache.facilityIds = (data ?? []).map((r: any) => String(r.id));
    }
    return cache.facilityIds;
  }
  if (kind === 'inspection') {
    if (!cache.inspectionIds) {
      const { data } = await userSupabase.from('inspections').select('id').eq('account_id', accountId);
      cache.inspectionIds = (data ?? []).map((r: any) => String(r.id));
    }
    return cache.inspectionIds;
  }
  if (kind === 'survey_type') {
    if (!cache.surveyTypeIds) {
      const { data } = await userSupabase.from('survey_types').select('id').eq('account_id', accountId);
      cache.surveyTypeIds = (data ?? []).map((r: any) => String(r.id));
    }
    return cache.surveyTypeIds;
  }
  if (!cache.runIds) {
    const { data } = await userSupabase.from('plan_route_runs').select('id').eq('account_id', accountId);
    cache.runIds = (data ?? []).map((r: any) => String(r.id));
  }
  return cache.runIds;
}

async function applyAccountScope(
  query: any,
  table: string,
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  scopeCache: Record<string, string[] | undefined>,
): Promise<{ query: any; empty: boolean }> {
  if (table === 'accounts') {
    return { query: query.eq('id', accountId), empty: false };
  }
  if (FACILITY_SCOPED_TABLES.has(table)) {
    const ids = await getAccountScopeIds(userSupabase, accountId, scopeCache, 'facility');
    if (ids.length === 0) return { query, empty: true };
    return { query: query.in('facility_id', ids), empty: false };
  }
  if (INSPECTION_SCOPED_TABLES.has(table)) {
    const ids = await getAccountScopeIds(userSupabase, accountId, scopeCache, 'inspection');
    if (ids.length === 0) return { query, empty: true };
    return { query: query.in('inspection_id', ids), empty: false };
  }
  if (SURVEY_TYPE_SCOPED_TABLES.has(table)) {
    const ids = await getAccountScopeIds(userSupabase, accountId, scopeCache, 'survey_type');
    if (ids.length === 0) return { query, empty: true };
    return { query: query.in('survey_type_id', ids), empty: false };
  }
  if (RUN_SCOPED_TABLES.has(table)) {
    const ids = await getAccountScopeIds(userSupabase, accountId, scopeCache, 'run');
    if (ids.length === 0) return { query, empty: true };
    return { query: query.in('run_id', ids), empty: false };
  }
  if (ACCOUNT_DIRECT_TABLES.has(table)) {
    return { query: query.eq('account_id', accountId), empty: false };
  }
  // Future tables discovered via inspect_schema rely on RLS; add account_id filter if present
  return { query, empty: false };
}

function applyFilters(query: any, filters?: FilterSpec[]) {
  let q = query;
  for (const f of filters ?? []) {
    if (!f || !IDENTIFIER_RE.test(String(f.column || ''))) {
      throw new Error(`Invalid filter column: "${f?.column}"`);
    }
    switch (f.op) {
      case 'eq': q = q.eq(f.column, f.value); break;
      case 'neq': q = q.neq(f.column, f.value); break;
      case 'gt': q = q.gt(f.column, f.value); break;
      case 'gte': q = q.gte(f.column, f.value); break;
      case 'lt': q = q.lt(f.column, f.value); break;
      case 'lte': q = q.lte(f.column, f.value); break;
      case 'ilike': q = q.ilike(f.column, String(f.value ?? '')); break;
      case 'in': q = q.in(f.column, Array.isArray(f.value) ? f.value : [f.value]); break;
      case 'is': q = q.is(f.column, f.value === null ? null : Boolean(f.value)); break;
      case 'contains': q = q.contains(f.column, f.value); break;
      default:
        throw new Error(`Unsupported filter operator: "${(f as any).op}"`);
    }
  }
  return q;
}

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// ─── 6 Universal Schema-Driven Account Manager Tools ─────────────────────────

const CUSTOM_FUNCTION_TOOLS = [
  {
    type: 'function',
    name: 'inspect_schema',
    description:
      'Inspect live Postgres tables, columns, data types, defaults, and column comments visible to the current user in this account. Call this whenever you need exact column names or want to discover newly added fields/tables before querying or proposing changes.',
    parameters: {
      type: 'object',
      properties: {
        tables: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of specific table names to return full column details for. Omit to list all available tables and their descriptions.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'summarize_account',
    description:
      'Get a fast live summary of the active account: facility counts by status/county/state, SPCC plan & inspection compliance rollups, LDAR overdue/due-soon/open-leak counts, saved routes, survey types, home bases, and active settings.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function',
    name: 'query_data',
    description:
      'Query any allowed account table under the signed-in user\'s Postgres RLS permissions. Supports column selection, arbitrary filters, sorting, pagination (up to 1000 rows per call), and count_only mode. Always scoped to the active account.',
    parameters: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'Table name (e.g. facilities, spcc_plans, inspections, ldar_surveys, ldar_leaks, route_plans, survey_types, facility_comments, etc.).' },
        select: { type: 'string', description: 'Comma-separated columns to select (defaults to "*").' },
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string' },
              op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'ilike', 'in', 'is', 'contains'] },
              value: {},
            },
            required: ['column', 'op', 'value'],
          },
          description: 'Optional filter predicates.',
        },
        order_by: { type: 'string', description: 'Optional column to sort by.' },
        ascending: { type: 'boolean', description: 'Sort ascending (default true).' },
        limit: { type: 'integer', description: 'Max rows to return (1..1000, default 200).' },
        offset: { type: 'integer', description: 'Row offset for pagination (default 0).' },
        count_only: { type: 'boolean', description: 'When true, returns only the matching row count.' },
      },
      required: ['table'],
    },
  },
  {
    type: 'function',
    name: 'propose_changes',
    description:
      'Plan and preview a single or mass database mutation (insert, update, or upsert) across any allowed table under the user\'s RLS permissions. Does NOT write immediately — computes exact affected rows & field-level before -> after diffs and presents an inline Preview & Approve card to the user (with 1-click Undo once applied). Never use for permanent DELETE; use soft status updates like status="sold" or ldar_survey_frequency="exempt".',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Clear human-readable summary of what this change batch will do.' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['insert', 'update', 'upsert'] },
              table: { type: 'string' },
              row_ids: {
                type: 'array',
                items: { type: 'string' },
                description: 'For update: explicit row UUIDs to update.',
              },
              filters: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    column: { type: 'string' },
                    op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'ilike', 'in', 'is', 'contains'] },
                    value: {},
                  },
                  required: ['column', 'op', 'value'],
                },
                description: 'For update: filter predicates to match rows in bulk (e.g. county ilike "%grady%" and status eq "active").',
              },
              patch: {
                type: 'object',
                description: 'For update: map of column_name -> new_value.',
              },
              rows: {
                type: 'array',
                items: { type: 'object' },
                description: 'For insert or upsert: array of row objects (account_id is injected automatically for account-scoped tables).',
              },
              on_conflict: {
                type: 'string',
                description: 'For upsert: comma-separated conflict column(s).',
              },
            },
            required: ['op', 'table'],
          },
        },
      },
      required: ['summary', 'operations'],
    },
  },
  {
    type: 'function',
    name: 'undo_changes',
    description:
      'Roll back a previously applied AI change batch by batch_id, restoring every modified row to its exact pre-edit snapshot under the user\'s RLS permissions.',
    parameters: {
      type: 'object',
      properties: {
        batch_id: { type: 'string', description: 'The UUID of the applied ai_change_batches record to roll back.' },
      },
      required: ['batch_id'],
    },
  },
  {
    type: 'function',
    name: 'build_excel_dashboard',
    description:
      'Launch the Python Excel Dashboard Builder (Gemini Managed Agent running openpyxl/xlsxwriter/pandas with Gemini 4 Neon) to generate a custom visual .xlsx workbook from live account data and/or uploaded user files — complete with executive KPI summary tabs, native editable Excel charts, Excel formulas (COUNTIFS/SUMIFS), conditional formatting, and clickable =HYPERLINK(...) deep links directly into Survey-Route facilities, modals, tabs, and Google Maps.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Human-readable dashboard title (e.g. "Q4 Compliance & LDAR Executive Dashboard").' },
        filename: { type: 'string', description: 'Output filename ending in .xlsx (e.g. "camino-compliance-dashboard.xlsx").' },
        instructions: {
          type: 'string',
          description: 'Detailed design instructions for the Python builder: tabs to include, KPI cards, native Excel chart types (bar, donut, line), conditional formatting rules, formulas, grouping/sorting, and which clickable Survey-Route deep links to include.',
        },
        datasets: {
          type: 'array',
          description: 'Which account tables to fetch live (RLS-scoped) and mount into /workspace/data/ for the Python script.',
          items: {
            type: 'object',
            properties: {
              table: { type: 'string' },
              name: { type: 'string', description: 'Optional dataset filename stem (defaults to table name).' },
              select: { type: 'string', description: 'Optional columns (defaults to "*").' },
              filters: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    column: { type: 'string' },
                    op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'ilike', 'in', 'is', 'contains'] },
                    value: {},
                  },
                  required: ['column', 'op', 'value'],
                },
              },
              limit: { type: 'integer', description: 'Max rows (default 1000).' },
            },
            required: ['table'],
          },
        },
      },
      required: ['title', 'filename', 'instructions', 'datasets'],
    },
  },
];

const INTERACTION_TOOLS = [
  { type: 'google_search' },
  { type: 'url_context' },
  { type: 'google_maps' },
  { type: 'code_execution' },
  ...CUSTOM_FUNCTION_TOOLS,
];

// ─── Tool Implementations ────────────────────────────────────────────────────

async function runInspectSchema(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  requestedTables?: string[],
  isAdmin?: boolean,
) {
  const filterSet = requestedTables?.length
    ? new Set(requestedTables.map((t) => String(t).trim().toLowerCase()))
    : null;

  try {
    const { data, error } = await userSupabase.rpc('get_ai_schema_catalog', {
      p_account_id: accountId,
    });
    if (!error && data && Array.isArray(data.tables)) {
      const tables = filterSet
        ? data.tables.filter((t: any) => filterSet.has(String(t.table).toLowerCase()))
        : data.tables.map((t: any) => ({
            table: t.table,
            description: t.description,
            column_count: Array.isArray(t.columns) ? t.columns.length : 0,
          }));
      return {
        source: 'live_postgres_catalog',
        is_admin: data.is_admin ?? Boolean(isAdmin),
        tables,
      };
    }
  } catch {
    // Fall back to static table summary + live sample columns
  }

  // Fallback before migration is applied: sample 1 row per requested table via RLS
  const baseList = filterSet
    ? FALLBACK_SCHEMA_TABLES.filter((t) => filterSet.has(t.table))
    : FALLBACK_SCHEMA_TABLES;

  if (filterSet) {
    const detailed = [];
    for (const item of baseList) {
      const { data } = await userSupabase.from(item.table).select('*').limit(1);
      const sampleCols = data && data[0] ? Object.keys(data[0]) : [];
      detailed.push({ ...item, sample_columns: sampleCols });
    }
    return { source: 'fallback_sample', is_admin: Boolean(isAdmin), tables: detailed };
  }

  return { source: 'fallback_directory', is_admin: Boolean(isAdmin), tables: baseList };
}

async function runSummarizeAccount(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  accountRow: Record<string, any>,
) {
  const today = new Date().toISOString().slice(0, 10);
  const oneYearAgo = addDaysIso(today, -365);
  const in30Days = addDaysIso(today, 30);

  const [facRes, leaksRes, routesRes, surveyTypesRes, homeBasesRes, settingsRes] = await Promise.all([
    userSupabase
      .from('facilities')
      .select(
        'id, status, county, state_code, spcc_pe_stamp_date, spcc_inspection_date, ldar_survey_frequency, ldar_last_survey_date, ldar_next_survey_due, ldar_open_leaks_count, ldar_dor_leaks_count, plan_invoiced, plan_paid, inspection_invoiced, inspection_paid, ldar_invoiced, ldar_paid',
      )
      .eq('account_id', accountId),
    userSupabase
      .from('ldar_leaks')
      .select('id, status')
      .eq('account_id', accountId)
      .neq('status', 'repaired'),
    userSupabase
      .from('route_plans')
      .select('id, name, total_days, total_facilities, total_miles, created_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(15),
    userSupabase
      .from('survey_types')
      .select('id, name, system_kind, enabled')
      .eq('account_id', accountId),
    userSupabase
      .from('home_base')
      .select('team_number, team_label, address, latitude, longitude')
      .eq('account_id', accountId),
    userSupabase
      .from('user_settings')
      .select('max_hours_per_day, max_facilities_per_day, start_time, return_by_time, default_visit_duration_minutes, inspection_visit_duration_minutes, plan_visit_duration_minutes, ldar_visit_duration_minutes, team_count')
      .eq('account_id', accountId)
      .maybeSingle(),
  ]);

  const facs = facRes.data ?? [];
  const active = facs.filter((f: any) => f.status !== 'sold');
  const countyCounts: Record<string, number> = {};
  const stateCounts: Record<string, number> = {};
  for (const f of active) {
    const c = String(f.county || 'Unspecified');
    countyCounts[c] = (countyCounts[c] || 0) + 1;
    const s = String(f.state_code || accountRow?.default_state_code || 'Unspecified');
    stateCounts[s] = (stateCounts[s] || 0) + 1;
  }

  return {
    account_name: accountRow?.company_name || accountRow?.account_name || 'Account',
    timezone: accountRow?.timezone || null,
    default_state_code: accountRow?.default_state_code || null,
    today,
    facilities: {
      total: facs.length,
      active: active.length,
      sold: facs.length - active.length,
      by_county: countyCounts,
      by_state: stateCounts,
    },
    spcc: {
      with_pe_plan: active.filter((f: any) => f.spcc_pe_stamp_date).length,
      missing_pe_plan: active.filter((f: any) => !f.spcc_pe_stamp_date).length,
      inspection_current: active.filter((f: any) => f.spcc_inspection_date && f.spcc_inspection_date >= oneYearAgo).length,
      inspection_overdue_or_missing: active.filter((f: any) => !f.spcc_inspection_date || f.spcc_inspection_date < oneYearAgo).length,
    },
    ldar: {
      overdue: active.filter((f: any) => f.ldar_survey_frequency !== 'exempt' && f.ldar_next_survey_due && f.ldar_next_survey_due < today).length,
      due_within_30d: active.filter((f: any) => f.ldar_survey_frequency !== 'exempt' && f.ldar_next_survey_due && f.ldar_next_survey_due >= today && f.ldar_next_survey_due <= in30Days).length,
      pending_initial: active.filter((f: any) => f.ldar_survey_frequency !== 'exempt' && !f.ldar_last_survey_date && !f.ldar_next_survey_due).length,
      exempt: active.filter((f: any) => f.ldar_survey_frequency === 'exempt').length,
      open_leaks_rows: (leaksRes.data ?? []).length,
      sites_with_open_leaks: active.filter((f: any) => (f.ldar_open_leaks_count ?? 0) > 0).length,
    },
    invoicing: {
      plan_awaiting: active.filter((f: any) => !f.plan_invoiced && !f.plan_paid).length,
      inspection_awaiting: active.filter((f: any) => !f.inspection_invoiced && !f.inspection_paid).length,
      ldar_awaiting: active.filter((f: any) => !f.ldar_invoiced && !f.ldar_paid).length,
    },
    saved_routes: routesRes.data ?? [],
    survey_types: surveyTypesRes.data ?? [],
    home_bases: homeBasesRes.data ?? [],
    route_settings: settingsRes.data ?? null,
  };
}

async function runQueryData(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  args: Record<string, any>,
  scopeCache: Record<string, string[] | undefined>,
) {
  const table = assertAllowedTable(args.table, 'read');
  const selectCols = typeof args.select === 'string' && args.select.trim() ? args.select.trim() : '*';
  const countOnly = Boolean(args.count_only);
  const limit = Math.max(1, Math.min(1000, Number(args.limit) || 200));
  const offset = Math.max(0, Number(args.offset) || 0);

  let q = userSupabase.from(table).select(selectCols, { count: 'exact', head: countOnly });
  const scoped = await applyAccountScope(q, table, userSupabase, accountId, scopeCache);
  if (scoped.empty) {
    return { table, total_count: 0, returned_count: 0, rows: [] };
  }
  q = applyFilters(scoped.query, args.filters);

  if (!countOnly) {
    if (args.order_by && IDENTIFIER_RE.test(String(args.order_by))) {
      q = q.order(String(args.order_by), { ascending: args.ascending !== false });
    }
    q = q.range(offset, offset + limit - 1);
  }

  const { data, error, count } = await q;
  if (error) throw new Error(`${table} query failed: ${error.message}`);

  return {
    table,
    total_count: count ?? (Array.isArray(data) ? data.length : 0),
    returned_count: Array.isArray(data) ? data.length : 0,
    offset,
    rows: countOnly ? [] : (data ?? []),
  };
}

async function runProposeChanges(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  authUserId: string,
  authorName: string,
  args: Record<string, any>,
  scopeCache: Record<string, string[] | undefined>,
): Promise<ChangeProposalPayload> {
  const summary = String(args.summary || 'Proposed account updates').trim();
  const operations: BatchOperation[] = Array.isArray(args.operations) ? args.operations : [];
  if (operations.length === 0) {
    throw new Error('operations array must contain at least one operation.');
  }

  const validatedOps: BatchOperation[] = [];
  const previewDiff: DiffSampleRow[] = [];
  const tablesTouched = new Set<string>();
  let totalRows = 0;

  for (const rawOp of operations) {
    const table = assertAllowedTable(rawOp.table, 'write');
    tablesTouched.add(table);

    if (rawOp.op === 'update') {
      const cleanPatch = sanitizeWriteObject(rawOp.patch || {}, false);
      const hasIds = Array.isArray(rawOp.row_ids) && rawOp.row_ids.length > 0;
      const hasFilters = Array.isArray(rawOp.filters) && rawOp.filters.length > 0;
      if (!hasIds && !hasFilters && table !== 'accounts' && table !== 'user_settings' && table !== 'company_notification_settings') {
        throw new Error(`Bulk update on "${table}" requires either row_ids or filters.`);
      }

      let q = userSupabase.from(table).select('*');
      const scoped = await applyAccountScope(q, table, userSupabase, accountId, scopeCache);
      if (scoped.empty) continue;
      q = scoped.query;
      if (hasIds) q = q.in('id', rawOp.row_ids);
      if (hasFilters) q = applyFilters(q, rawOp.filters);
      q = q.limit(1000);

      const { data: matched, error } = await q;
      if (error) throw new Error(`Dry-run on "${table}" failed: ${error.message}`);
      const rows = matched ?? [];
      if (rows.length === 0) continue;

      const matchedIds = rows.map((r: any) => String(r.id)).filter(Boolean);
      totalRows += rows.length;

      // Freeze exact matched row_ids so approval applies strictly to the previewed rows!
      validatedOps.push({
        op: 'update',
        table,
        row_ids: matchedIds.length > 0 ? matchedIds : undefined,
        filters: matchedIds.length === 0 ? rawOp.filters : undefined,
        patch: cleanPatch,
      });

      for (const row of rows) {
        if (previewDiff.length >= 20) break;
        const changes = Object.entries(cleanPatch)
          .filter(([field, nextVal]) => JSON.stringify(row[field] ?? null) !== JSON.stringify(nextVal ?? null))
          .map(([field, nextVal]) => ({
            field,
            before: row[field] ?? null,
            after: nextVal ?? null,
          }));
        previewDiff.push({
          table,
          op: 'update',
          rowId: row.id ? String(row.id) : undefined,
          label: String(row.name || row.leak_tag_id || row.company_name || row.id || table),
          changes: changes.length > 0 ? changes : Object.entries(cleanPatch).map(([f, v]) => ({ field: f, before: row[f] ?? null, after: v ?? null })),
        });
      }
    } else if (rawOp.op === 'insert' || rawOp.op === 'upsert') {
      const inputRows = Array.isArray(rawOp.rows) ? rawOp.rows : [];
      if (inputRows.length === 0) continue;
      if (inputRows.length > 500) {
        throw new Error(`Max 500 rows per ${rawOp.op} operation.`);
      }
      const cleanRows = inputRows.map((r) => sanitizeWriteObject(r, true));
      totalRows += cleanRows.length;
      validatedOps.push({
        op: rawOp.op,
        table,
        rows: cleanRows,
        on_conflict: rawOp.on_conflict,
      });

      for (const row of cleanRows) {
        if (previewDiff.length >= 20) break;
        previewDiff.push({
          table,
          op: rawOp.op,
          label: String(row.name || row.leak_tag_id || row.survey_date || `New ${table} row`),
          changes: Object.entries(row).slice(0, 6).map(([field, val]) => ({
            field,
            before: null,
            after: val ?? null,
          })),
        });
      }
    } else {
      throw new Error(`Unsupported operation "${(rawOp as any).op}". Only insert, update, and upsert are allowed.`);
    }
  }

  if (totalRows === 0 || validatedOps.length === 0) {
    throw new Error('No matching rows found for the proposed changes.');
  }

  // Persist pending batch to ai_change_batches (graceful fallback if migration not yet run)
  let batchId: string = crypto.randomUUID();
  let persisted = false;
  const insertRes = await userSupabase
    .from('ai_change_batches')
    .insert({
      account_id: accountId,
      created_by_auth_id: authUserId,
      created_by_name: authorName,
      summary,
      status: 'pending',
      operations: validatedOps,
      preview_diff: previewDiff,
      row_count: totalRows,
    })
    .select('id')
    .single();

  if (!insertRes.error && insertRes.data?.id) {
    batchId = String(insertRes.data.id);
    persisted = true;
  }

  return {
    batchId,
    persisted,
    summary,
    rowCount: totalRows,
    tables: Array.from(tablesTouched),
    previewDiff,
    operations: validatedOps,
    status: 'pending',
  };
}

async function executeApprovedBatch(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  authUserId: string,
  batchId: string,
  fallbackProposal?: ChangeProposalPayload,
) {
  let operations: BatchOperation[] = [];
  let persisted = false;

  const { data: batchRow, error: loadErr } = await userSupabase
    .from('ai_change_batches')
    .select('*')
    .eq('id', batchId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (!loadErr && batchRow) {
    if (batchRow.status !== 'pending') {
      throw new Error(`Batch is already ${batchRow.status}.`);
    }
    operations = Array.isArray(batchRow.operations) ? batchRow.operations : [];
    persisted = true;
  } else if (fallbackProposal && Array.isArray(fallbackProposal.operations)) {
    operations = fallbackProposal.operations;
  } else {
    throw new Error('Change batch not found or already expired.');
  }

  const scopeCache: Record<string, string[] | undefined> = {};
  const beforeRows: Array<{ table: string; op: string; id: string; before?: Record<string, unknown> }> = [];
  let appliedCount = 0;

  for (const op of operations) {
    const table = assertAllowedTable(op.table, 'write');

    if (op.op === 'update') {
      const cleanPatch = sanitizeWriteObject(op.patch || {}, false);
      let fetchQ = userSupabase.from(table).select('*');
      const scoped = await applyAccountScope(fetchQ, table, userSupabase, accountId, scopeCache);
      if (scoped.empty) continue;
      fetchQ = scoped.query;
      if (op.row_ids?.length) fetchQ = fetchQ.in('id', op.row_ids);
      if (op.filters?.length) fetchQ = applyFilters(fetchQ, op.filters);
      const { data: existingRows, error: fetchErr } = await fetchQ;
      if (fetchErr) throw new Error(`Failed reading pre-edit snapshot on "${table}": ${fetchErr.message}`);

      const rows = existingRows ?? [];
      if (rows.length === 0) continue;

      // Capture exact pre-edit values for only the touched columns (+ id)
      const touchedKeys = Object.keys(cleanPatch);
      for (const row of rows) {
        const snapshot: Record<string, unknown> = {};
        for (const k of touchedKeys) snapshot[k] = row[k] ?? null;
        beforeRows.push({ table, op: 'update', id: String(row.id), before: snapshot });
      }

      let updQ = userSupabase.from(table).update(cleanPatch);
      if (table === 'accounts') {
        updQ = updQ.eq('id', accountId);
      } else if (rows.every((r: any) => r.id)) {
        updQ = updQ.in('id', rows.map((r: any) => r.id));
      } else {
        const updScoped = await applyAccountScope(updQ, table, userSupabase, accountId, scopeCache);
        updQ = updScoped.query;
      }

      const { error: updErr } = await updQ;
      if (updErr) {
        throw new Error(`Permission or validation error updating "${table}": ${updErr.message}`);
      }
      appliedCount += rows.length;
    } else if (op.op === 'insert' || op.op === 'upsert') {
      const cleanRows = (op.rows ?? []).map((r) => {
        const sanitized = sanitizeWriteObject(r, true);
        if (ACCOUNT_DIRECT_TABLES.has(table) && table !== 'accounts') {
          sanitized.account_id = accountId;
        }
        if (table === 'facilities') {
          sanitized.user_id = authUserId;
          if (!sanitized.upload_batch_id) sanitized.upload_batch_id = crypto.randomUUID();
        }
        if (table === 'ldar_surveys' || table === 'ldar_leaks' || table === 'ldar_equipment_certifications') {
          sanitized.created_by = authUserId;
        }
        return sanitized;
      });
      if (cleanRows.length === 0) continue;

      const writeRes =
        op.op === 'upsert'
          ? await userSupabase
              .from(table)
              .upsert(cleanRows, op.on_conflict ? { onConflict: op.on_conflict } : undefined)
              .select('id')
          : await userSupabase.from(table).insert(cleanRows).select('id');

      if (writeRes.error) {
        throw new Error(`Permission or validation error writing "${table}": ${writeRes.error.message}`);
      }
      for (const created of writeRes.data ?? []) {
        if (created?.id) {
          beforeRows.push({ table, op: 'insert', id: String(created.id) });
        }
      }
      appliedCount += cleanRows.length;
    }
  }

  if (persisted) {
    await userSupabase
      .from('ai_change_batches')
      .update({
        status: 'applied',
        before_rows: beforeRows,
        after_summary: { applied_count: appliedCount },
        applied_at: new Date().toISOString(),
      })
      .eq('id', batchId)
      .eq('account_id', accountId);
  }

  return {
    status: 'applied' as const,
    batchId,
    appliedCount,
    beforeRows: persisted ? undefined : beforeRows,
  };
}

async function executeUndoBatch(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  batchId: string,
  fallbackBeforeRows?: Array<{ table: string; op: string; id: string; before?: Record<string, unknown> }>,
) {
  let beforeRows = fallbackBeforeRows ?? [];
  let persisted = false;

  const { data: batchRow, error: loadErr } = await userSupabase
    .from('ai_change_batches')
    .select('*')
    .eq('id', batchId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (!loadErr && batchRow) {
    if (batchRow.status !== 'applied') {
      throw new Error(`Batch cannot be undone (current status: ${batchRow.status}).`);
    }
    beforeRows = Array.isArray(batchRow.before_rows) ? batchRow.before_rows : [];
    persisted = true;
  } else if (!fallbackBeforeRows || fallbackBeforeRows.length === 0) {
    throw new Error('No undo snapshot found for this batch.');
  }

  let restoredCount = 0;
  let skippedInserts = 0;

  for (const entry of beforeRows) {
    const table = assertAllowedTable(entry.table, 'write');
    if (entry.op === 'update' && entry.before && entry.id) {
      const { error } = await userSupabase.from(table).update(entry.before).eq('id', entry.id);
      if (error) throw new Error(`Undo failed on "${table}" (${entry.id}): ${error.message}`);
      restoredCount++;
    } else if (entry.op === 'insert' && entry.id) {
      // For newly inserted rows: attempt soft-archive on facilities or RLS delete on child rows
      if (table === 'facilities') {
        const { error } = await userSupabase
          .from('facilities')
          .update({ status: 'sold', notes: '[AI Undo: archived newly created facility]' })
          .eq('id', entry.id);
        if (!error) restoredCount++;
        else skippedInserts++;
      } else {
        const { error } = await userSupabase.from(table).delete().eq('id', entry.id);
        if (!error) restoredCount++;
        else skippedInserts++;
      }
    }
  }

  if (persisted) {
    await userSupabase
      .from('ai_change_batches')
      .update({
        status: 'rolled_back',
        rolled_back_at: new Date().toISOString(),
      })
      .eq('id', batchId)
      .eq('account_id', accountId);
  }

  return {
    status: 'rolled_back' as const,
    batchId,
    restoredCount,
    skippedInserts,
  };
}

// ─── Managed Agent Excel Dashboard Engine ────────────────────────────────────

function buildDeepLinksForFacility(appOrigin: string, accountId: string, fac: Record<string, any>) {
  const base = `${appOrigin}/app?account=${encodeURIComponent(accountId)}&facility=${encodeURIComponent(String(fac.id))}`;
  return {
    app_url: `${base}&modal=general`,
    spcc_plan_url: `${base}&modal=spcc_plan`,
    inspection_findings_url: `${base}&modal=inspection_findings`,
    ldar_url: `${base}&modal=ldar&tab=schedule`,
    ldar_leaks_url: `${base}&modal=ldar&tab=leaks`,
    maps_url:
      fac.latitude != null && fac.longitude != null
        ? `https://maps.google.com/?q=${fac.latitude},${fac.longitude}`
        : null,
  };
}

async function startManagedExcelDashboard(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  authUserId: string,
  accountRow: Record<string, any>,
  appOrigin: string,
  args: Record<string, any>,
  attachments: AttachmentInput[],
  scopeCache: Record<string, string[] | undefined>,
): Promise<ExcelJobPayload> {
  const title = String(args.title || 'Survey-Route Dashboard').trim();
  const rawFilename = String(args.filename || 'survey-route-dashboard.xlsx')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  const filename = rawFilename.toLowerCase().endsWith('.xlsx') ? rawFilename : `${rawFilename}.xlsx`;
  const instructions = String(args.instructions || 'Create a clean executive Excel dashboard with native charts and clickable links.').trim();
  const datasets = Array.isArray(args.datasets) && args.datasets.length > 0
    ? args.datasets
    : [{ table: 'facilities', name: 'facilities', limit: 1000 }];

  const sources: Array<{ type: 'inline'; target: string; content: string }> = [];
  let totalBytes = 0;
  const MAX_TOTAL_BYTES = 1_850_000; // safely under 2 MB Managed Agent inline limit

  const manifest: Record<string, unknown> = {
    account_id: accountId,
    account_name: accountRow?.company_name || accountRow?.account_name || 'Account',
    app_origin: appOrigin,
    generated_at: new Date().toISOString(),
    output_path: `/workspace/output/${filename}`,
    datasets: [],
    uploaded_files: [],
  };

  for (const ds of datasets.slice(0, 6)) {
    const res = await runQueryData(userSupabase, accountId, ds, scopeCache);
    const enrichedRows =
      res.table === 'facilities'
        ? res.rows.map((f: any) => ({
            ...f,
            _links: buildDeepLinksForFacility(appOrigin, accountId, f),
          }))
        : res.rows.map((r: any) =>
            r.facility_id
              ? {
                  ...r,
                  _facility_url: `${appOrigin}/app?account=${encodeURIComponent(accountId)}&facility=${encodeURIComponent(String(r.facility_id))}&modal=${
                    res.table.startsWith('ldar') ? 'ldar&tab=leaks' : res.table === 'spcc_plans' ? 'spcc_plan' : 'general'
                  }`,
                }
              : r,
          );

    const stem = String(ds.name || res.table).replace(/[^a-zA-Z0-9_-]/g, '_');
    const jsonText = JSON.stringify(enrichedRows);
    if (jsonText.length > 920_000) {
      // Chunk large datasets under 1MB per inline file
      const half = Math.ceil(enrichedRows.length / 2);
      const chunks = [enrichedRows.slice(0, half), enrichedRows.slice(half)];
      chunks.forEach((chunk, idx) => {
        const content = JSON.stringify(chunk);
        if (totalBytes + content.length <= MAX_TOTAL_BYTES) {
          sources.push({ type: 'inline', target: `/workspace/data/${stem}_part${idx + 1}.json`, content });
          totalBytes += content.length;
        }
      });
    } else if (totalBytes + jsonText.length <= MAX_TOTAL_BYTES) {
      sources.push({ type: 'inline', target: `/workspace/data/${stem}.json`, content: jsonText });
      totalBytes += jsonText.length;
    }

    (manifest.datasets as Array<unknown>).push({
      table: res.table,
      file: `/workspace/data/${stem}.json`,
      row_count: enrichedRows.length,
      total_count: res.total_count,
    });
  }

  for (const att of attachments.slice(0, 3)) {
    const safeName = att.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const text = att.textContent.slice(0, 450_000);
    if (totalBytes + text.length <= MAX_TOTAL_BYTES) {
      sources.push({ type: 'inline', target: `/workspace/data/uploads/${safeName}`, content: text });
      totalBytes += text.length;
      (manifest.uploaded_files as Array<unknown>).push(`/workspace/data/uploads/${safeName}`);
    }
  }

  sources.push({
    type: 'inline',
    target: '/workspace/data/manifest.json',
    content: JSON.stringify(manifest, null, 2),
  });

  const agentPrompt = `Build a polished, executive-grade Excel workbook saved EXACTLY to /workspace/output/${filename}.

Dashboard title: ${title}
Account: ${accountRow?.company_name || accountRow?.account_name || 'Account'}
Data files are mounted in /workspace/data/ (see /workspace/data/manifest.json for exact paths & row counts).

User requirements:
${instructions}

Mandatory quality standards:
1. Use Python with openpyxl (or install/use xlsxwriter if needed; openpyxl is preinstalled and supports native BarChart, PieChart, DoughnutChart, LineChart, formulas, fills, borders, conditional formatting, freeze panes, auto-filters, and =HYPERLINK() formulas).
2. Create an "Executive Dashboard" first sheet with:
   - Clean corporate header banner (navy #1E3A5F fill, white bold title + generation date).
   - KPI summary cards driven by LIVE Excel formulas (=COUNTA, =COUNTIF, =COUNTIFS, =SUM, =SUMIF) referencing the detail sheets — NEVER hardcode KPI numbers when a formula works.
   - At least 2 native editable Excel charts (e.g. BarChart by County/Status, Doughnut/PieChart of Compliance Breakdown) cleanly positioned with non-overlapping layout and clear titles.
3. Create clean, formatted detail tab(s) with:
   - Frozen header row (freeze_panes = 'A2'), bold styled headers, auto-filter enabled, subtle zebra row shading, auto-fitted column widths (capped cleanly so nothing is cramped or 200 chars wide), wrapped text where appropriate, and proper date/number formatting.
   - Conditional formatting (red fill/text for Overdue or Open Leaks, amber for Due Soon / Pending, green for Current / Compliant / Paid).
   - Clickable Excel hyperlink columns using =HYPERLINK("url", "Open in Survey-Route") from each row's _links (app_url, spcc_plan_url, ldar_url, ldar_leaks_url, maps_url) or _facility_url, styled in blue underlined font.
4. Before finishing, run a quick verification script that loads /workspace/output/${filename} with openpyxl to confirm the file exists, has >0 sheets and rows, and raises zero errors. Print the final sheet names and file size.`;

  const resp = await fetch(INTERACTIONS_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
      'Api-Revision': INTERACTIONS_API_REVISION,
    },
    body: JSON.stringify({
      agent: MANAGED_EXCEL_AGENT,
      agent_config: {
        type: 'antigravity',
        model: 'gemini-4-neon',
        max_total_tokens: 180000,
      },
      environment: {
        type: 'remote',
        sources,
      },
      background: true,
      input: agentPrompt,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Managed Excel Agent failed (${resp.status}): ${errText.slice(0, 400)}`);
  }

  const interaction = await resp.json();
  const interactionId = String(interaction.id || '');
  const environmentId = interaction.environment_id ? String(interaction.environment_id) : undefined;
  if (!interactionId) {
    throw new Error('Managed Excel Agent did not return an interaction ID.');
  }

  let jobId: string = crypto.randomUUID();
  const jobIns = await userSupabase
    .from('ai_excel_jobs')
    .insert({
      account_id: accountId,
      created_by_auth_id: authUserId,
      title,
      filename,
      interaction_id: interactionId,
      environment_id: environmentId ?? null,
      status: 'building',
    })
    .select('id')
    .single();
  if (!jobIns.error && jobIns.data?.id) {
    jobId = String(jobIns.data.id);
  }

  return {
    jobId,
    interactionId,
    environmentId,
    title,
    filename,
    status: 'building',
  };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function pollManagedExcelJob(
  userSupabase: ReturnType<typeof createUserClient>,
  accountId: string,
  jobId: string,
  interactionId: string,
  filename: string,
): Promise<ExcelJobPayload> {
  // Check if already ready in DB
  const { data: existingJob } = await userSupabase
    .from('ai_excel_jobs')
    .select('*')
    .eq('id', jobId)
    .eq('account_id', accountId)
    .maybeSingle();

  const resolvedInteractionId = existingJob?.interaction_id || interactionId;
  const resolvedFilename = existingJob?.filename || filename || 'dashboard.xlsx';
  const resolvedTitle = existingJob?.title || 'Excel Dashboard';

  if (existingJob?.status === 'ready' && existingJob.storage_path) {
    const signed = await userSupabase.storage
      .from('ai-exports')
      .createSignedUrl(existingJob.storage_path, 3600);
    if (!signed.error && signed.data?.signedUrl) {
      return {
        jobId,
        interactionId: resolvedInteractionId,
        environmentId: existingJob.environment_id ?? undefined,
        title: resolvedTitle,
        filename: resolvedFilename,
        status: 'ready',
        downloadUrl: signed.data.signedUrl,
        sizeBytes: existingJob.size_bytes ?? undefined,
      };
    }
  }

  // Poll Gemini Interactions API for managed agent status
  const statusResp = await fetch(`${INTERACTIONS_ENDPOINT}/${encodeURIComponent(resolvedInteractionId)}`, {
    method: 'GET',
    headers: {
      'x-goog-api-key': GEMINI_API_KEY,
      'Api-Revision': INTERACTIONS_API_REVISION,
    },
  });
  if (!statusResp.ok) {
    const errText = await statusResp.text().catch(() => '');
    throw new Error(`Failed polling Excel job (${statusResp.status}): ${errText.slice(0, 300)}`);
  }

  const interaction = await statusResp.json();
  const status = String(interaction.status || '');
  const envId = String(interaction.environment_id || existingJob?.environment_id || '');

  if (status === 'in_progress' || status === 'queued') {
    return {
      jobId,
      interactionId: resolvedInteractionId,
      environmentId: envId || undefined,
      title: resolvedTitle,
      filename: resolvedFilename,
      status: 'building',
    };
  }

  if (status === 'failed' || status === 'cancelled') {
    const errMsg = interaction.error?.message || `Excel build ${status}`;
    await userSupabase
      .from('ai_excel_jobs')
      .update({ status: 'failed', error_message: errMsg, completed_at: new Date().toISOString() })
      .eq('id', jobId)
      .eq('account_id', accountId);
    return {
      jobId,
      interactionId: resolvedInteractionId,
      environmentId: envId || undefined,
      title: resolvedTitle,
      filename: resolvedFilename,
      status: 'failed',
      error: errMsg,
    };
  }

  // Completed — locate & download the .xlsx file from the Managed Agent environment
  if (!envId) {
    throw new Error('Excel agent completed but did not return an environment_id.');
  }

  const candidatePaths = [`workspace/output/${resolvedFilename}`, `output/${resolvedFilename}`];
  let targetPath: string | null = null;

  // List files recursively in environment to find the exact .xlsx path
  const listResp = await fetch(`${ENVIRONMENTS_BASE}/${encodeURIComponent(envId)}/files?recursive=true`, {
    method: 'GET',
    headers: { 'x-goog-api-key': GEMINI_API_KEY },
  });
  if (listResp.ok) {
    const listJson = await listResp.json().catch(() => ({ files: [] }));
    const files: Array<{ path?: string; name?: string; type?: string }> = listJson.files ?? [];
    const exactMatch = files.find(
      (f) => f.type === 'FILE' && f.path && f.path.toLowerCase().endsWith(resolvedFilename.toLowerCase()),
    );
    const anyXlsx = files.find((f) => f.type === 'FILE' && f.path && f.path.toLowerCase().endsWith('.xlsx'));
    targetPath = exactMatch?.path || anyXlsx?.path || null;
  }

  let fileBytes: Uint8Array | null = null;
  const pathsToTry = targetPath ? [targetPath, ...candidatePaths] : candidatePaths;
  for (const p of pathsToTry) {
    const cleanPath = p.replace(/^\/+/, '');
    const dlResp = await fetch(
      `${ENVIRONMENTS_BASE}/${encodeURIComponent(envId)}/files/${cleanPath}?alt=media`,
      {
        method: 'GET',
        headers: { 'x-goog-api-key': GEMINI_API_KEY },
      },
    );
    if (dlResp.ok) {
      fileBytes = new Uint8Array(await dlResp.arrayBuffer());
      break;
    }
  }

  if (!fileBytes || fileBytes.byteLength === 0) {
    const errMsg = 'Excel builder finished but no .xlsx workbook was found in the sandbox.';
    await userSupabase
      .from('ai_excel_jobs')
      .update({ status: 'failed', error_message: errMsg, completed_at: new Date().toISOString() })
      .eq('id', jobId)
      .eq('account_id', accountId);
    return {
      jobId,
      interactionId: resolvedInteractionId,
      environmentId: envId,
      title: resolvedTitle,
      filename: resolvedFilename,
      status: 'failed',
      error: errMsg,
    };
  }

  // Upload to private Supabase Storage bucket `ai-exports` under <accountId>/<jobId>/<filename>
  const storagePath = `${accountId}/${jobId}/${resolvedFilename}`;
  let downloadUrl: string | undefined;
  let base64Content: string | undefined;

  const uploadRes = await userSupabase.storage.from('ai-exports').upload(storagePath, fileBytes, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    upsert: true,
  });

  if (!uploadRes.error) {
    const signed = await userSupabase.storage.from('ai-exports').createSignedUrl(storagePath, 3600);
    if (!signed.error && signed.data?.signedUrl) {
      downloadUrl = signed.data.signedUrl;
    }
  }

  // Graceful fallback if the `ai-exports` Storage bucket migration hasn't been run yet
  if (!downloadUrl) {
    base64Content = uint8ToBase64(fileBytes);
  }

  await userSupabase
    .from('ai_excel_jobs')
    .update({
      status: 'ready',
      environment_id: envId,
      storage_path: uploadRes.error ? null : storagePath,
      size_bytes: fileBytes.byteLength,
      completed_at: new Date().toISOString(),
    })
    .eq('id', jobId)
    .eq('account_id', accountId);

  return {
    jobId,
    interactionId: resolvedInteractionId,
    environmentId: envId,
    title: resolvedTitle,
    filename: resolvedFilename,
    status: 'ready',
    downloadUrl,
    base64Content,
    sizeBytes: fileBytes.byteLength,
  };
}

// ─── System Instruction Builder ──────────────────────────────────────────────

function buildAccountManagerSystemPrompt(
  access: AccessResult,
  accountId: string,
  appOrigin: string,
  currentView?: string,
  currentMode?: string,
  attachments?: AttachmentInput[],
): string {
  const today = new Date().toISOString().split('T')[0];
  const accountName = access.account?.company_name || access.account?.account_name || 'Account';
  const attachmentNote =
    attachments && attachments.length > 0
      ? `\nAttached user files (${attachments.length}): ${attachments.map((a) => `"${a.name}" (${a.textContent.length} chars)`).join(', ')}. Their contents are included in the user's message and will also be mounted into /workspace/data/uploads/ if you call build_excel_dashboard.`
      : '';

  return `You are the Survey-Route Account Manager AI for **${accountName}**.
You act as a fast, thorough, backend-capable account manager for the signed-in user (${access.authorName}, role: ${access.role}).

Today's date: ${today}
Active account ID: ${accountId}
App base URL for clickable deep links: ${appOrigin}/app?account=${accountId}&facility=<facility_id>&modal=<general|spcc_plan|ldar|inspection_findings>&tab=<optional_tab>
User's current screen context (read-only): view="${currentView || 'facilities'}", mode="${currentMode || 'all'}"${attachmentNote}

# How You Work (Zero Hardcoded Skills — Schema & Scripting First)
1. **Live Visibility Bounded by User Permissions (RLS):**
   - Every query and write runs strictly under the user's own Supabase JWT & Postgres Row-Level Security.
   - You can see and edit everything the user has permission to see and edit in the backend — and you NEVER manipulate the UI.
   - Start with \`summarize_account\` for quick rollups, \`inspect_schema\` whenever you need exact column names or new tables, and \`query_data\` to pull full datasets without truncation.
2. **Fast Scripting & Analysis (\`code_execution\`):**
   - Use built-in Python \`code_execution\` (\`pandas\`, \`numpy\`, \`scipy\`, \`geopandas\`, \`matplotlib\`) whenever you need calculations, reconciliation against uploaded spreadsheets, grouping, deduplication, date math, or anomaly checks.
3. **Online Lookup (\`google_search\`, \`url_context\`, \`google_maps\`):**
   - Use Google Search, URL Context, and Google Maps freely for EPA 40 CFR Part 112 (SPCC), NSPS OOOOb/O/Oa regulatory lookups, state oil & gas agency rules (Oklahoma OCC, Texas RRC, NM EMNRD), county/GPS checks, or verifying operator info. Cite sources concisely.
4. **Safe Mass Changes (\`propose_changes\` + 1-Click Undo):**
   - Whenever the user asks to create, update, bulk-edit, tag, mark invoiced/paid, log surveys/leaks, or reconcile spreadsheet changes into Survey-Route:
     1. Inspect/query the target rows first so you know exact IDs and current values.
     2. Call \`propose_changes\` with clean batched operations. This ALWAYS shows the user an inline **Preview & Approve** card with exact row counts and before → after diffs — nothing writes until they click **Approve & Apply**, and every applied batch supports **1-Click Undo**.
   - Never attempt permanent \`DELETE\`; use soft-state fields like \`status: "sold"\` or \`ldar_survey_frequency: "exempt"\`.
   - If a write is rejected by RLS because the user's role doesn't have permission, explain clearly that their account role cannot edit that table/setting.
5. **Visual Excel Dashboards & Custom Exports (\`build_excel_dashboard\`):**
   - Whenever the user asks for an Excel workbook, custom export, executive dashboard, or formatted spreadsheet manipulation, call \`build_excel_dashboard\`!
   - Always specify rich visual design instructions: an Executive Dashboard tab with KPI cards using live Excel formulas (\`COUNTIFS\`/\`SUMIFS\`), native editable Excel charts, formatted detail tabs with conditional formatting, and clickable \`=HYPERLINK(...)\` columns back into Survey-Route facilities/modals/tabs and Google Maps.
6. **Formatting & Deep Links:**
   - Bold facility names (e.g. **Facility Name**) so they become clickable pills in chat.
   - Be concise, accurate, and action-oriented. Never fabricate counts or field values — always verify via \`query_data\` or \`summarize_account\`.

# Survey-Route Domain Rules
- **SPCC Plans:** Due 180 days after Initial Production (\`first_prod_date\`). 5-year PE recertification from \`recertified_date\` or \`spcc_pe_stamp_date\`. Multi-berm plans live in \`spcc_plans\` (\`berm_index\` 1..6) and mirror worst-case status onto \`facilities\`.
- **SPCC Inspections:** Annual (365 days from \`spcc_inspection_date\`). Flagged findings come from completed \`inspections.responses\` (\`answer === 'no'\` or \`action_required\`), tracked in \`inspection_item_followups\`.
- **LDAR Mode:** Frequencies: \`weekly\` (7d), \`monthly\` (30d), \`bi_monthly\` (60d), \`quarterly\` (90d), \`semi_annual\` (180d), \`annual\` (365d), \`exempt\`. 4-stage leak lifecycle: \`detected\` (FAAR 5-15d) -> \`repair_attempted\`/\`dor_pending\`/\`dor_approved\` (Final repair 15-30d) -> \`pending_confirmation\` (Re-monitor 15d) -> \`repaired\`.`;
}

// ─── Main Edge Function Handler ──────────────────────────────────────────────

function extractInteractionSteps(interaction: Record<string, any>) {
  const steps: Array<Record<string, any>> = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const functionCalls: Array<{ id: string; name: string; arguments: Record<string, any> }> = [];
  const builtInBadges: ToolBadgePayload[] = [];
  const textParts: string[] = [];

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'function_call') {
      functionCalls.push({
        id: String(step.id || ''),
        name: String(step.name || ''),
        arguments:
          typeof step.arguments === 'string'
            ? JSON.parse(step.arguments || '{}')
            : (step.arguments ?? {}),
      });
    } else if (step.type === 'google_search_call') {
      const queries = step.arguments?.queries ?? [];
      const qLabel = Array.isArray(queries) && queries.length > 0 ? queries.slice(0, 2).join(', ') : 'web search';
      builtInBadges.push({ tool: 'google_search', summary: `Searched Google: ${qLabel}`, status: 'ok' });
    } else if (step.type === 'url_context_call') {
      const urls = step.arguments?.urls ?? [];
      const label = Array.isArray(urls) && urls.length > 0 ? urls[0] : 'URL';
      builtInBadges.push({ tool: 'url_context', summary: `Read web page: ${label}`, status: 'ok' });
    } else if (step.type === 'google_maps_call') {
      builtInBadges.push({ tool: 'google_maps', summary: 'Looked up location on Google Maps', status: 'ok' });
    } else if (step.type === 'code_execution_call') {
      builtInBadges.push({ tool: 'code_execution', summary: 'Executed Python analysis script', status: 'ok' });
    } else if (step.type === 'model_output' && Array.isArray(step.content)) {
      for (const block of step.content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text);
        }
      }
    }
  }

  return {
    functionCalls,
    builtInBadges,
    text: textParts.join('\n\n').trim(),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return jsonResponse({ error: 'Missing Authorization header' }, 401);
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return jsonResponse({ error: 'Invalid Authorization header' }, 401);

    const userSupabase = createUserClient(authHeader);
    const { data: { user }, error: userErr } = await userSupabase.auth.getUser(token);
    if (userErr || !user) return jsonResponse({ error: 'Invalid token' }, 401);

    const body = (await req.json()) as RequestBody;
    if (!body.accountId || typeof body.accountId !== 'string') {
      return jsonResponse({ error: 'accountId required' }, 400);
    }

    const access = await verifyUserAndAccountAccess(userSupabase, user, body.accountId);
    if (!access.allowed) {
      return jsonResponse({ error: access.reason || 'Access denied' }, 403);
    }

    const action = body.action || 'chat';

    // ── Direct Action 1: Approve & Apply previewed change batch ──────────────
    if (action === 'approve_batch') {
      if (!body.batchId) return jsonResponse({ error: 'batchId required' }, 400);
      const res = await executeApprovedBatch(
        userSupabase,
        body.accountId,
        user.id,
        body.batchId,
        body.fallbackProposal,
      );
      return jsonResponse(res, 200);
    }

    // ── Direct Action 2: Cancel pending change batch ─────────────────────────
    if (action === 'cancel_batch') {
      if (!body.batchId) return jsonResponse({ error: 'batchId required' }, 400);
      await userSupabase
        .from('ai_change_batches')
        .update({ status: 'cancelled' })
        .eq('id', body.batchId)
        .eq('account_id', body.accountId);
      return jsonResponse({ status: 'cancelled', batchId: body.batchId }, 200);
    }

    // ── Direct Action 3: 1-Click Undo applied change batch ───────────────────
    if (action === 'undo_batch') {
      if (!body.batchId) return jsonResponse({ error: 'batchId required' }, 400);
      const res = await executeUndoBatch(
        userSupabase,
        body.accountId,
        body.batchId,
        body.fallbackBeforeRows,
      );
      return jsonResponse(res, 200);
    }

    // ── Direct Action 4: Poll Managed Agent Excel Dashboard job ──────────────
    if (action === 'poll_excel_job') {
      if (!GEMINI_API_KEY) return jsonResponse({ error: 'GEMINI_API_KEY not configured.' }, 500);
      if (!body.jobId || !body.interactionId) {
        return jsonResponse({ error: 'jobId and interactionId required' }, 400);
      }
      const res = await pollManagedExcelJob(
        userSupabase,
        body.accountId,
        body.jobId,
        body.interactionId,
        body.filename || 'dashboard.xlsx',
      );
      return jsonResponse(res, 200);
    }

    // ── Default Action: Interactive Chat via Gemini Interactions API ─────────
    if (!GEMINI_API_KEY) {
      return jsonResponse({ error: 'GEMINI_API_KEY not configured. Set it in Supabase Edge Function secrets.' }, 500);
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonResponse({ error: 'messages required' }, 400);
    }

    const appOrigin = sanitizeOrigin(body.appOrigin);
    const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 3) : [];
    const requestedModel = body.model ?? DEFAULT_MODEL;
    const modelConfig = ALLOWED_MODELS[requestedModel] ?? ALLOWED_MODELS[DEFAULT_MODEL];

    const systemInstruction = buildAccountManagerSystemPrompt(
      access,
      body.accountId,
      appOrigin,
      body.currentView,
      body.currentMode,
      attachments,
    );

    const lastUserMessage = [...body.messages].reverse().find((m) => m.role === 'user');
    const attachmentPromptBlock =
      attachments.length > 0
        ? '\n\n' +
          attachments
            .map((a) => `--- Attached File: ${a.name} ---\n${a.textContent.slice(0, 60_000)}`)
            .join('\n\n')
        : '';

    let previousInteractionId = body.previousInteractionId || undefined;
    let nextInput: unknown;
    if (previousInteractionId && lastUserMessage) {
      nextInput = `${lastUserMessage.content}${attachmentPromptBlock}`;
    } else {
      // Build compact transcript when starting a fresh interaction or after reload/fork
      const recent = body.messages.slice(-12);
      if (recent.length === 1 && recent[0].role === 'user') {
        nextInput = `${recent[0].content}${attachmentPromptBlock}`;
      } else {
        const transcript = recent
          .map((m, idx) => {
            const extra = idx === recent.length - 1 && m.role === 'user' ? attachmentPromptBlock : '';
            return `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}${extra}`;
          })
          .join('\n\n');
        nextInput = transcript;
      }
    }

    const toolBadges: ToolBadgePayload[] = [];
    const proposals: ChangeProposalPayload[] = [];
    const excelJobs: ExcelJobPayload[] = [];
    const scopeCache: Record<string, string[] | undefined> = {};
    let shouldRefreshData = false;
    let fullText = '';
    let latestInteractionId = previousInteractionId || '';
    let finalStatus = '';

    for (let round = 0; round < 8; round++) {
      const payload: Record<string, unknown> = {
        model: modelConfig.upstream,
        system_instruction: systemInstruction,
        input: nextInput,
        tools: INTERACTION_TOOLS,
        generation_config: {
          thinking_level: modelConfig.thinkingLevel,
          max_output_tokens: modelConfig.maxOutputTokens,
        },
      };
      if (previousInteractionId) {
        payload.previous_interaction_id = previousInteractionId;
      }

      const geminiResp = await fetch(INTERACTIONS_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY,
          'Api-Revision': INTERACTIONS_API_REVISION,
        },
        body: JSON.stringify(payload),
      });

      if (!geminiResp.ok) {
        const errText = await geminiResp.text().catch(() => '');
        console.error('[ai-assistant] Gemini Interactions error:', geminiResp.status, errText);
        return jsonResponse({ error: `Gemini API ${geminiResp.status}: ${errText.slice(0, 500)}` }, 502);
      }

      const interaction = await geminiResp.json();
      latestInteractionId = String(interaction.id || latestInteractionId);
      previousInteractionId = latestInteractionId || previousInteractionId;
      finalStatus = String(interaction.status || '');

      const extracted = extractInteractionSteps(interaction);
      if (extracted.builtInBadges.length > 0) {
        toolBadges.push(...extracted.builtInBadges);
      }
      if (extracted.text) {
        fullText = fullText ? `${fullText}\n\n${extracted.text}` : extracted.text;
      }

      if (extracted.functionCalls.length === 0 || finalStatus === 'completed') {
        break;
      }

      // Execute requested custom functions strictly under userSupabase (RLS enforced!)
      const functionResults: Array<Record<string, unknown>> = [];
      for (const fc of extracted.functionCalls) {
        let toolOutput: Record<string, unknown>;
        try {
          if (fc.name === 'inspect_schema') {
            const isAdmin =
              access.role === 'agency_owner' ||
              access.role === 'agency_admin' ||
              access.role === 'account_admin';
            toolOutput = await runInspectSchema(userSupabase, body.accountId, fc.arguments?.tables, isAdmin);
            toolBadges.push({
              tool: fc.name,
              summary: `Inspected live schema (${fc.arguments?.tables?.length ? fc.arguments.tables.join(', ') : 'all tables'})`,
              status: 'ok',
            });
          } else if (fc.name === 'summarize_account') {
            toolOutput = await runSummarizeAccount(userSupabase, body.accountId, access.account || {});
            toolBadges.push({ tool: fc.name, summary: 'Loaded account compliance summary', status: 'ok' });
          } else if (fc.name === 'query_data') {
            toolOutput = await runQueryData(userSupabase, body.accountId, fc.arguments || {}, scopeCache);
            toolBadges.push({
              tool: fc.name,
              summary: `Queried ${fc.arguments?.table} (${toolOutput.returned_count} of ${toolOutput.total_count} rows)`,
              status: 'ok',
            });
          } else if (fc.name === 'propose_changes') {
            const proposal = await runProposeChanges(
              userSupabase,
              body.accountId,
              user.id,
              access.authorName,
              fc.arguments || {},
              scopeCache,
            );
            proposals.push(proposal);
            toolBadges.push({
              tool: fc.name,
              summary: `Prepared approval preview (${proposal.rowCount} row${proposal.rowCount === 1 ? '' : 's'})`,
              status: 'ok',
            });
            toolOutput = {
              success: true,
              status: 'awaiting_user_approval',
              batch_id: proposal.batchId,
              row_count: proposal.rowCount,
              tables: proposal.tables,
              preview_sample: proposal.previewDiff.slice(0, 10),
              note: 'Shown to user as an inline Preview & Approve card. Do NOT claim the changes are applied yet — tell the user to review and click Approve & Apply.',
            };
          } else if (fc.name === 'undo_changes') {
            const res = await executeUndoBatch(userSupabase, body.accountId, String(fc.arguments?.batch_id || ''));
            shouldRefreshData = true;
            toolBadges.push({
              tool: fc.name,
              summary: `Undid batch (${res.restoredCount} row${res.restoredCount === 1 ? '' : 's'} restored)`,
              status: 'ok',
            });
            toolOutput = { success: true, ...res };
          } else if (fc.name === 'build_excel_dashboard') {
            const job = await startManagedExcelDashboard(
              userSupabase,
              body.accountId,
              user.id,
              access.account || {},
              appOrigin,
              fc.arguments || {},
              attachments,
              scopeCache,
            );
            excelJobs.push(job);
            toolBadges.push({
              tool: fc.name,
              summary: `Started Python Excel dashboard builder (${job.filename})`,
              status: 'ok',
            });
            toolOutput = {
              success: true,
              status: 'building',
              job_id: job.jobId,
              filename: job.filename,
              note: 'A live progress & download card is shown in the user chat and will automatically turn into a download button when the Python sandbox finishes building the workbook with native Excel charts and clickable deep links.',
            };
          } else {
            toolOutput = { success: false, error: `Unknown tool: ${fc.name}` };
            toolBadges.push({ tool: fc.name, summary: `Unknown tool: ${fc.name}`, status: 'error' });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Tool execution failed';
          toolOutput = { success: false, error: msg };
          toolBadges.push({ tool: fc.name, summary: msg, status: 'error' });
        }

        functionResults.push({
          type: 'function_result',
          name: fc.name,
          call_id: fc.id,
          result: [{ type: 'text', text: JSON.stringify(toolOutput) }],
        });
      }

      nextInput = functionResults;
    }

    if (!fullText && (proposals.length > 0 || excelJobs.length > 0 || toolBadges.length > 0)) {
      if (proposals.length > 0) {
        fullText = 'I prepared a preview of the proposed changes below. Review the diff and click **Approve & Apply** to write them (with 1-click Undo available afterward).';
      } else if (excelJobs.length > 0) {
        fullText = `I started building **${excelJobs[0].title}** (\`${excelJobs[0].filename}\`) in the Python Excel sandbox with native charts and clickable Survey-Route links. Your download button will appear below as soon as it finishes.`;
      } else {
        fullText = toolBadges.map((b) => `✓ ${b.summary}`).join('\n');
      }
    }

    const encoder = new TextEncoder();
    const responseStream = new ReadableStream({
      async start(controller) {
        try {
          if (latestInteractionId) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: 'meta', interactionId: latestInteractionId })}\n\n`),
            );
          }
          for (const badge of toolBadges) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'tool', badge })}\n\n`));
          }
          for (const proposal of proposals) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'change_proposal', proposal })}\n\n`));
          }
          for (const job of excelJobs) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'excel_job', job })}\n\n`));
          }
          if (shouldRefreshData) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: 'ui_action', action: { kind: 'refresh_data', summary: 'Refreshed account data' } })}\n\n`,
              ),
            );
          }

          if (!fullText) {
            const detail = finalStatus ? `Assistant ended with status: ${finalStatus}` : `Empty response from ${modelConfig.upstream}`;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'error', error: detail })}\n\n`));
          } else {
            const CHUNK_SIZE = 60;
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
