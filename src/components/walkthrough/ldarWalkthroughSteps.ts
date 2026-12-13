/**
 * The LDAR walkthrough script: one entry per stop on the guided tour.
 *
 * Kept free of imports so it can be read by Node scripts and tests, and so a
 * future teleprompter (or the pricing presentation) can follow the same step
 * ids. Contract for anything that drives or follows the tour:
 *   - the tour fires `window` CustomEvent 'sr:walkthrough-step' with
 *     detail { tour: 'ldar', id, index, total } on every step change;
 *   - dispatching 'sr:walkthrough-goto' with detail { id } or { index }
 *     jumps the tour, and { action: 'next' | 'back' | 'exit' } steps it;
 *   - step ids never change once shipped; add new ids rather than renaming.
 *
 * `title` and `body` are what the client sees on screen. `say` holds the
 * presenter's talking points; they are never shown in the app.
 *
 * Order follows a value-first demo: the client's own pads and what's due,
 * one pad in depth, field work, leak repair, oversight, then filings and
 * moving history in. Pricing comes after the tour (see the 'handoff' step).
 */

export type WalkthroughScene =
  | { kind: 'intro' }
  | { kind: 'facilities' }
  | { kind: 'hub'; tab: 'insights' | 'leaks' | 'dor' | 'calendar' | 'certifications' }
  | { kind: 'facility'; pad: 'primary' | 'sitePlan'; tab: 'schedule' | 'surveys' | 'leaks' | 'site_plan' | 'inventory' }
  | { kind: 'survey' }
  | { kind: 'leak' }
  | { kind: 'bulk' }
  | { kind: 'notifications' }
  | { kind: 'reports' }
  | { kind: 'import' }
  | { kind: 'handoff' };

export interface WalkthroughStep {
  id: string;
  section: string;
  title: string;
  body: string;
  /** Presenter talking points (teleprompter). Not shown in the app. */
  say: string[];
  scene: WalkthroughScene;
  /** CSS selector(s) to spotlight. Several selectors are joined into one box. */
  target?: string | string[];
  /** Shows the "example record" badge on the card. */
  example?: boolean;
}

