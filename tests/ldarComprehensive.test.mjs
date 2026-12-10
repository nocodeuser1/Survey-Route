import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PDFDocument } from 'pdf-lib';

const root = resolve(import.meta.dirname, '..');
const workDir = await mkdtemp(join(tmpdir(), 'survey-route-ldar-test-'));

// Provide clean browser-like storage/navigator globals in Node before importing bundled modules
const localStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
  setItem: (k, v) => {
    localStore.set(k, String(v));
  },
  removeItem: (k) => {
    localStore.delete(k);
  },
  clear: () => {
    localStore.clear();
  },
};

let simulatedOnline = true;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get onLine() {
      return simulatedOnline;
    },
  },
});

if (typeof globalThis.URL.createObjectURL !== 'function') {
  globalThis.URL.createObjectURL = () => 'blob:synthetic-ldar-preview';
}
if (typeof globalThis.URL.revokeObjectURL !== 'function') {
  globalThis.URL.revokeObjectURL = () => {};
}

const mockSupabaseSource = `
export const supabase = {
  auth: {
    async getSession() {
      return globalThis.__ldarMockSupabase.getSession();
    },
    async refreshSession() {
      return globalThis.__ldarMockSupabase.refreshSession();
    },
    async getUser() {
      return globalThis.__ldarMockSupabase.getUser();
    },
  },
  from(table) {
    const op = { type: 'db', table, action: 'select', payload: null, filters: [], opts: null };
    const builder = {
      select(_cols, opts) { op.opts = opts || null; return builder; },
      eq(col, val) { op.filters.push(['eq', col, val]); return builder; },
      in(col, vals) { op.filters.push(['in', col, vals]); return builder; },
      is(col, val) { op.filters.push(['is', col, val]); return builder; },
      order() { return builder; },
      limit() { return builder; },
      maybeSingle() { op.single = true; return builder; },
      single() { op.single = true; return builder; },
      upsert(payload) { op.action = 'upsert'; op.payload = payload; return builder; },
      insert(payload) { op.action = 'insert'; op.payload = payload; return builder; },
      update(payload, opts) { op.action = 'update'; op.payload = payload; op.opts = opts || null; return builder; },
      delete() { op.action = 'delete'; return builder; },
      then(resolve, reject) {
        return Promise.resolve(globalThis.__ldarMockSupabase.handleDb(op)).then(resolve, reject);
      },
    };
    return builder;
  },
  rpc(fn, args) {
    return Promise.resolve(globalThis.__ldarMockSupabase.handleRpc({ type: 'rpc', fn, args }));
  },
  storage: {
    from(bucket) {
      return {
        async upload(path, blob, opts) {
          return globalThis.__ldarMockSupabase.handleStorage({
            type: 'storage_upload',
            bucket,
            path,
            size: blob?.size ?? 0,
            opts,
          });
        },
        async remove(paths) {
          return globalThis.__ldarMockSupabase.handleStorage({
            type: 'storage_remove',
            bucket,
            paths,
          });
        },
        getPublicUrl(path) {
          return { data: { publicUrl: 'https://synthetic.local/' + bucket + '/' + path } };
        },
      };
    },
  },
};
`;

