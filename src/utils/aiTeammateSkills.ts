/**
 * Survey-Route AI Teammate — Skills, Page Guides & UI Action Contract
 *
 * Modeled after myAI.Studio's AI Teammate architecture (`ai-skills/user-ai.md`,
 * `page-guides.ts`, and `ai-action-parity.ts`):
 *  - Every screen (Facilities, Route Planning, Map, Survey Mode, Settings) and
 *    every mode (All, SPCC Plans, SPCC Inspections, LDAR, Custom Surveys)
 *    exposes both read context and executable tools to the AI Teammate.
 *  - Server-side database mutations execute inside the `ai-assistant` Edge
 *    Function under the verified agency-owner session, then emit `refresh_data`
 *    and optional navigation/modal `AIUIAction` commands so the live React UI
 *    updates immediately.
 *  - Client-side workflows (view switching, mode switching, settings sub-tabs,
 *    table filtering/selection/invoice view, route optimization, saved route
 *    loading, stop reassignment, route status reset, account switching, map
 *    panning, and modal opening) execute via typed `AIUIAction` events.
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
 * Canonical Registry of Executable AI Teammate Tools (checked by tests/aiTeammateParity.test.mjs).
 */
export const AI_TEAMMATE_TOOL_NAMES = [
  'navigate_and_open_ui',
  'create_facility',
  'update_facilities',
  'manage_spcc_berm_plans',
  'record_spcc_inspection_completion',
  'manage_inspection_findings',
  'update_site_visit_checklist',
  'manage_invoicing',
  'log_ldar_surveys',
  'manage_ldar_leak',
  'manage_ldar_equipment',
  'manage_ldar_facility_inventory',
  'build_route',
  'manage_routes_and_home_base',
  'manage_custom_surveys',
  'manage_facility_comments',
  'update_route_settings',
] as const;

export const SURVEY_ROUTE_AI_SKILLS: readonly AISkillCategory[] = [
  {
    id: 'ldar',
    title: 'LDAR Mode: Surveys, 4-Stage Leaks, DOR & Inventory',
    tools: [
      'log_ldar_surveys',
      'manage_ldar_leak',
      'manage_ldar_equipment',
      'manage_ldar_facility_inventory',
    ],
    description:
      'Log clean or detailed OGI/AVO/Method 21 surveys, tag fugitive leaks, log repair attempts, verify leak-free closures, request/approve Delay of Repair (DOR), manage sub-facilities/process units/Subpart W component counts, and register OGI cameras.',
    examples: [
      'Which facilities are overdue or due within 30 days for an LDAR survey?',
      'Log a clean OGI survey today for all overdue LDAR facilities.',
      'Open the LDAR Insights & Compliance Hub on the Leaks Queue tab.',
      'Set all facilities in Grady County to Quarterly OGI under EPA NSPS OOOOb.',
    ],
  },
  {
    id: 'spcc_plans_inspections',
    title: 'SPCC Plans, Multi-Berm Tracking, Checklists & Inspection Findings',
    tools: [
      'create_facility',
      'update_facilities',
      'manage_spcc_berm_plans',
      'record_spcc_inspection_completion',
      'manage_inspection_findings',
      'update_site_visit_checklist',
    ],
    description:
      'Create new facilities, update single or multi-berm SPCC plans (PE stamp dates, 5-year recertifications, workflow statuses, field visits), check off site-visit checklist items, record annual SPCC inspections, and review or check off flagged Last Inspection Findings.',
    examples: [
      'Which facilities have open flagged items or action-required findings from their last inspection?',
      'Which facilities are overdue for an annual SPCC inspection?',
      'Show facilities due for 5-year SPCC recertification in the next 90 days.',
      'Open the SPCC Plans Overview dashboard.',
    ],
  },
  {
    id: 'routing_map',
    title: 'Route Optimization, Saved Routes, Home Base & Map Control',
    tools: ['build_route', 'manage_routes_and_home_base', 'update_route_settings'],
    description:
      'Build multi-day routes from compliance presets or counties, load or rename saved routes, add facilities to the active route, move stops between days, reset route completion status, update Home Base coordinates, and tune workday settings.',
    examples: [
      'Build an LDAR route for all facilities that are overdue or have open leaks.',
      'Build an SPCC inspection route for all overdue facilities.',
      'What saved routes do we have, and how many stops are on each?',
      'Change our route planning LDAR visit duration to 40 minutes and max workday to 9 hours.',
    ],
  },
  {
    id: 'invoicing_tags_comments_ui',
    title: 'Invoicing, Custom Surveys, Tags, Comments & Live UI Control',
    tools: [
      'navigate_and_open_ui',
      'manage_invoicing',
      'manage_custom_surveys',
      'manage_facility_comments',
    ],
    description:
      'Filter/search/select rows in the live Facilities table, toggle Invoice View, mark facilities invoiced or paid (Plans, Inspections, LDAR), manage custom survey types & responses, add/resolve comments, open Settings sub-tabs, and switch accounts.',
    examples: [
      'How many facilities are awaiting invoicing in SPCC Plans, Inspections, and LDAR?',
      'Switch the Facilities table to LDAR Invoice View showing awaiting invoice.',
      'What unresolved facility comments are currently open across the account?',
      'Open Settings on the Survey Types tab.',
    ],
  },
];