export const LDAR_WALKTHROUGH_STEPS: WalkthroughStep[] = [
  {
    id: 'intro',
    section: 'Welcome',
    title: 'Camino LDAR, inside Survey Route',
    body:
      'A guided look at LDAR tracking in your own Survey Route account. Every clock and deadline comes from the rules that apply to each site: NSPS OOOOa, OOOOb, Subpart W and Oklahoma 252:100.',
    say: [
      'This is your Survey Route account, the same one we use for your SPCC work.',
      'LDAR tracking now lives here too, set up as a managed application service.',
      'Everything you will see is driven by the regulations that apply to each site, not by a generic template.',
      'Pads marked "Example" are sample records so you can see finished work. Nothing I click today saves.',
    ],
    scene: { kind: 'intro' },
  },
  {
    id: 'mode-switch',
    section: 'Your sites',
    title: 'SPCC and LDAR in one place',
    body:
      'Switch between SPCC and LDAR on the same pads, map and routes. One list of sites, one schedule, one field crew.',
    say: [
      'Same pads you already have here for SPCC.',
      'One click switches the whole app to LDAR: table, map, routes and reports.',
      'So a field day can cover SPCC inspections and LDAR surveys on one route.',
    ],
    scene: { kind: 'facilities' },
    target: ['[role="tablist"][aria-label="Survey mode"]', 'button[aria-label^="Survey mode:"]'],
  },
  {
    id: 'site-table',
    section: 'Your sites',
    title: 'Every pad’s LDAR clock at a glance',
    body:
      'Schedule status, open leaks, method and frequency, last survey, next due date and site plan status for every site.',
    say: [
      'Each row is one of your pads with its own LDAR clock.',
      'Columns show the schedule status, open leaks, OGI or AVO and how often, last survey and next due.',
      'Click any cell to jump straight to that part of the pad’s record.',
    ],
    scene: { kind: 'facilities' },
    target: '[data-tour="facilities-table"]',
  },
  {
    id: 'quick-filters',
    section: 'Your sites',
    title: 'What needs attention',
    body: 'One tap filters to overdue sites, sites due soon or in their startup window, and sites with open leaks.',
    say: [
      'These counts update live as surveys are logged.',
      'Tap one to filter the list, for example everything overdue or due in the next 30 days.',
    ],
    scene: { kind: 'facilities' },
    target: '[data-tour="ldar-quick-filters"]',
  },
  {
    id: 'hub-insights',
    section: 'Program overview',
    title: 'The whole program on one screen',
    body:
      'Active sites, what is overdue or due within 30 days, open leaks, on-time repairs and estimated emissions from open leaks.',
    say: [
      'This is the program view: one screen for the whole portfolio.',
      'Filter by region or by regulation on the left.',
      'Example pads are included so the charts have something to show.',
    ],
    scene: { kind: 'hub', tab: 'insights' },
    target: '[data-tour="ldar-hub-kpis"]',
  },
  {
    id: 'hub-windows',
    section: 'Program overview',
    title: 'Survey windows, and a route in one click',
    body:
      'Each site’s compliance window, soonest first. Build a field route straight from the sites that are due.',
    say: [
      'Sites are ordered by how soon their window closes.',
      'Build Route turns the filtered list into an optimized field route for the crew.',
      'That is the same routing engine we already use for your SPCC visits.',
    ],
    scene: { kind: 'hub', tab: 'insights' },
    target: '[data-tour="ldar-hub-windows"]',
  },
  {
    id: 'pad-schedule',
    section: 'One site in depth',
    title: 'Rules and schedule for one pad',
    body:
      'Monitoring frequency, primary method, AVO walk-around clock and the regulations that apply. When several rules apply, the strictest deadline wins.',
    say: [
      'Here is one pad up close. This is an example pad under OOOOa and Oklahoma rules.',
      'Semi-annual OGI, so the next survey date and the window that opens before it are calculated for you.',
      'If a site falls under more than one rule, repair deadlines follow the strictest one.',
    ],
    scene: { kind: 'facility', pad: 'primary', tab: 'schedule' },
    target: '[data-tour="ldar-facility-schedule"]',
    example: true,
  },
  {
    id: 'pad-surveys',
    section: 'One site in depth',
    title: 'Survey history',
    body:
      'Every OGI, Method 21 and AVO survey with the inspector, camera, daily QA, weather and leaks found.',
    say: [
      'This is what a finished survey record looks like.',
      'Inspector, camera, daily QA, weather and leaks found are all kept with the survey.',
      'This history is what backs up the annual report.',
    ],
    scene: { kind: 'facility', pad: 'primary', tab: 'surveys' },
    target: '[data-tour="ldar-facility-surveys"]',
    example: true,
  },
  {
    id: 'log-survey',
    section: 'Field work',
    title: 'Logging a survey in the field',
    body:
      'A clean survey takes seconds. When leaks are found, the full form opens with weather, instrument QA and leak tags.',
    say: [
      'This is the form the technician fills out on site, on a phone or tablet, even without signal.',
      'Clean survey with zero leaks is one quick sign-off.',
      'This pad has open leaks, so it opens the full form and lists them for re-monitoring.',
    ],
    scene: { kind: 'survey' },
    target: '[data-tour="ldar-survey-entry"]',
    example: true,
  },
  {
    id: 'survey-qa',
    section: 'Field work',
    title: 'Weather and instrument QA',
    body:
      'Weather fills in from the site’s location. The OGI camera and its daily QA check are recorded with every survey.',
    say: [
      'Weather is pulled automatically for the pad’s coordinates.',
      'The camera is picked from your equipment list, and the daily QA check is part of the record.',
      'If a survey is logged without QA, the app raises a reminder.',
    ],
    scene: { kind: 'survey' },
    target: ['[data-tour="ldar-survey-weather"]', '[data-tour="ldar-survey-qa"]'],
    example: true,
  },
  {
    id: 'leak-lifecycle',
    section: 'Leak repair',
    title: 'From leak tag to confirmed repair',
    body:
      'Each leak moves through detection, first repair attempt, final repair and re-monitor, with every due date counted from the rules for that site.',
    say: [
      'This example leak was tagged on a thief hatch six days ago.',
      'The first attempt is logged. The final repair and the re-monitor dates are already calculated.',
      'Photos and OGI video attach right here.',
    ],
    scene: { kind: 'leak' },
    target: '[data-tour="ldar-leak-stages"]',
    example: true,
  },
  {
    id: 'hub-leaks',
    section: 'Leak repair',
    title: 'Every open leak, soonest deadline first',
    body: 'Filter by what each leak needs next: first attempt, repair, or re-monitor to confirm it is fixed.',
    say: [
      'All open leaks across every pad, sorted by the next deadline.',
      'A supervisor can see at a glance what needs a wrench and what needs a re-check.',
    ],
    scene: { kind: 'hub', tab: 'leaks' },
    target: '[data-tour="ldar-hub-leaks"]',
  },
  {
    id: 'hub-dor',
    section: 'Leak repair',
    title: 'Delay of repair, with sign-off',
    body:
      'When a repair needs a shutdown or parts, the delay request, reason and planned shutdown date go to an admin for approval.',
    say: [
      'Some repairs cannot happen until a shutdown.',
      'The technician requests a delay of repair with the reason.',
      'It keeps its original deadline until an admin approves it, so nothing slips quietly.',
    ],
    scene: { kind: 'hub', tab: 'dor' },
    target: '[data-tour="ldar-hub-dor"]',
  },
  {
    id: 'hub-calendar',
    section: 'Oversight',
    title: 'Schedule calendar',
    body: 'Survey due dates, AVO walk-arounds and repair deadlines on one calendar.',
    say: ['Surveys, walk-arounds and repair deadlines on one calendar, so the month can be planned.'],
    scene: { kind: 'hub', tab: 'calendar' },
    target: '[data-tour="ldar-hub-calendar"]',
  },
  {
    id: 'hub-certs',
    section: 'Oversight',
    title: 'Cameras, analyzers and training',
    body: 'OGI cameras, Method 21 analyzers and technician certifications, with expiration reminders.',
    say: [
      'Your OGI cameras and analyzers live here, along with technician certifications.',
      'The example training record shows how an upcoming expiration is flagged.',
    ],
    scene: { kind: 'hub', tab: 'certifications' },
    target: '[data-tour="ldar-hub-certs"]',
  },
  {
    id: 'pad-site-plan',
    section: 'Oversight',
    title: 'Site plan and walking path',
    body:
      'For OOOOb sites, the site plan and the OGI walking path are kept with the pad so every survey follows the same route.',
    say: [
      'OOOOb sites need a site plan with the observation path.',
      'Survey Route can draw the walking path on the site plan from your SPCC drawing.',
      'This example pad shows both marked complete.',
    ],
    scene: { kind: 'facility', pad: 'sitePlan', tab: 'site_plan' },
    target: '[data-tour="ldar-facility-site-plan"]',
    example: true,
  },
  {
    id: 'pad-inventory',
    section: 'Oversight',
    title: 'Separate schedules on one pad',
    body:
      'Split a pad into sub-sites, such as a compressor on a monthly survey while the wellheads stay quarterly, each with its own map pin and due date.',
    say: [
      'When part of a pad has its own schedule, it gets its own clock and map pin.',
      'That covers cases where wells on one pad are surveyed separately.',
    ],
    scene: { kind: 'facility', pad: 'sitePlan', tab: 'inventory' },
    target: '[data-tour="ldar-facility-inventory"]',
    example: true,
  },
  {
    id: 'bulk-actions',
    section: 'Saving time',
    title: 'Many clean surveys at once',
    body: 'Select several sites and log clean surveys, or set schedules and regulations for all of them, in one step.',
    say: [
      'After a field day with no leaks found, the crew can close out every site at once.',
      'The same screen sets frequency and regulations for a group of pads.',
    ],
    scene: { kind: 'bulk' },
    target: '[data-tour="ldar-bulk"]',
    example: true,
  },
  {
    id: 'notifications',
    section: 'Reminders',
    title: 'Reminders for every regulatory clock',
    body:
      'Email and in-app reminders for startup surveys, routine surveys, AVO walks, repair deadlines, delay of repair, site plans, daily QA, certifications and annual filings.',
    say: [
      'Each person chooses whether they get LDAR reminders.',
      'Every row is a rule the app watches, with the citation and when reminders go out.',
      'Click a row to jump to the sites it applies to.',
    ],
    scene: { kind: 'notifications' },
    target: '[data-tour="ldar-notifications-matrix"]',
  },
  {
    id: 'reports',
    section: 'Reporting',
    title: 'Annual reports, ready to file',
    body:
      'Build the OOOOa and OOOOb annual report workbooks for CEDRI and the Subpart W data from the survey and leak records.',
    say: [
      'At reporting time, these workbooks come straight from the survey and leak records.',
      'There are also survey logs, leak lists and delay-of-repair logs in Excel, CSV or PDF.',
    ],
    scene: { kind: 'reports' },
    target: '[data-tour="ldar-reports-cedri"]',
  },
  {
    id: 'import',
    section: 'Getting started',
    title: 'Bring your history with you',
    body:
      'Upload spreadsheet exports of sites, surveys, leaks and equipment. Each site is matched to your pads so past history and open leaks carry over.',
    say: [
      'Your existing records come in from spreadsheet exports.',
      'Sites are matched to your pads by ID, name or location, and you review every match before anything is saved.',
    ],
    scene: { kind: 'import' },
    target: '[data-tour="ldar-import"]',
  },
  {
    id: 'handoff',
    section: 'Next',
    title: 'That’s the LDAR tracker',
    body: 'Questions before we look at pricing?',
    say: [
      'That is the full loop: schedule, survey, repair, remind and report.',
      'Any questions on the workflow before we look at pricing?',
    ],
    scene: { kind: 'handoff' },
  },
];

export function findWalkthroughStepIndex(id: string): number {
  return LDAR_WALKTHROUGH_STEPS.findIndex(s => s.id === id);
}
