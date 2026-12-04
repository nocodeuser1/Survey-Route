/**
 * Survey-Route Account Manager AI — Universal Capabilities, Types & Contracts
 *
 * Schema-driven, RLS-enforced Account Manager architecture:
 *  - Zero hardcoded per-feature skills: uses 6 universal backend primitives
 *    (`inspect_schema`, `summarize_account`, `query_data`, `propose_changes`,
 *    `undo_changes`, `build_excel_dashboard`) plus 4 native Gemini built-in
 *    tools (`google_search`, `url_context`, `google_maps`, `code_execution`).
 *  - Every database read & write executes under the caller's own Supabase JWT,
 *    so Postgres RLS strictly bounds visibility and editability to what the
 *    user can see and edit in the app — with no UI manipulation.
 *  - Every write batch surfaces an inline Preview & Approve card with field-level
 *    before -> after diffs, and every applied batch supports 1-click Undo.
 *  - Custom visual Excel dashboards run via Gemini Managed Agent
 *    (`antigravity-preview-09-2026` + `gemini-4-neon`) in Python (`openpyxl` /
 *    `xlsxwriter` / `pandas`) with native editable charts, live formulas, and
 *    clickable deep links back into Survey-Route.
 */

export type SettingsTabId =
  | 'route-planning'
  | 'navigation'
  | 'survey-types'
  | 'spcc-extraction'
  | 'report-display'
  | 'site-visit-checklist'
  | 'management-signature'
  | 'notifications'
  | 'account'
  | 'team'
  | 'security';

export type AIUIAction =
  | {
      kind: 'navigate_view';
      view: 'facilities' | 'route-planning' | 'survey' | 'settings';
      mode?: 'all' | 'spcc_plan' | 'spcc_inspection' | 'ldar';
      settingsTab?: SettingsTabId;
      label: string;
    }
  | {
      kind: 'open_facility';
      facilityId: string;
      facilityName: string;
      modal: 'general' | 'spcc_plan' | 'ldar' | 'inspection_findings';
      tab?: string;
      label: string;
    }
  | {
      kind: 'open_hub';
      hub: 'ldar_overview' | 'ldar_reports' | 'spcc_overview' | 'inspections_overview';
      tab?: 'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications';
      label: string;
    }
  | {
      kind: 'filter_facilities_table';
      mode?: 'all' | 'spcc_plan' | 'spcc_inspection' | 'ldar';
      searchQuery?: string;
      quickFilter?: string;
      invoiceView?: boolean;
      invoiceFilter?: 'all' | 'awaiting' | 'unpaid' | 'paid';
      selectFacilityIds?: string[];
      openBulkLdarModal?: boolean;
      label: string;
    }
  | {
      kind: 'build_route';
      facilityIds: string[];
      mode: 'all' | 'spcc_plan' | 'spcc_inspection' | 'ldar';
      label: string;
    }
  | {
      kind: 'load_saved_route';
      routeId: string;
      routeName: string;
      label: string;
    }
  | {
      kind: 'modify_current_route';
      operation: 'add_stops' | 'move_stops_to_day';
      facilityIds: string[];
      toDay?: number;
      label: string;
    }
  | {
      kind: 'reset_route_status';
      scope: 'spcc_inspection' | 'spcc_plan' | 'ldar' | 'all';
      label: string;
    }
  | {
      kind: 'switch_account';
      accountId: string;
      accountName: string;
      label: string;
    }
  | {
      kind: 'show_on_map';
      latitude: number;
      longitude: number;
      facilityName: string;
      label: string;
    }
  | {
      kind: 'refresh_data';
      summary: string;
    };

export interface AIToolExecutionBadge {
  tool: string;
  summary: string;
  status: 'ok' | 'error';
}

export interface AIDiffSampleRow {
  table: string;
  op: 'insert' | 'update' | 'upsert';
  rowId?: string;
  label: string;
  changes: Array<{ field: string; before: unknown; after: unknown }>;
}

export interface AIChangeProposal {
  batchId: string;
  persisted: boolean;
  summary: string;
  rowCount: number;
  tables: string[];
  previewDiff: AIDiffSampleRow[];
  operations: Array<Record<string, unknown>>;
  status: 'pending' | 'applied' | 'cancelled' | 'rolled_back';
  appliedCount?: number;
  restoredCount?: number;
  fallbackBeforeRows?: Array<{ table: string; op: string; id: string; before?: Record<string, unknown> }>;
  error?: string;
}