export const SURVEY_ROUTE_PAGE_GUIDES: readonly PageGuide[] = [
  {
    view: 'facilities',
    title: 'Facilities Manager',
    purpose: 'Master compliance table, mode switcher (All / Plans / Inspections / LDAR), bulk selection bar, invoicing view, and overview/report hubs.',
    controls: [
      { label: 'Mode Pill (All / Plans / Inspections / LDAR)', what: 'Switches columns, status chips, and click behavior; click active tab again to toggle Invoice View.' },
      { label: 'Search & Filters', what: 'Filters facilities by name, county, ID, compliance status, or custom rules.' },
      { label: 'Reports & Overview', what: 'Opens mode-specific regulatory exports (CEDRI Excel, SPCC PDFs, Inspection ZIPs) and portfolio KPI hubs.' },
      { label: 'Floating Bulk Bar', what: 'Appears when rows are checked: LDAR Actions, SPCC Complete, Create/Add Route, Tag, Copy, Sold.' },
    ],
  },
  {
    view: 'route-planning',
    title: 'Route Planning & Map',
    purpose: 'Multi-day route optimizer, interactive Leaflet map, saved routes manager, and per-outing stop completion tracking.',
    controls: [
      { label: 'Route Mode Pills', what: 'Selects All, SPCC Inspections, SPCC Plans, LDAR, or Custom Survey duration/status rules.' },
      { label: 'Saved Routes & Reset Status', what: 'Loads/saves named routes and resets stop completion for a new outing cycle without erasing history.' },
      { label: 'Map Visibility (Eye Icon)', what: 'Hides completed inspections, valid plans, or current/leak-free LDAR sites from the map.' },
    ],
  },
  {
    view: 'survey',
    title: 'Mobile Survey Mode',
    purpose: 'GPS-sorted field execution view for logging inspections, SPCC plan visits, and LDAR surveys/leaks on site.',
    controls: [
      { label: 'Mode Switcher (All / Inspections / Plans / LDAR)', what: 'Adapts field cards and quick action buttons (Navigate, Log Survey, Tag Leak, Walking Path).' },
      { label: 'Status Filter Tiles', what: 'Filters sites by Needed/Incomplete, Open Leaks/Draft, Current/Complete, or Overdue/Expired.' },
    ],
  },
  {
    view: 'settings',
    title: 'Account & Operations Settings',
    purpose: 'Configures Route Planning constraints, Navigation, Survey Types, SPCC Extraction, Report Display, Site Visit Checklist, Signatures, Branding/Backup, Team, and Security.',
    controls: [
      { label: 'Route Planning', what: 'Start time, sunset/return-by time, max hours/day, and per-mode onsite durations.' },
      { label: 'Survey Types', what: 'Manages system modes and custom survey types + custom fields.' },
      { label: 'Team & Signatures', what: 'Manages team assignments, inspector identities, and PE/management signatures.' },
    ],
  },
];

export function getContextualSuggestedPrompts(view?: string, mode?: string): string[] {
  if (view === 'route-planning') {
    return [
      'Build an LDAR route for all facilities that are overdue or have open leaks.',
      'Build an SPCC inspection route for all overdue facilities.',
      'What saved routes do we have, and how many stops are on each?',
      'Reset route status for the current route so we can start a fresh outing.',
    ];
  }
  if (view === 'survey') {
    return [
      'Which facilities on my route have open LDAR leaks or overdue inspections?',
      'Log a clean OGI survey today for all overdue LDAR facilities.',
      'What unresolved facility comments should field techs know about?',
      'Switch Survey Mode to LDAR.',
    ];
  }
  if (view === 'settings') {
    return [
      'Change our route planning LDAR visit duration to 40 minutes and max workday to 9 hours.',
      'Open Settings on the Survey Types tab.',
      'Open Settings on the Site Visit Checklist tab.',
      'What are our current route planning time and duration settings?',
    ];
  }
  if (mode === 'ldar') {
    return [
      'Which facilities are overdue or due within 30 days for an LDAR survey?',
      'Open the LDAR Insights & Compliance Hub on the Leaks Queue tab.',
      'Switch the Facilities table to LDAR Invoice View.',
      'Build an LDAR route for all overdue and due-soon sites.',
    ];
  }
  if (mode === 'spcc_plan') {
    return [
      'Show facilities due for 5-year SPCC recertification in the next 90 days.',
      'Which active facilities have no PE stamp date yet?',
      'Open the SPCC Plans Overview dashboard.',
      'Switch the Facilities table to SPCC Plans Invoice View.',
    ];
  }
  if (mode === 'spcc_inspection') {
    return [
      'Which facilities have open flagged items or action-required findings on their last inspection?',
      'Which facilities are overdue for an annual SPCC inspection?',
      'Build an SPCC inspection route for all overdue facilities.',
      'Open the Inspections Overview dashboard.',
    ];
  }
  return [
    'Give me a full compliance summary across SPCC Plans, Inspections, and LDAR.',
    'Which facilities are overdue for an LDAR survey or have open fugitive leaks?',
    'Build an LDAR route for all facilities that are overdue or have open leaks.',
    'How many facilities are awaiting invoicing across Plans, Inspections, and LDAR?',
  ];
}

/**
 * Deliberate browser/hardware boundaries (mirrors myAI.Studio's `kind: 'deliberate'`
 * exclusions in `ai-action-parity.ts`).
 */
export const DELIBERATE_AI_BOUNDARIES: readonly { area: string; reason: string }[] = [
  {
    area: 'Local PDF / Photo / Video File Picker',
    reason:
      'Browser security requires a human click to select a local PDF or camera file from disk. The AI can open the exact facility upload modal for you.',
  },
  {
    area: 'Interactive PDF Canvas Drawing (Walking Path Editor)',
    reason:
      'Drawing custom observation path vertices and callout boxes on a site plan PDF is a visual canvas interaction. The AI can open the facility Site Plan tab directly.',
  },
  {
    area: 'Permanent Facility Deletion',
    reason:
      'Per workspace database safety rules, destructive deletes (DROP / DELETE) are never auto-executed by AI; marking a facility Sold or Exempt is supported.',
  },
];