const bundlePath = join(workDir, 'ldar-harness.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/utils/ldar.ts';
      export * from './src/utils/ldarObservationPath.ts';
      export * from './src/utils/extractPdfPage.ts';
      export * from './src/utils/spccSitePlanDetector.ts';
      export { findTextInPdfPage, findDateInPdfPage } from './src/utils/findTextInPdfPage.ts';
      export { wrapText } from './src/utils/svgToPdfBlob.ts';
      export { extractStoragePathFromPublicUrl } from './src/utils/spccPlans.ts';
      export { toCsv, csvCell } from './src/utils/csv.ts';
      export { buildGlobalModeOptions } from './src/components/GlobalModeSwitcher.tsx';
      export { siteKey, parseIsoDate, parseDateTime } from './src/components/LDARImportModal.tsx';
      export {
        createDefaultMapFilterState,
        evaluateFacilityMapStatus,
        evaluateSubFacilityStatus,
      } from './src/utils/mapStatusEngine.ts';
      export * from './src/lib/offlineSyncEngine.ts';
      export * from './src/lib/ldarOfflineMedia.ts';
    `,
    resolveDir: root,
    loader: 'ts',
  },
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: {
    js: "import { createRequire as __esbuildCreateRequire } from 'node:module'; const require = __esbuildCreateRequire(import.meta.url);",
  },
  logLevel: 'error',
  plugins: [
    {
      name: 'mock-browser-deps',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\/supabase$/ }, () => ({
          path: 'mock-supabase',
          namespace: 'mock-supa',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'mock-supa' }, () => ({
          contents: mockSupabaseSource,
          loader: 'js',
        }));
        pluginBuild.onResolve({ filter: /\?url$/ }, () => ({
          path: 'mock-worker-url',
          namespace: 'mock-url',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'mock-url' }, () => ({
          contents: `export default 'blob:mock-pdf-worker';`,
          loader: 'js',
        }));
        pluginBuild.onResolve({ filter: /^pdfjs-dist$/ }, () => ({
          path: 'mock-pdfjs',
          namespace: 'mock-pdfjs',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'mock-pdfjs' }, () => ({
          contents: `export const GlobalWorkerOptions = { workerSrc: '' };`,
          loader: 'js',
        }));
      },
    },
  ],
});

function createMockSupabase() {
  const ops = [];
  let session = {
    access_token: 'tok-ldar',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  let authUser = { id: 'auth-user-1', email: 'contact@myaileads.co' };
  let dbHandler = () => ({ data: null, error: null, count: 1 });
  let rpcHandler = () => ({ data: { status: 'completed' }, error: null });
  let storageHandler = () => ({ data: { path: 'ok' }, error: null });

  const mock = {
    ops,
    setAuthUser(u) {
      authUser = u;
    },
    setDbHandler(fn) {
      dbHandler = fn;
    },
    setRpcHandler(fn) {
      rpcHandler = fn;
    },
    setStorageHandler(fn) {
      storageHandler = fn;
    },
    getSession() {
      return { data: { session }, error: null };
    },
    refreshSession() {
      return { data: { session }, error: null };
    },
    getUser() {
      return { data: { user: authUser }, error: null };
    },
    handleDb(op) {
      ops.push(op);
      return dbHandler(op);
    },
    handleRpc(op) {
      ops.push(op);
      return rpcHandler(op);
    },
    handleStorage(op) {
      ops.push(op);
      return storageHandler(op);
    },
  };
  globalThis.__ldarMockSupabase = mock;
  return mock;
}

createMockSupabase();
const ldar = await import(pathToFileURL(bundlePath).href);

function makeFacility(overrides = {}) {
  return {
    id: 'fac-100',
    user_id: 'user-1',
    account_id: 'acc-1',
    name: 'Acadian 0806 11-2-1MH',
    camino_facility_id: 'CAM-0806',
    latitude: 35.4675,
    longitude: -97.5164,
    visit_duration_minutes: 45,
    upload_batch_id: 'batch-1',
    day_assignment: null,
    created_at: '2026-01-01T00:00:00Z',
    state_code: 'OK',
    first_prod_date: '2023-04-15',
    ldar_facility_type: 'Well Site',
    ldar_survey_frequency: 'quarterly',
    ldar_primary_method: 'OGI',
    ldar_applicable_regulations: ['EPA NSPS OOOOb'],
    ...overrides,
  };
}

// ============================================================================
// 1. Access Gate & Global Mode Switcher
// ============================================================================
test('Per-user mode access gate and GlobalModeSwitcher enforce allowed_modes cleanly', () => {
  // Admins always have access regardless of allowedModes
  assert.equal(ldar.canUserAccessLdarMode(['spcc_plan'], true), true);
  // Unrestricted members (null / undefined) have access
  assert.equal(ldar.canUserAccessLdarMode(null, false), true);
  assert.equal(ldar.canUserAccessLdarMode(undefined, false), true);
  // Restricted members only have LDAR access when 'ldar' is enabled
  assert.equal(ldar.canUserAccessLdarMode(['ldar'], false), true);
  assert.equal(ldar.canUserAccessLdarMode(['spcc_plan', 'spcc_inspection'], false), false);

  const dbSurveyTypes = [
    { id: 'st-plan', name: 'SPCC Plan', enabled: true, is_system: true, sort_order: 0, icon: 'file-text', system_kind: 'spcc_plan', show_as_route_mode: true },
    { id: 'st-insp', name: 'SPCC Inspection', enabled: true, is_system: true, sort_order: 1, icon: 'clipboard-check', system_kind: 'spcc_inspection', show_as_route_mode: true },
    { id: 'st-ldar', name: 'LDAR', enabled: true, is_system: true, sort_order: 2, icon: 'wind', system_kind: 'ldar', show_as_route_mode: true },
  ];

  const noLdarOptions = ldar.buildGlobalModeOptions(dbSurveyTypes, false);
  assert.equal(noLdarOptions.some((o) => o.label === 'LDAR'), false);

  const fullOptions = ldar.buildGlobalModeOptions(dbSurveyTypes, true, null);
  assert.equal(fullOptions.some((o) => o.id === 'all'), true);
  const ldarOpt = fullOptions.find((o) => o.label === 'LDAR');
  assert.ok(ldarOpt);
  assert.equal(ldarOpt.id, 'st-ldar');

  const ldarOnlyOptions = ldar.buildGlobalModeOptions(dbSurveyTypes, true, ['ldar']);
  assert.equal(ldarOnlyOptions.length, 1);
  assert.equal(ldarOnlyOptions[0].id, 'st-ldar');
  assert.equal(ldarOnlyOptions.some((o) => o.id === 'all'), false);
  assert.equal(ldarOpt.accent, 'teal');

  // Synthesizes fallback LDAR option if DB row has not seeded yet
  const fallbackOptions = ldar.buildGlobalModeOptions(dbSurveyTypes.slice(0, 2), true);
  assert.equal(fallbackOptions.some((o) => o.label === 'LDAR' && o.id === 'ldar'), true);
});

// ============================================================================
// 2. Site Plan Applicability, States, Storage-Safe Filenames & Cache-Busting
// ============================================================================
test('LDAR site plan Dec 6 2022 cutoff, states, timezone filenames, #/%/& sanitization, and cache-busters', () => {
  assert.equal(ldar.isLdarSitePlanRequired({ first_prod_date: null }), false);
  assert.equal(ldar.isLdarSitePlanRequired({ first_prod_date: '2022-12-05' }), false);
  assert.equal(ldar.isLdarSitePlanRequired({ first_prod_date: '2022-12-06' }), false);
  assert.equal(ldar.isLdarSitePlanRequired({ first_prod_date: '2022-12-07' }), true);

  assert.equal(
    ldar.getLdarSitePlanState({
      first_prod_date: '2020-01-01',
      ldar_site_plan_completed: false,
      ldar_site_plan_url: null,
    }),
    'not_required',
  );
  assert.equal(
    ldar.getLdarSitePlanState({
      first_prod_date: '2023-05-01',
      ldar_site_plan_completed: false,
      ldar_site_plan_url: null,
    }),
    'needed',
  );
  assert.equal(
    ldar.getLdarSitePlanState({
      first_prod_date: '2023-05-01',
      ldar_site_plan_completed: false,
      ldar_site_plan_url: 'https://example.com/plan.pdf',
    }),
    'uploaded',
  );
  assert.equal(
    ldar.getLdarSitePlanState({
      first_prod_date: '2023-05-01',
      ldar_site_plan_completed: true,
      ldar_site_plan_url: null,
    }),
    'completed',
  );

  // Evening Central Time UTC timestamp ('2026-12-10T02:30:00.000Z' is Dec 9 at 8:30 PM CST!)
  const eveningFacility = makeFacility({
    name: 'Smith #1-12H (100%) & Pad',
    camino_facility_id: 'OC#99%A',
    ldar_site_plan_uploaded_at: '2026-12-10T02:30:00.000Z',
    ldar_observation_path_data: {
      stops: [],
      waypoints: [],
      legend: { x: 0.04, y: 0.8, w: 0.4, h: 0.14 },
      annotated_pdf_url: 'https://synthetic.local/ldar-site-plans/fac-100/annotated.pdf',
      annotated_pdf_uploaded_at: '2026-12-10T02:30:00.000Z',
    },
  });

  const pathFilename = ldar.buildLdarSitePlanFilename(eveningFacility, 'path');
  assert.equal(pathFilename, 'Smith 1-12H (100) Pad - OC99A - LDAR Site Path (12-09-26).pdf');
  assert.equal(pathFilename.includes('#'), false);
  assert.equal(pathFilename.includes('%'), false);
  assert.equal(pathFilename.includes('&'), false);
  assert.equal(ldar.getLdarPlanDocumentDate(eveningFacility), '12/9/2026');

  // Custom dateValueOverride applies to 'path' but NOT to source 'plan'
  const overriddenFacility = makeFacility({
    ...eveningFacility,
    ldar_observation_path_data: {
      ...eveningFacility.ldar_observation_path_data,
      dateValueOverride: '6/4/26',
    },
  });
  assert.equal(
    ldar.buildLdarSitePlanFilename(overriddenFacility, 'path'),
    'Smith 1-12H (100) Pad - OC99A - LDAR Site Path (06-04-26).pdf',
  );
  assert.equal(
    ldar.buildLdarSitePlanFilename(overriddenFacility, 'plan'),
    'Smith 1-12H (100) Pad - OC99A - LDAR Site Plan (12-09-26).pdf',
  );
  assert.equal(ldar.getLdarPlanDocumentDate(overriddenFacility), '6/4/2026');

  // Cache-buster URL resolution
  const href = ldar.getLdarPlanFileHref(eveningFacility);
  assert.equal(
    href,
    'https://synthetic.local/ldar-site-plans/fac-100/annotated.pdf?t=2026-12-10T02%3A30%3A00.000Z',
  );
  assert.equal(
    ldar.getLdarPlanFileHref(makeFacility({ ldar_site_plan_url: 'blob:local-preview' })),
    'blob:local-preview',
  );
  assert.equal(
    ldar.extractStoragePathFromPublicUrl(href, 'ldar-site-plans'),
    'fac-100/annotated.pdf',
  );
});

// ============================================================================
// 3. Observation Path Geometry, v1->v2 Migration, Waypoint Splicing & PDF/SVG
// ============================================================================
test('observation path v1->v2 normalization, offPath stops, multi-waypoint click splicing, and stop deletion pruning', () => {
  // v1 legacy data sorts stops by number and binds waypoints to stop IDs
  const v1Normalized = ldar.normalizePathData({
    stops: [
      { id: 's3', number: 3, x: 0.8, y: 0.8, label: 'Combustor' },
      { id: 's1', number: 1, x: 0.2, y: 0.2, label: 'Wellheads' },
      { id: 's2', number: 2, x: 0.5, y: 0.5, label: 'Separators' },
    ],
    waypoints: [{ id: 'w1', afterStop: 1, x: 0.35, y: 0.35 }],
    legend: { x: 0.04, y: 0.82, w: 0.4, h: 0.14 },
  });
  assert.equal(v1Normalized.schemaVersion, 2);
  assert.deepEqual(
    v1Normalized.stops.map((s) => s.id),
    ['s1', 's2', 's3'],
  );
  assert.equal(v1Normalized.waypoints[0].afterStopId, 's1');

  // v2 data preserves array order even when a stop is renumbered to 99
  const v2Renumbered = ldar.normalizePathData({
    schemaVersion: 2,
    stops: [
      { id: 's1', number: 1, x: 0.1, y: 0.2, label: 'Wellheads' },
      { id: 's2', number: 99, x: 0.4, y: 0.5, label: 'Separators' },
      { id: 's3', number: 3, x: 0.9, y: 0.8, label: 'Combustor' },
    ],
    waypoints: [
      { id: 'wpA', afterStopId: 's1', x: 0.2, y: 0.3 },
      { id: 'wpB', afterStopId: 's1', x: 0.3, y: 0.4 },
    ],
    legend: { x: 0.04, y: 0.82, w: 0.4, h: 0.14 },
  });
  assert.deepEqual(
    v2Renumbered.stops.map((s) => s.id),
    ['s1', 's2', 's3'],
  );

  // Clicking between Stop 1 (0.1, 0.2) and wpA (0.2, 0.3) must splice BEFORE wpA!
  const clickNearStart = { x: 0.14, y: 0.24 };
  const inferredStart = ldar.inferAfterStop(clickNearStart, v2Renumbered.stops, v2Renumbered.waypoints);
  assert.equal(inferredStart.afterStopId, 's1');
  assert.equal(inferredStart.insertAfterWaypointId, null);
  const withWpStart = ldar.insertWaypointInSegmentOrder(
    v2Renumbered.waypoints,
    v2Renumbered.stops,
    { id: 'wp0', afterStopId: 's1', x: 0.14, y: 0.24 },
    inferredStart.insertAfterWaypointId,
  );
  assert.deepEqual(
    withWpStart.map((w) => w.id),
    ['wp0', 'wpA', 'wpB'],
  );

  // Clicking between wpA (0.2, 0.3) and wpB (0.3, 0.4) must splice BETWEEN wpA and wpB!
  const clickMid = { x: 0.25, y: 0.35 };
  const inferredMid = ldar.inferAfterStop(clickMid, v2Renumbered.stops, withWpStart);
  assert.equal(inferredMid.insertAfterWaypointId, 'wpA');
  const withWpMid = ldar.insertWaypointInSegmentOrder(
    withWpStart,
    v2Renumbered.stops,
    { id: 'wpMid', afterStopId: 's1', x: 0.25, y: 0.35 },
    inferredMid.insertAfterWaypointId,
  );
  assert.deepEqual(
    withWpMid.map((w) => w.id),
    ['wp0', 'wpA', 'wpMid', 'wpB'],
  );

  // Deleting Stop 3 makes Stop 2 the new final stop -> waypoints trailing Stop 2 are pruned
  const waypointsWithS2Trail = [
    ...withWpMid,
    { id: 'wpAfterS2', afterStopId: 's2', x: 0.7, y: 0.7 },
  ];
  const pruned = ldar.pruneWaypointsForStopDelete(v2Renumbered.stops, waypointsWithS2Trail, 's3');
  assert.equal(pruned.some((w) => w.id === 'wpAfterS2'), false);
  assert.equal(pruned.length, 4);

  // offPath stops drop out of tracedPointsSimple & active waypoint handles
  const stopsWithOffPath = v2Renumbered.stops.map((s) =>
    s.id === 's1' ? { ...s, offPath: true } : s,
  );
  const activeWpIds = ldar.getActiveSegmentWaypointIds(stopsWithOffPath, waypointsWithS2Trail);
  assert.equal(activeWpIds.has('wpA'), false);
  assert.equal(activeWpIds.has('wpAfterS2'), true);

  // smoothPathD base cases (0, 1, 2+ points)
  assert.equal(ldar.smoothPathD([], 1000, 800), '');
  assert.equal(ldar.smoothPathD([{ x: 0.5, y: 0.5 }], 1000, 800), 'M 500 400');
  const bezier = ldar.smoothPathD(
    [
      { x: 0.1, y: 0.2 },
      { x: 0.9, y: 0.8 },
    ],
    1000,
    800,
  );
  assert.match(bezier, /^M 100\.00 160\.00 C /);
});

test('PDF extraction, SPCC site plan page detection, rotated title-block text/date detection, and legend wrapText', async () => {
  // 1. Real 3-page PDF extraction via pdf-lib
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([792, 612]);
  doc.addPage([612, 792]);
  const pdfBytes = await doc.save();

  const page2Blob = await ldar.extractPageAsPdf(pdfBytes.buffer, 2);
  const extractedDoc = await PDFDocument.load(await page2Blob.arrayBuffer());
  assert.equal(extractedDoc.getPageCount(), 1);
  assert.deepEqual(extractedDoc.getPage(0).getSize(), { width: 792, height: 612 });
  await assert.rejects(() => ldar.extractPageAsPdf(pdfBytes.buffer, 0), /out of range/);
  await assert.rejects(() => ldar.extractPageAsPdf(pdfBytes.buffer, 4), /out of range/);

  // 2. SPCC site plan detector: divider page advances to figure page
  const mockPdf = {
    numPages: 4,
    async getPage(n) {
      const texts = {
        1: ['Cover Page', 'SPCC Plan'],
        2: ['Figure 1', 'Facility Site Plan'], // < 60 chars divider (150 pts -> advances to page 3)
        3: [' aerial image only '],
        4: ['Appendix A', 'Calculations'],
      };
      return {
        async getTextContent() {
          return { items: (texts[n] || []).map((str) => ({ str })) };
        },
      };
    },
  };
  const detected = await ldar.detectSitePlanInLoadedPdf(mockPdf);
  assert.equal(detected.detectedPage, 3);

  // 3. Title-block text & date lookup on both unrotated and 90-deg rotated viewports
  const unrotatedPage = {
    getViewport() {
      return { width: 1000, height: 800, transform: [1, 0, 0, -1, 0, 800] };
    },
    async getTextContent() {
      return {
        items: [
          { str: '2/1/2020', transform: [1, 0, 0, 14, 100, 700], width: 60, height: 14 }, // near top -> ignored!
          { str: 'FACILITY SITE PLAN', transform: [1, 0, 0, 18, 600, 60], width: 180, height: 18 },
          { str: 'DATE: 10/25/21', transform: [1, 0, 0, 12, 820, 40], width: 90, height: 12 },
        ],
      };
    },
  };
  const titleBox = await ldar.findTextInPdfPage(unrotatedPage, 'FACILITY SITE PLAN');
  assert.ok(titleBox);
  assert.ok(titleBox.x > 0.5 && titleBox.y > 0.85);
  const dateBox = await ldar.findDateInPdfPage(unrotatedPage);
  assert.ok(dateBox);
  assert.equal(dateBox.matchedText, '10/25/21');
  assert.ok(dateBox.x > 0.82 && dateBox.y > 0.9);

  // Rotated 90-degree page where transform[3] === 0
  const rotatedPage = {
    getViewport() {
      // Maps user space (x=50, y=100) into bottom-right viewport (vx=900, vy=750)
      return { width: 1000, height: 800, transform: [0, 1, 1, 0, 800, 700] };
    },
    async getTextContent() {
      return {
        items: [{ str: '06/05/2026', transform: [0, 12, -12, 0, 50, 100], width: 70, height: 12 }],
      };
    },
  };
  const rotatedDate = await ldar.findDateInPdfPage(rotatedPage);
  assert.ok(rotatedDate);
  assert.equal(rotatedDate.matchedText, '06/05/2026');
  assert.ok(rotatedDate.y > 0.85);

  // 4. Shared wrapText for long multi-tank legend entries
  const longTankLabel =
    'View Thief Hatches, Dump Valves, and Tank Piping (for 6x 400 Bbl Steel Crude Oil Storage Tanks and 2x 400 Bbl Steel Produced Water Storage Tanks)';
  const wrapped = ldar.wrapText(longTankLabel, 36);
  assert.ok(wrapped.length >= 4);
  assert.ok(wrapped.every((line) => line.length <= 36));
});

// ============================================================================
// 4. Multi-Reg Deadlines, Leak Lifecycle, DOR Cap & Subpart W GHG Emissions
// ============================================================================
test('multi-regulation leak deadlines, 2-year DOR cap, stage deadlines, and Subpart W Equation W-30 leaking hours', () => {
  // Multi-regulation strictness: CO Reg 7 (5d FAAR) + NM NMED Part 50 (15d Final Repair)
  const strict = ldar.calculateStrictestLeakDeadlines({
    detectedAt: '2026-05-01',
    applicableRegulations: ['EPA NSPS OOOOb', 'CO Reg 7', 'NM NMED Part 50'],
    firstAttemptDate: '2026-05-04',
    repairedDate: '2026-05-10',
    plannedShutdownDate: '2029-01-01', // > 2 years out -> must cap at 730 days!
  });
  assert.equal(strict.faarDays, 5);
  assert.equal(strict.finalRepairDays, 15);
  assert.equal(strict.faarDueDate, '2026-05-06');
  assert.equal(strict.finalRepairDueDate, '2026-05-16');
  assert.equal(strict.confirmationDueDate, '2026-05-25'); // 2026-05-10 + 15d (< 2026-05-04 + 30d)
  assert.equal(strict.dorExtendedDueDate, '2028-04-30'); // 2026-05-01 + 730 days (2028 is leap yr)

  // Planned shutdown within 2 years wins over 730-day max
  const earlyShutdown = ldar.calculateStrictestLeakDeadlines({
    detectedAt: '2026-05-01',
    applicableRegulations: ['EPA NSPS OOOOb'],
    plannedShutdownDate: '2026-11-15',
  });
  assert.equal(earlyShutdown.dorExtendedDueDate, '2026-11-15');

  // getNextActionDeadlineForLeak keeps dor_pending on original Final Repair deadline until approved
  const baseLeak = {
    id: 'lk-1',
    account_id: 'acc-1',
    facility_id: 'fac-100',
    leak_tag_id: 'TAG-01',
    component_type: 'Valve',
    detection_method: 'OGI',
    detected_at: '2026-11-01',
    faar_due_date: '2026-11-16',
    final_repair_due_date: '2026-12-01',
    confirmation_due_date: '2026-12-20',
    dor_extended_due_date: '2027-06-01',
    dor_status: 'pending',
    status: 'dor_pending',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  };
  assert.equal(ldar.getNextActionDeadlineForLeak({ ...baseLeak, status: 'detected' }).label, 'First Attempt (FAAR)');
  assert.equal(ldar.getNextActionDeadlineForLeak(baseLeak).label, 'Final Repair Due');
  assert.equal(ldar.getNextActionDeadlineForLeak(baseLeak).dueDate, '2026-12-01');
  assert.equal(
    ldar.getNextActionDeadlineForLeak({ ...baseLeak, status: 'dor_approved', dor_status: 'approved' }).dueDate,
    '2027-06-01',
  );
  assert.equal(
    ldar.getNextActionDeadlineForLeak({ ...baseLeak, status: 'pending_confirmation' }).label,
    'Confirmation Due',
  );
  assert.equal(
    ldar.getNextActionDeadlineForLeak({ ...baseLeak, status: 'repaired', confirmed_date: '2026-12-05' }).isOverdue,
    false,
  );

  // Subpart W Equation W-30 Calendar-Year Emissions:
  // 1) Carryover leak detected Nov 1, 2025 and repaired Jan 11, 2026 -> 10 days (240 hours) in CY 2026!
  const carryover = ldar.calculateSubpartWLeakPeriodEmissions(
    {
      component_type: 'Valve',
      flow_rate_value: 10,
      flow_rate_unit: 'scfh',
      detected_at: '2025-11-01',
      status: 'repaired',
      repaired_date: '2026-01-11',
      confirmed_date: '2026-01-12',
    },
    2026,
  );
  assert.equal(carryover.activeInPeriod, true);
  assert.equal(carryover.effectiveStartIso, '2026-01-01');
  assert.equal(carryover.effectiveEndIso, '2026-01-11');
  assert.equal(carryover.leakingHours, 240);
  assert.equal(carryover.periodTotalGasScf, 2400);
  assert.ok(carryover.periodCo2eMt < carryover.annualizedMtCo2ePerYear / 30);

  // 2) Same-day survey repair -> minimum 1 hour (not 0 and not 8,760!)
  const sameDay = ldar.calculateSubpartWLeakPeriodEmissions(
    {
      component_type: 'Connector',
      flow_rate_value: 5,
      flow_rate_unit: 'scfh',
      detected_at: '2026-06-15',
      status: 'repaired',
      repaired_date: '2026-06-15',
    },
    2026,
  );
  assert.equal(sameDay.activeInPeriod, true);
  assert.equal(sameDay.leakingHours, 1);

  // 3) Unmitigated leak open all of CY 2026 -> 8,760 hours, matching annualized rate!
  const fullYear = ldar.calculateSubpartWLeakPeriodEmissions(
    {
      component_type: 'Thief Hatch / Tank Vent',
      flow_rate_value: null,
      flow_rate_unit: 'scfh',
      detected_at: '2025-10-01',
      status: 'dor_approved',
      repaired_date: null,
      confirmed_date: null,
    },
    2026,
  );
  assert.equal(fullYear.activeInPeriod, true);
  assert.equal(fullYear.leakingHours, 8760);
  assert.equal(Math.round(fullYear.periodCo2eMt * 100) / 100, fullYear.annualizedMtCo2ePerYear);

  // 4) Leak repaired in 2025 is excluded from CY 2026
  const closedPriorYear = ldar.calculateSubpartWLeakPeriodEmissions(
    {
      component_type: 'Valve',
      flow_rate_value: 10,
      flow_rate_unit: 'scfh',
      detected_at: '2025-08-01',
      status: 'repaired',
      repaired_date: '2025-08-10',
    },
    2026,
  );
  assert.equal(closedPriorYear.activeInPeriod, false);
  assert.equal(closedPriorYear.leakingHours, 0);
});

// ============================================================================
// 5. Schedule Dates, Sub-Facility Split Schedules, Compliance & Shift Prefs
// ============================================================================
test('facility schedule date invariants, compliance buckets, sub-facility split schedules, and daily QA shift prefs', () => {
  // Schedule helper invariants
  assert.deepEqual(
    ldar.computeFacilityLdarScheduleDates({
      frequency: 'monthly',
      lastSurveyDate: '2026-10-01',
    }),
    {
      lastSurveyDate: '2026-10-01',
      nextSurveyDue: '2026-10-31',
      earliestWindowDate: '2026-10-16',
    },
  );
  assert.deepEqual(
    ldar.computeFacilityLdarScheduleDates({
      frequency: 'exempt',
      lastSurveyDate: '2026-10-01',
      manualNextSurveyDue: '2026-12-30',
    }),
    {
      lastSurveyDate: '2026-10-01',
      nextSurveyDue: null,
      earliestWindowDate: null,
    },
  );
  // Manual override close to lastSurveyDate never produces earliestWindowDate < lastSurveyDate or > nextSurveyDue
  const clamped = ldar.computeFacilityLdarScheduleDates({
    frequency: 'quarterly',
    lastSurveyDate: '2026-10-01',
    manualNextSurveyDue: '2026-10-10',
  });
  assert.equal(clamped.nextSurveyDue, '2026-10-10');
  assert.ok(clamped.earliestWindowDate >= '2026-10-01' && clamped.earliestWindowDate <= '2026-10-10');

  // Exempt facility with open leaks still flags urgent & needsRouting
  const exemptWithLeak = ldar.getFacilityLdarCompliance(
    makeFacility({ ldar_survey_frequency: 'exempt', ldar_open_leaks_count: 2 }),
  );
  assert.equal(exemptWithLeak.status, 'exempt');
  assert.equal(exemptWithLeak.isUrgent, true);
  assert.equal(exemptWithLeak.needsRouting, true);

  // Imported ldar_startup_date derives 90-day initial OOOOb deadline when first_prod_date is missing
  const startupFac = ldar.getFacilityLdarCompliance(
    makeFacility({ first_prod_date: null, ldar_startup_date: '2026-11-01' }),
  );
  assert.equal(startupFac.nextDueDate, '2027-01-30');
  assert.equal(startupFac.windowStartDate, '2026-12-01');

  // Sub-facility split schedule evaluation on Map
  const parentWithSubs = makeFacility({
    ldar_survey_frequency: 'quarterly',
    ldar_primary_method: 'OGI',
    ldar_last_survey_date: '2026-10-15',
    ldar_next_survey_due: '2027-01-13',
    ldar_equipment_inventory: {
      sub_facilities: [
        {
          id: 'sub-comp',
          name: 'Compressor Skid',
          frequency: 'monthly',
          method: 'AVO',
          last_survey_date: '2026-10-15',
          next_survey_due: '2026-11-14', // overdue on 2026-12-09!
        },
      ],
    },
  });
  const mapEval = ldar.evaluateFacilityMapStatus({
    facility: parentWithSubs,
    effectiveKind: 'ldar',
    filter: ldar.createDefaultMapFilterState('ldar', false),
    todayIso: '2026-12-09',
  });
  assert.equal(mapEval.bucket, 'overdue');
  assert.equal(mapEval.surveyItems.length, 2);

  // Shift prefs reset QA fields on a new day while keeping inspector & camera
  localStore.clear();
  ldar.saveLdarShiftPrefs('acc-shift', {
    inspectorName: 'Israel',
    equipmentId: 'cam-1',
    cameraModel: 'FLIR GF320',
    cameraSerial: 'SN-123',
    dailyQaMode: 'field_check',
    deltaTF: '8.5',
  });
  const sameDay = ldar.loadLdarShiftPrefs('acc-shift');
  assert.equal(sameDay.inspectorName, 'Israel');
  assert.equal(sameDay.deltaTF, '8.5');

  const rawSaved = JSON.parse(localStore.get('sr_ldar_shift_prefs_acc-shift'));
  rawSaved.qaDate = '2025-01-01';
  localStore.set('sr_ldar_shift_prefs_acc-shift', JSON.stringify(rawSaved));
  const nextDay = ldar.loadLdarShiftPrefs('acc-shift');
  assert.equal(nextDay.inspectorName, 'Israel');
  assert.equal(nextDay.cameraSerial, 'SN-123');
  assert.equal(nextDay.deltaTF, undefined);
});

// ============================================================================
// 6. LDAR Importer Serial Dates, Datetimes, siteKey & CSV Formula Safety
// ============================================================================
test('LDAR importer parses numeric and stringified Excel serial dates/times and normalizes siteKey & CSV formulas', () => {
  // 45427 in Excel 1900 date system = 2024-05-15
  assert.equal(ldar.parseIsoDate(45427), '2024-05-15');
  assert.equal(ldar.parseIsoDate('45427'), '2024-05-15');
  assert.equal(ldar.parseIsoDate('45427.395833'), '2024-05-15');
  assert.equal(ldar.parseIsoDate('5/15/2024'), '2024-05-15');
  assert.equal(ldar.parseIsoDate('05/15/24'), '2024-05-15');
  assert.equal(ldar.parseIsoDate('2024-5-9'), '2024-05-09');
  // Out-of-range bare number must NOT become Safari Year +099999!
  assert.equal(ldar.parseIsoDate('99999'), null);
  assert.equal(ldar.parseIsoDate('12'), null);

  // parseDateTime handles Excel serial datetimes, time fractions, and time-only strings
  const dtSerial = ldar.parseDateTime('45427.3958333333', '2024-05-15');
  assert.ok(dtSerial);
  const dtSerialParsed = new Date(dtSerial);
  assert.equal(dtSerialParsed.getFullYear(), 2024);
  assert.equal(dtSerialParsed.getMonth(), 4);
  assert.equal(dtSerialParsed.getDate(), 15);
  assert.equal(dtSerialParsed.getHours(), 9);
  assert.equal(dtSerialParsed.getMinutes(), 30);

  const dtTimeOnly = ldar.parseDateTime('2:45 PM', '2026-12-09');
  assert.ok(dtTimeOnly);
  const dtTimeParsed = new Date(dtTimeOnly);
  assert.equal(dtTimeParsed.getHours(), 14);
  assert.equal(dtTimeParsed.getMinutes(), 45);

  const dtFraction = ldar.parseDateTime('0.5', '2026-12-09');
  assert.ok(dtFraction);
  assert.equal(new Date(dtFraction).getHours(), 12);

  // siteKey collapses case & whitespace while keeping punctuation distinct
  assert.equal(ldar.siteKey('  Smith   1-24H '), ldar.siteKey('SMITH 1-24H'));
  assert.notEqual(ldar.siteKey('Federal 1-12H'), ldar.siteKey('Federal 11-2H'));

  // OWASP CSV formula injection guard
  const csv = ldar.toCsv(
    [
      ['Leak_Tag_ID', 'Notes', 'Est_Flow_SCFH'],
      ['TAG-1', '- tightened packing, =cmd', 4.9],
      ['TAG-2', '=HYPERLINK("http://evil")', 1.3],
    ],
    new Set([0, 1]),
  );
  assert.match(csv, /"'- tightened packing, =cmd"/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
});

// ============================================================================
// 7. Offline Sync & Media Queue End-to-End LDAR Replay
// ============================================================================
test('offline LDAR survey + inline leaks + media + route stop completion + draft deletion + site plan PDF deduplication', async () => {
  const mock = createMockSupabase();
  const upsertedSurveys = [];
  const upsertedLeaks = [];
  const updatedTables = [];
  const storageUploads = [];
  const rpcCalls = [];

  mock.setDbHandler((op) => {
    if (op.table === 'ldar_surveys' && op.action === 'upsert') {
      upsertedSurveys.push(op.payload);
    } else if (op.table === 'ldar_leaks' && op.action === 'upsert') {
      upsertedLeaks.push(op.payload);
    } else if (op.action === 'update') {
      updatedTables.push({ table: op.table, payload: op.payload, filters: op.filters });
    }
    return { data: op.payload, error: null, count: 1 };
  });
  mock.setStorageHandler((op) => {
    if (op.type === 'storage_upload') storageUploads.push(op);
    return { data: { path: op.path }, error: null };
  });
  mock.setRpcHandler((op) => {
    rpcCalls.push(op);
    return { data: { status: 'completed' }, error: null };
  });

  // 1) Go offline and log a brand-new survey with 2 inline leaks + optical photo + route stop completion
  simulatedOnline = false;

  const leak1Id = ldar.generateOfflineUuid();
  const leak2Id = ldar.generateOfflineUuid();
  for (const [id, tag] of [
    [leak1Id, 'LK-101'],
    [leak2Id, 'LK-102'],
  ]) {
    const leakPayload = {
      account_id: 'acc-1',
      facility_id: 'fac-100',
      survey_id: null, // Null at inline-tag time before new survey is saved!
      leak_tag_id: tag,
      component_type: 'Valve',
      detection_method: 'OGI',
      detected_at: '2026-12-09',
      status: 'detected',
      dor_status: 'none',
    };
    await ldar.enqueueLdarLeakSave({
      accountId: 'acc-1',
      userId: 'auth-user-1',
      facilityId: 'fac-100',
      facilityName: 'Acadian 0806',
      leakId: id,
      surveyId: null,
      payload: leakPayload,
      snapshotLeak: { ...leakPayload, id, created_at: '2026-12-09T12:00:00Z', updated_at: '2026-12-09T12:00:00Z' },
    });
  }

  // Attach an offline optical photo to leak1 (queued with recordId: null during form edit, then linked on save)
  const fakePhotoFile = new File([new Uint8Array([1, 2, 3, 4])], 'leak1-optical.jpg', {
    type: 'image/jpeg',
  });
  const queuedPhoto = await ldar.enqueueLdarMediaUpload({
    accountId: 'acc-1',
    facilityId: 'fac-100',
    recordTable: 'ldar_leaks',
    recordId: null,
    target: 'optical',
    file: fakePhotoFile,
  });
  await ldar.attachRecordIdToQueuedMedia([queuedPhoto.id], leak1Id);

  // Now complete the new survey offline, passing sessionLeakIds: [leak1Id, leak2Id]
  const surveyId = ldar.generateOfflineUuid();
  const surveyPayload = {
    account_id: 'acc-1',
    facility_id: 'fac-100',
    survey_method: 'OGI',
    survey_reason: 'Routine',
    status: 'completed',
    inspector_name: 'Israel',
    survey_date: '2026-12-09',
    started_at: '2026-12-09T14:00:00Z',
    ended_at: '2026-12-09T14:45:00Z',
    daily_qa_completed: true,
    deviated_from_plan: false,
    leaks_found_count: 2,
    leaks_repaired_during_survey: 0,
  };
  await ldar.enqueueLdarSurveySave({
    accountId: 'acc-1',
    userId: 'auth-user-1',
    facilityId: 'fac-100',
    facilityName: 'Acadian 0806',
    surveyId,
    payload: surveyPayload,
    snapshotSurvey: { ...surveyPayload, id: surveyId, created_at: '2026-12-09T14:45:00Z', updated_at: '2026-12-09T14:45:00Z' },
    sessionLeakIds: [leak1Id, leak2Id],
    isNewOfflineRecord: true,
  });

  await ldar.enqueueRouteLdarStopComplete({
    accountId: 'acc-1',
    runId: 'run-ldar-1',
    facilityId: 'fac-100',
    facilityName: 'Acadian 0806',
    surveyId,
    requestId: ldar.generateOfflineUuid(),
  });

  // Verify local cached leaks immediately bound survey_id === surveyId while still offline!
  const offlineMergedLeaks = await ldar.mergeLdarLeaksWithOfflineQueue('acc-1', [], 'fac-100');
  assert.equal(offlineMergedLeaks.length, 2);
  assert.ok(offlineMergedLeaks.every((l) => l.survey_id === surveyId));

  // 2) Also test creating & immediately deleting an offline draft survey -> cancels cleanly with 0 server mutations
  const draftId = ldar.generateOfflineUuid();
  await ldar.enqueueLdarSurveySave({
    accountId: 'acc-1',
    userId: 'auth-user-1',
    facilityId: 'fac-100',
    facilityName: 'Acadian 0806',
    surveyId: draftId,
    payload: { ...surveyPayload, status: 'draft' },
    snapshotSurvey: { ...surveyPayload, id: draftId, status: 'draft', created_at: '2026-12-09T15:00:00Z', updated_at: '2026-12-09T15:00:00Z' },
    sessionLeakIds: [],
    isNewOfflineRecord: true,
  });
  const draftPhoto = await ldar.enqueueLdarMediaUpload({
    accountId: 'acc-1',
    facilityId: 'fac-100',
    recordTable: 'ldar_surveys',
    recordId: draftId,
    target: 'site_photo',
    file: new File([new Uint8Array([9, 9])], 'draft.jpg', { type: 'image/jpeg' }),
  });
  assert.ok(draftPhoto.id);
  await ldar.enqueueLdarSurveyDelete({
    accountId: 'acc-1',
    surveyId: draftId,
    facilityName: 'Acadian 0806',
  });
  const remainingDraftMedia = await ldar.getLdarMediaForRecord(draftId);
  assert.equal(remainingDraftMedia.length, 0);

  // 3) Offline LDAR Site Plan PDF upload deduplication & overlay merger
  const pdfBlob1 = new Blob([new Uint8Array([37, 80, 68, 70])], { type: 'application/pdf' });
  const pdfBlob2 = new Blob([new Uint8Array([37, 80, 68, 70, 45, 49])], { type: 'application/pdf' });
  await ldar.enqueueLdarSitePlanPdfUpload({
    accountId: 'acc-1',
    facilityId: 'fac-100',
    facilityName: 'Acadian 0806',
    storagePath: 'fac-100/site-plan.pdf',
    fileName: 'first.pdf',
    blob: pdfBlob1,
    completedBy: null,
    uploadedAt: '2026-12-09T15:10:00Z',
  });
  await ldar.enqueueLdarSitePlanPdfUpload({
    accountId: 'acc-1',
    facilityId: 'fac-100',
    facilityName: 'Acadian 0806',
    storagePath: 'fac-100/site-plan.pdf',
    fileName: 'replaced.pdf',
    blob: pdfBlob2,
    completedBy: null,
    uploadedAt: '2026-12-09T15:12:00Z',
  });

  const overlaidFacilities = await ldar.mergeFacilitiesWithOfflineQueue('acc-1', [makeFacility()]);
  assert.equal(overlaidFacilities[0].ldar_site_plan_completed, true);
  assert.equal(overlaidFacilities[0].ldar_site_plan_filename, 'replaced.pdf');
  assert.ok(overlaidFacilities[0].ldar_site_plan_url);

  // 4) Go online and flush all queues!
  simulatedOnline = true;
  const flushRes = await ldar.flushAllOfflineQueues({ force: true });
  assert.equal(flushRes.failed, 0);
  assert.equal(flushRes.remaining, 0);

  // Survey 1 upserted, cancelled draft NEVER upserted
  assert.equal(upsertedSurveys.length, 1);
  assert.equal(upsertedSurveys[0].id, surveyId);

  // Both inline leaks upserted WITH survey_id === surveyId!
  assert.equal(upsertedLeaks.length, 2);
  assert.equal(upsertedLeaks[0].survey_id, surveyId);
  assert.equal(upsertedLeaks[1].survey_id, surveyId);

  // Storage received ONLY 1 deduplicated site-plan PDF + 1 leak optical photo (draft photo purged)
  assert.equal(storageUploads.length, 2);
  assert.ok(storageUploads.some((u) => u.path === 'fac-100/site-plan.pdf'));
  assert.ok(storageUploads.some((u) => u.path.includes('/leaks/fac-100/') && u.path.endsWith('-optical.jpg')));

  // Site plan facility update populated ldar_site_plan_completed_by from auth.getUser()
  const sitePlanFacilityUpdate = updatedTables.find(
    (u) => u.table === 'facilities' && u.payload?.ldar_site_plan_filename === 'replaced.pdf',
  );
  assert.ok(sitePlanFacilityUpdate);
  assert.equal(sitePlanFacilityUpdate.payload.ldar_site_plan_completed_by, 'auth-user-1');

  // Route LDAR stop completion RPC ran AFTER parent survey landed
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].fn, 'complete_ldar_route_stop');
  assert.equal(rpcCalls[0].args.target_survey_id, surveyId);
});

// ============================================================================
// 8. Source & Migration Regression Guards
// ============================================================================
test('LDAR component and SQL migration source guards remain intact', async () => {
  const [
    editorSrc,
    surveyModalSrc,
    leakModalSrc,
    importModalSrc,
    bulkModalSrc,
    migrationSrc,
  ] = await Promise.all([
    readFile(join(root, 'src/components/LDARObservationPathEditor.tsx'), 'utf8'),
    readFile(join(root, 'src/components/LDARSurveyModal.tsx'), 'utf8'),
    readFile(join(root, 'src/components/LDARLeakModal.tsx'), 'utf8'),
    readFile(join(root, 'src/components/LDARImportModal.tsx'), 'utf8'),
    readFile(join(root, 'src/components/LDARBulkActionsModal.tsx'), 'utf8'),
    readFile(
      join(root, 'supabase/migrations/20261209170000_ldar_schedule_rollup_and_storage_rls.sql'),
      'utf8',
    ),
  ]);

  // Legend title double-click editable in edit mode
  assert.match(editorSrc, /pointerEvents=\{isEditMode \? 'auto' : 'none'\}/);
  // AI Regenerate preserves custom overrides & dates
  assert.match(editorSrc, /const aiData = normalizePathData\(\{\s*\.\.\.pathData,/);

  // Survey modal uses account timezone conversion, safe media cancel ref, and non-resetting equipment ref
  assert.match(surveyModalSrc, /zonedPartsToInstant\(surveyDate,/);
  assert.match(surveyModalSrc, /didAutoSelectEquipmentRef/);
  assert.match(surveyModalSrc, /sessionEnqueuedMediaIdsRef/);

  // Leak modal clears invalidated repaired_date on Failed Confirmation rework
  assert.match(leakModalSrc, /if \(overrides\?\.confirmationPassedOverride === false\)/);

  // Importer paginates with deterministic ORDER BY id
  assert.match(importModalSrc, /\.order\('id', \{ ascending: true \}\)/);

  // Bulk schedule modal defaults frequency and method to '__keep__'
  assert.match(bulkModalSrc, /useState<LDARSurveyFrequency \| '__keep__'>\('__keep__'\)/);
  assert.match(bulkModalSrc, /useState<LDARSurveyMethod \| '__keep__'>\('__keep__'\)/);

  // SQL migration enforces frequency trigger, sub-facility isolation, invoice check, and storage RLS
  assert.match(migrationSrc, /CREATE TRIGGER trg_facilities_ldar_frequency_schedule/);
  assert.match(migrationSrc, /NULLIF\(btrim\(s\.sub_facility_name\), ''\) IS NULL/);
  assert.match(migrationSrc, /ADD CONSTRAINT facilities_ldar_paid_requires_invoiced/);
  assert.match(migrationSrc, /ldar_can_write_storage_object\(name\)/);
});

// ============================================================================
// 9. Dual OGI + AVO Compliance Clocks & Annual EPA Filing Deadlines
// ============================================================================
test('independent 90-day OGI and 60-day AVO clocks, map pin dual items, and annual EPA filing countdowns', () => {
  assert.equal(
    ldar.resolveEffectiveAvoFrequency(makeFacility({ ldar_applicable_regulations: ['EPA NSPS OOOOb'] })),
    'bi_monthly',
  );
  assert.equal(
    ldar.resolveEffectiveAvoFrequency(makeFacility({ ldar_applicable_regulations: ['NM OCD Rule 27'] })),
    'monthly',
  );
  assert.equal(
    ldar.resolveEffectiveAvoFrequency(
      makeFacility({ first_prod_date: '2019-05-01', ldar_applicable_regulations: ['EPA NSPS OOOOa'] }),
    ),
    null,
  );
  assert.equal(
    ldar.resolveEffectiveAvoFrequency(
      makeFacility({ ldar_primary_method: 'AVO', ldar_applicable_regulations: ['EPA NSPS OOOOb'] }),
    ),
    null,
  );
  assert.equal(
    ldar.resolveEffectiveAvoFrequency(
      makeFacility({ ldar_avo_frequency: 'none', ldar_applicable_regulations: ['EPA NSPS OOOOb'] }),
    ),
    null,
  );

  // When 90d OGI is far out (+75d) but 60d AVO is overdue (-3d), compliance surfaces AVO Overdue & needsRouting
  const today = ldar.getTodayInAccountTimeZone();
  const futureOgi = ldar.addDaysToIso(today, 75);
  const overdueAvo = ldar.addDaysToIso(today, -3);
  const dualFac = makeFacility({
    ldar_last_survey_date: ldar.addDaysToIso(today, -15),
    ldar_next_survey_due: futureOgi,
    ldar_last_avo_date: ldar.addDaysToIso(today, -63),
    ldar_next_avo_due: overdueAvo,
  });
  const dualComp = ldar.getFacilityLdarCompliance(dualFac);
  assert.equal(dualComp.status, 'overdue');
  assert.match(dualComp.label, /^AVO Overdue/);
  assert.equal(dualComp.needsRouting, true);
  assert.equal(dualComp.nextDueDate, futureOgi);
  assert.equal(dualComp.nextAvoDueDate, overdueAvo);

  // Map status evaluator includes both OGI Survey and AVO Walk-Around items
  const dualMap = ldar.evaluateFacilityMapStatus({
    facility: dualFac,
    effectiveKind: 'ldar',
    filter: ldar.createDefaultMapFilterState('ldar', false),
    todayIso: today,
  });
  assert.equal(dualMap.bucket, 'overdue');
  assert.equal(dualMap.surveyItems.length, 2);
  assert.ok(dualMap.surveyItems.some((item) => item.title === 'AVO Walk-Around'));

  // Annual EPA report deadlines include sold pads that hold reporting-period survey history
  const filings = ldar.getAccountAnnualLdarReportDeadlines(
    [
      makeFacility({ ldar_applicable_regulations: ['EPA NSPS OOOOb'] }),
      makeFacility({
        id: 'sold-oa',
        status: 'sold',
        first_prod_date: '2018-04-01',
        ldar_applicable_regulations: ['EPA NSPS OOOOa'],
        ldar_last_survey_date: '2026-06-10',
      }),
    ],
    '2026-12-10',
  );
  assert.equal(filings.length, 3);
  assert.equal(filings[0].id, 'subpart_w');
  assert.equal(filings[0].dueDateIso, '2027-03-31');
  assert.equal(filings[0].appliesToAccount, true);
  assert.equal(filings[1].id, 'cedri_oooob');
  assert.equal(filings[1].dueDateIso, '2027-08-04');
  assert.equal(filings[2].id, 'cedri_ooooa');
  assert.equal(filings[2].dueDateIso, '2027-10-30');
  assert.equal(filings[2].appliesToAccount, true);
});

test.after(async () => {
  await rm(workDir, { recursive: true, force: true });
});