export interface AIExcelJob {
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

export interface AIAttachment {
  name: string;
  mimeType: string;
  textContent: string;
}

export interface AISkillCategory {
  id: string;
  title: string;
  tools: string[];
  description: string;
  examples: string[];
}

export interface PageGuide {
  view: 'facilities' | 'route-planning' | 'survey' | 'settings';
  title: string;
  purpose: string;
  controls: { label: string; what: string }[];
}

/**
 * Canonical Registry of the 6 Universal Account Manager Tools
 * (checked by tests/aiTeammateParity.test.mjs).
 */
export const AI_TEAMMATE_TOOL_NAMES = [
  'inspect_schema',
  'summarize_account',
  'query_data',
  'propose_changes',
  'undo_changes',
  'build_excel_dashboard',
] as const;

export const AI_BUILTIN_TOOL_TYPES = [
  'google_search',
  'url_context',
  'google_maps',
  'code_execution',
] as const;

export const SURVEY_ROUTE_AI_SKILLS: readonly AISkillCategory[] = [
  {
    id: 'schema_mass_edits',
    title: 'Backend Visibility & Mass Edits (Preview + 1-Click Undo)',
    tools: ['inspect_schema', 'summarize_account', 'query_data', 'propose_changes', 'undo_changes'],
    description:
      'Automatically discovers every table and column visible to your role, queries 100% of your account without snapshot limits, and prepares fast bulk updates with an inline Preview & Approve diff card and 1-click Undo.',
    examples: [
      'Give me a full compliance & invoicing summary across SPCC Plans, Inspections, and LDAR.',
      'Set all active facilities in Grady County to Quarterly OGI under EPA NSPS OOOOb.',
      'Mark all completed SPCC inspections from this month as invoiced.',
      'Find any active facilities missing GPS coordinates, county, or state code.',
    ],
  },
  {
    id: 'excel_dashboards',
    title: 'Visual Excel Dashboards & Custom Exports',
    tools: ['build_excel_dashboard', 'query_data'],
    description:
      'Runs a Python openpyxl/xlsxwriter agent (Gemini 4 Neon) to generate custom multi-tab Excel dashboards with native editable charts, live Excel formulas (COUNTIFS/SUMIFS), conditional formatting, and clickable deep links straight back into Survey-Route.',
    examples: [
      'Build an executive Excel compliance dashboard with KPI cards, county bar chart, LDAR status breakdown, and clickable links to every facility.',
      'Export an overdue SPCC & LDAR action workbook grouped by county with red/amber/green status formatting and direct Survey-Route links.',
      'Build an invoicing reconciliation Excel workbook separating Plans, Inspections, and LDAR awaiting invoice or payment.',
    ],
  },
  {
    id: 'python_scripting',
    title: 'Python Scripting & Spreadsheet Reconciliation',
    tools: ['code_execution', 'query_data', 'propose_changes'],
    description:
      'Attach an operator CSV or Excel sheet and let the AI run Python pandas scripts to fuzzy-match sites, spot discrepancies, calculate emissions/due dates, propose bulk updates, or export a cleaned workbook.',
    examples: [
      'Compare this uploaded spreadsheet against our facilities and list every pad with a different county, IP date, or status.',
      'Group all overdue LDAR facilities by geographic cluster and estimate how many days of fieldwork they will take.',
      'Calculate our 5-year SPCC recertification workload by quarter for the next 24 months.',
    ],
  },
  {
    id: 'online_lookup',
    title: 'Online Regulatory & Location Lookup',
    tools: ['google_search', 'url_context', 'google_maps'],
    description:
      'Searches live web sources and Google Maps for EPA 40 CFR Part 112 (SPCC), NSPS OOOOb/O/Oa compliance deadlines, state agency rules (OCC, RRC, EMNRD), and address/county verification.',
    examples: [
      'Check the current EPA NSPS OOOOb quarterly OGI repair & resurvey deadlines and flag any open leaks approaching them.',
      'Verify which Oklahoma county each of our facilities missing a county falls in based on its GPS coordinates.',
      'Summarize EPA 40 CFR 112.5(b) 5-year SPCC plan review requirements and list which of our sites are due within 90 days.',
    ],
  },
];

export const SURVEY_ROUTE_PAGE_GUIDES: readonly PageGuide[] = [
  {
    view: 'facilities',
    title: 'Facilities Manager',
    purpose: 'Master compliance table across All, SPCC Plans, SPCC Inspections, and LDAR.',
    controls: [
      { label: 'Excel Deep Links', what: 'Links in AI-generated Excel workbooks open any facility directly on its General, SPCC Plan, Findings, or LDAR tab.' },
      { label: 'Auto Refresh', what: 'Approved AI bulk changes automatically refresh the live Facilities table.' },
    ],
  },
  {
    view: 'route-planning',
    title: 'Route Planning & Map',
    purpose: 'Multi-day route optimizer, saved routes, home base, and outing completion tracking.',
    controls: [
      { label: 'Saved Routes & Settings', what: 'AI can query saved routes, analyze stop clusters in Python, and propose Home Base or workday setting updates.' },
    ],
  },
  {
    view: 'survey',
    title: 'Mobile Survey Mode',
    purpose: 'GPS-sorted field execution view for logging SPCC inspections, plan visits, and LDAR surveys/leaks.',
    controls: [
      { label: 'Field Rollups', what: 'AI can summarize open leaks, unresolved comments, and draft vs completed surveys visible to your role.' },
    ],
  },
  {
    view: 'settings',
    title: 'Account & AI Access Settings',
    purpose: 'Account branding, timezone, default state, notifications, team roles, and AI Account Manager access toggles.',
    controls: [
      { label: 'AI Access Toggles', what: 'Settings → Account lets admins toggle AI access for Account Admins (default On) and Regular Users (default Off).' },
    ],
  },
];

export function getContextualSuggestedPrompts(view?: string, mode?: string): string[] {
  if (view === 'route-planning') {
    return [
      'Export an Excel workbook of all overdue facilities grouped by county with clickable Survey-Route and Google Maps links.',
      'What saved routes do we have, and how many overdue sites are missing from them?',
      'Analyze our overdue sites in Python and suggest the best multi-day county groupings.',
      'Check our current route planning workday hours and visit duration settings.',
    ];
  }
  if (view === 'survey') {
    return [
      'Which facilities have open LDAR leaks or overdue SPCC inspections right now?',
      'What unresolved facility comments should field techs know about?',
      'Propose logging a clean OGI survey today for a specific list of pads.',
      'Export a field-ready Excel checklist with clickable links to each site and Google Maps.',
    ];
  }
  if (view === 'settings') {
    return [
      'Show our current route planning workday hours, visit durations, and Home Base coordinates.',
      'Propose updating our LDAR visit duration to 40 minutes and max workday to 9 hours.',
      'Which facilities are missing a state code or county so we can bulk-fill them?',
      'Summarize all custom survey types and fields configured on this account.',
    ];
  }
  if (mode === 'ldar') {
    return [
      'Build an executive LDAR Excel dashboard with native charts, open leak deadlines, and clickable links to each site.',
      'Which facilities are overdue or due within 30 days for an LDAR survey?',
      'Check EPA NSPS OOOOb repair deadlines online and flag any open leaks at risk.',
      'Propose updating all Grady County active sites to Quarterly OGI.',
    ];
  }
  if (mode === 'spcc_plan') {
    return [
      'Build an SPCC Plans Excel dashboard with 5-year recertification charts and clickable links to every plan.',
      'Show facilities due for 5-year SPCC recertification in the next 90 days.',
      'Which active facilities have no PE stamp date yet?',
      'How many SPCC plans are awaiting invoicing or payment?',
    ];
  }
  if (mode === 'spcc_inspection') {
    return [
      'Build an SPCC Inspections Excel dashboard showing compliance rate, open findings, and clickable links.',
      'Which facilities have open flagged items or action-required findings from their last inspection?',
      'Which facilities are overdue for an annual SPCC inspection?',
      'How many completed inspections are awaiting invoicing?',
    ];
  }
  return [
    'Give me a full compliance & invoicing summary across SPCC Plans, Inspections, and LDAR.',
    'Build an executive Excel compliance dashboard with native charts and clickable Survey-Route links.',
    'Which facilities are overdue for an LDAR survey or have open fugitive leaks?',
    'Find any active facilities missing county, state code, or PE stamp dates and propose fixes.',
  ];
}

/**
 * Deliberate security & design boundaries of the Account Manager AI.
 */
export const DELIBERATE_AI_BOUNDARIES: readonly { area: string; reason: string }[] = [
  {
    area: 'Strict Role & RLS Parity',
    reason:
      'Every query and write runs under your own signed-in Supabase session. The AI can never see or edit accounts, tables, or settings your Survey-Route role cannot access.',
  },
  {
    area: 'No UI Driving',
    reason:
      'The AI works directly on your account data, Python scripts, web lookups, and Excel exports rather than clicking around your UI. Approved changes refresh your screen automatically.',
  },
  {
    area: 'Preview & Approve + 1-Click Undo (No Permanent Deletes)',
    reason:
      'Every data change shows an exact diff card for your approval before writing, includes 1-click Undo, and blocks permanent DELETE operations in favor of Sold/Exempt status.',
  },
];
