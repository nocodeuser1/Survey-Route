import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const workDir = await mkdtemp(join(tmpdir(), 'survey-route-offline-test-'));

// Bundle the real TypeScript offline engine + LDAR media queue + OSRM fallback
// with a controllable supabase mock so tests execute real runtime code without
// touching network or any real Supabase project.
const mockSupabaseSource = `
export const supabase = {
  auth: {
    async getSession() {
      return globalThis.__mockSupabase.getSession();
    },
    async refreshSession() {
      return globalThis.__mockSupabase.refreshSession();
    },
  },
  from(table) {
    const op = { type: 'db', table, action: 'select', payload: null, filters: [] };
    const builder = {
      select() { return builder; },
      eq(col, val) { op.filters.push(['eq', col, val]); return builder; },
      in(col, vals) { op.filters.push(['in', col, vals]); return builder; },
      order() { return builder; },
      limit() { return builder; },
      maybeSingle() { op.single = true; return builder; },
      single() { op.single = true; return builder; },
      upsert(payload) { op.action = 'upsert'; op.payload = payload; return builder; },
      insert(payload) { op.action = 'insert'; op.payload = payload; return builder; },
      update(payload) { op.action = 'update'; op.payload = payload; return builder; },
      delete() { op.action = 'delete'; return builder; },
      then(resolve, reject) {
        return Promise.resolve(globalThis.__mockSupabase.handleDb(op)).then(resolve, reject);
      },
    };
    return builder;
  },
  rpc(fn, args) {
    return Promise.resolve(globalThis.__mockSupabase.handleRpc({ type: 'rpc', fn, args }));
  },
  storage: {
    from(bucket) {
      return {
        async upload(path, blob, opts) {
          return globalThis.__mockSupabase.handleStorage({
            type: 'storage_upload',
            bucket,
            path,
            size: blob?.size ?? 0,
            opts,
          });
        },
        async remove(paths) {
          return globalThis.__mockSupabase.handleStorage({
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

const bundlePath = join(workDir, 'offline-harness.mjs');
await build({
  stdin: {
    contents: `
      export * from './src/lib/offlineSyncEngine.ts';
      export * from './src/lib/ldarOfflineMedia.ts';
      export * from './src/services/osrm.ts';
    `,
    resolveDir: root,
    loader: 'ts',
  },
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  plugins: [
    {
      name: 'mock-supabase',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^\.\/supabase$/ }, () => ({
          path: 'mock-supabase',
          namespace: 'mock',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: mockSupabaseSource,
          loader: 'js',
        }));
      },
    },
  ],
});

// Control navigator.onLine cleanly inside Node tests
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
  globalThis.URL.createObjectURL = () => 'blob:synthetic-test-url';
}
if (typeof globalThis.URL.revokeObjectURL !== 'function') {
  globalThis.URL.revokeObjectURL = () => {};
}

function createMockSupabase() {
  const ops = [];
  let session = {
    access_token: 'tok',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  let dbHandler = () => ({ data: null, error: null });
  let rpcHandler = () => ({ data: { id: 'rpc-id' }, error: null });
  let storageHandler = () => ({ data: { path: 'ok' }, error: null });

  const mock = {
    ops,
    setSession(next) {
      session = next;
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
  globalThis.__mockSupabase = mock;
  return mock;
}

const engine = await import(pathToFileURL(bundlePath).href);

async function drainEverything() {
  const summary = await engine.getOfflineQueueSummary();
  for (const item of summary.items) {
    await engine.discardOfflineItem(item.source, item.id);
  }
}

test.after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

test('SPCC inspection draft, photos, signage, completion & route stop sync in strict dependency order', async () => {
  const mock = createMockSupabase();
  await drainEverything();

  simulatedOnline = false;
  const accountId = 'acc-1';
  const facilityId = 'fac-1';
  const inspectionId = engine.generateOfflineUuid();

  // 1. Save draft offline
  await engine.enqueueInspectionSave({
    accountId,
    facilityId,
    facilityName: 'Pad Alpha',
    inspectionId,
    inspectionData: {
      id: inspectionId,
      account_id: accountId,
      facility_id: facilityId,
      status: 'draft',
      responses: [{ question_id: 'q1', answer: 'yes' }],
    },
    snapshotInspection: {
      id: inspectionId,
      account_id: accountId,
      facility_id: facilityId,
      user_id: 'u-1',
      conducted_at: '2026-11-30T15:00:00Z',
      inspector_name: 'Jane Inspector',
      responses: [{ question_id: 'q1', answer: 'yes' }],
      signature_data: 'data:image/png;base64,AAA',
      status: 'draft',
      flagged_items_count: 0,
      actions_count: 0,
      created_at: '2026-11-30T15:00:00Z',
      updated_at: '2026-11-30T15:00:00Z',
    },
  });

  // 2. Queue 2 photos + 1 facility signage offline
  const jpegBlob = new Blob(['fake-jpeg-bytes'], { type: 'image/jpeg' });
  const { photo: photo1 } = await engine.enqueueInspectionPhoto({
    accountId,
    facilityId,
    facilityName: 'Pad Alpha',
    inspectionId,
    questionId: 'q1',
    fileName: 'tank-1.jpg',
    blob: jpegBlob,
  });
  const { photo: photo2 } = await engine.enqueueInspectionPhoto({
    accountId,
    facilityId,
    facilityName: 'Pad Alpha',
    inspectionId,
    questionId: 'q1',
    fileName: 'tank-2.jpg',
    blob: jpegBlob,
  });
  const { photo: signage } = await engine.enqueueInspectionSignage({
    accountId,
    facilityId,
    facilityName: 'Pad Alpha',
    inspectionId,
    blob: jpegBlob,
  });

  assert.ok(photo1.photo_url.startsWith(`${inspectionId}/`), 'photo path must start with inspection UUID');
  assert.ok(signage.photo_url.startsWith(`${inspectionId}/`), 'signage path must start with inspection UUID');

  // 3. Complete the inspection (coalesces over draft mutation) + complete route stop
  await engine.enqueueInspectionSave({
    accountId,
    facilityId,
    facilityName: 'Pad Alpha',
    inspectionId,
    inspectionData: {
      id: inspectionId,
      account_id: accountId,
      facility_id: facilityId,
      status: 'completed',
      responses: [{ question_id: 'q1', answer: 'yes' }],
    },
    snapshotInspection: {
      id: inspectionId,
      account_id: accountId,
      facility_id: facilityId,
      user_id: 'u-1',
      conducted_at: '2026-11-30T15:05:00Z',
      inspector_name: 'Jane Inspector',
      responses: [{ question_id: 'q1', answer: 'yes' }],
      signature_data: 'data:image/png;base64,AAA',
      status: 'completed',
      flagged_items_count: 0,
      actions_count: 0,
      created_at: '2026-11-30T15:00:00Z',
      updated_at: '2026-11-30T15:05:00Z',
    },
  });

  await engine.enqueueRouteInspectionStopComplete({
    accountId,
    runId: 'run-1',
    facilityId,
    facilityName: 'Pad Alpha',
    source: 'inspection',
    sourceRecordId: inspectionId,
    requestId: 'req-stop-1',
  });

  const beforeSummary = await engine.getOfflineQueueSummary(accountId);
  assert.equal(beforeSummary.pendingForms, 2, 'coalesced inspection upsert + route stop completion');
  assert.equal(beforeSummary.pendingMedia, 3, '2 photos + 1 signage queued');

  // Server refresh while offline must still show the completed offline inspection
  const merged = await engine.mergeInspectionsWithOfflineQueue(accountId, []);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, inspectionId);
  assert.equal(merged[0].status, 'completed');

  // 4. Come back online and flush
  simulatedOnline = true;
  const result = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(result.syncedMutations, 2);
  assert.equal(result.syncedMedia, 3);
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);

  // Verify strict execution order:
  // inspections.upsert BEFORE storage upload BEFORE inspection_photos.upsert BEFORE complete_inspection_route_stop RPC
  const idxInspectionUpsert = mock.ops.findIndex(
    (o) => o.type === 'db' && o.table === 'inspections' && o.action === 'upsert',
  );
  const idxFirstStorageUpload = mock.ops.findIndex(
    (o) => o.type === 'storage_upload' && o.bucket === 'inspection-photos',
  );
  const idxLastPhotoRowUpsert = mock.ops.findLastIndex(
    (o) => o.type === 'db' && o.table === 'inspection_photos' && o.action === 'upsert',
  );
  const idxStopRpc = mock.ops.findIndex(
    (o) => o.type === 'rpc' && o.fn === 'complete_inspection_route_stop',
  );

  assert.ok(idxInspectionUpsert >= 0, 'inspection upserted');
  assert.ok(idxFirstStorageUpload > idxInspectionUpsert, 'photos upload only AFTER inspection row exists');
  assert.ok(idxLastPhotoRowUpsert > idxFirstStorageUpload, 'photo metadata upserted after upload');
  assert.ok(idxStopRpc > idxLastPhotoRowUpsert, 'route stop RPC runs after inspection and photos land');
  assert.equal(mock.ops[idxInspectionUpsert].payload.status, 'completed');
  assert.ok(photo2.id);
});

test('LDAR parent failure blocks child leak & media without burning retries or losing data', async () => {
  const mock = createMockSupabase();
  await drainEverything();

  simulatedOnline = false;
  const accountId = 'acc-ldar';
  const facilityId = 'fac-ldar';
  const surveyId = engine.generateOfflineUuid();
  const leakId = engine.generateOfflineUuid();

  await engine.enqueueLdarSurveySave({
    accountId,
    userId: 'u-1',
    facilityId,
    facilityName: 'Compressor 4',
    surveyId,
    payload: { id: surveyId, account_id: accountId, facility_id: facilityId },
    snapshotSurvey: {
      id: surveyId,
      account_id: accountId,
      facility_id: facilityId,
      survey_date: '2026-11-30',
      created_at: '2026-11-30T15:00:00Z',
    },
  });

  await engine.enqueueLdarLeakSave({
    accountId,
    userId: 'u-1',
    facilityId,
    facilityName: 'Compressor 4',
    leakId,
    surveyId,
    payload: { id: leakId, survey_id: surveyId, account_id: accountId, facility_id: facilityId },
    snapshotLeak: {
      id: leakId,
      survey_id: surveyId,
      account_id: accountId,
      facility_id: facilityId,
      detected_at: '2026-11-30T15:01:00Z',
      status: 'open',
      created_at: '2026-11-30T15:01:00Z',
    },
  });

  const mediaFile = new File(['ir-image'], 'ir.jpg', { type: 'image/jpeg' });
  const queuedMedia = await engine.enqueueLdarMediaUpload({
    accountId,
    facilityId,
    recordTable: 'ldar_leaks',
    recordId: leakId,
    target: 'ir_photo',
    file: mediaFile,
  });

  // Fail ldar_surveys upsert on first attempt
  mock.setDbHandler((op) => {
    if (op.table === 'ldar_surveys' && op.action === 'upsert') {
      return { data: null, error: { code: '50000', message: 'Temporary database lock' } };
    }
    return { data: null, error: null };
  });

  simulatedOnline = true;
  const firstFlush = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(firstFlush.failed, 1);
  assert.equal(firstFlush.remaining, 3, 'survey, leak, and media must all remain preserved');

  // Verify neither ldar_leaks nor ldar-media storage was attempted while survey failed
  assert.equal(
    mock.ops.filter((o) => o.table === 'ldar_leaks').length,
    0,
    'child leak must wait for parent survey',
  );
  assert.equal(
    mock.ops.filter((o) => o.type === 'storage_upload' && o.bucket === 'ldar-media').length,
    0,
    'child LDAR media must wait for blocked parent leak',
  );

  // Recover DB and retry
  mock.setDbHandler(() => ({ data: null, error: null }));
  const secondFlush = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(secondFlush.syncedMutations, 2);
  assert.equal(secondFlush.syncedLdarMedia, 1);
  assert.equal(secondFlush.remaining, 0);
  assert.ok(queuedMedia.id);
});

test('Zero data loss: repeated failures mark items failed (never deleted) and support backup export + retry', async () => {
  const mock = createMockSupabase();
  await drainEverything();

  simulatedOnline = false;
  const accountId = 'acc-fail';
  await engine.enqueueFacilityPatch({
    accountId,
    facilityId: 'fac-fail',
    facilityName: 'Well Pad Z',
    patch: { photos_taken: true },
  });
  await engine.enqueueFacilityPatch({
    accountId,
    facilityId: 'fac-fail',
    facilityName: 'Well Pad Z',
    patch: { field_visit_date: '2026-11-30' },
  });

  // Verify two patches to same facility coalesced cleanly with both fields kept
  const mergedFacs = await engine.mergeFacilitiesWithOfflineQueue(accountId, [
    { id: 'fac-fail', name: 'Well Pad Z', photos_taken: false, field_visit_date: null },
  ]);
  assert.equal(mergedFacs[0].photos_taken, true);
  assert.equal(mergedFacs[0].field_visit_date, '2026-11-30');

  // Force persistent server error past MAX_AUTO_RETRIES (8)
  mock.setDbHandler(() => ({ data: null, error: { code: '42501', message: 'Policy rejected temporarily' } }));
  simulatedOnline = true;

  for (let i = 0; i < 9; i++) {
    await engine.flushAllOfflineQueues({ force: true });
  }

  const failedSummary = await engine.getOfflineQueueSummary(accountId);
  assert.equal(failedSummary.totalPending, 1, 'failed item must NEVER be dropped');
  assert.equal(failedSummary.failedCount, 1);
  assert.equal(failedSummary.items[0].status, 'failed');
  assert.match(failedSummary.items[0].lastError || '', /Policy rejected/);

  // Export JSON backup
  const backupJson = await engine.exportOfflineQueueBackupJson(accountId);
  const parsed = JSON.parse(backupJson);
  assert.equal(parsed.mutations.length, 1);
  assert.equal(parsed.mutations[0].payload.patch.photos_taken, true);
  assert.equal(parsed.mutations[0].payload.patch.field_visit_date, '2026-11-30');

  // Clear error and retry all failed
  mock.setDbHandler(() => ({ data: null, error: null }));
  await engine.retryAllFailedOfflineItems();

  const finalSummary = await engine.getOfflineQueueSummary(accountId);
  assert.equal(finalSummary.totalPending, 0);
  assert.equal(finalSummary.failedCount, 0);
});

test('Expired auth pauses sync with authRequired flag while preserving all queued records', async () => {
  const mock = createMockSupabase();
  await drainEverything();

  simulatedOnline = false;
  await engine.enqueueFacilityPatch({
    accountId: 'acc-auth',
    facilityId: 'fac-auth',
    patch: { photos_taken: true },
  });

  mock.setSession(null);
  simulatedOnline = true;
  const paused = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(paused.authRequired, true);
  assert.equal(paused.remaining, 1);
  assert.equal(mock.ops.length, 0, 'no DB writes attempted while unauthenticated');

  const summary = await engine.getOfflineQueueSummary('acc-auth');
  assert.equal(summary.authRequired, true);
  assert.equal(summary.totalPending, 1);

  // User signs back in
  mock.setSession({
    access_token: 'fresh-tok',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  const resumed = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(resumed.authRequired, false);
  assert.equal(resumed.syncedMutations, 1);
  assert.equal(resumed.remaining, 0);
});

test('isOfflineOrNetworkError distinguishes transport errors from PostgREST/application errors', () => {
  simulatedOnline = true;
  assert.equal(engine.isOfflineOrNetworkError(new TypeError('Failed to fetch')), true);
  assert.equal(engine.isOfflineOrNetworkError(new TypeError('Load failed')), true);
  assert.equal(engine.isOfflineOrNetworkError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(engine.isOfflineOrNetworkError({ code: 'PGRST116', message: 'Row not found' }), false);
  assert.equal(engine.isOfflineOrNetworkError({ code: '42501', message: 'permission denied' }), false);
  assert.equal(engine.isOfflineOrNetworkError(new Error('Mock save failure')), false);
  assert.equal(engine.isOfflineOrNetworkError(new Error('upload failed')), false);

  simulatedOnline = false;
  assert.equal(engine.isOfflineOrNetworkError(new Error('anything while offline')), true);
  simulatedOnline = true;
});

test('OSRM service falls back to Haversine estimates offline without failing', async () => {
  simulatedOnline = false;
  const coords = [
    { latitude: 31.9973, longitude: -102.0779 }, // Midland TX
    { latitude: 31.8457, longitude: -102.3676 }, // Odessa TX (~20 mi)
  ];

  const matrix = await engine.calculateDistanceMatrix(coords);
  assert.equal(matrix.durations.length, 2);
  assert.equal(matrix.distances[0][0], 0);
  assert.ok(matrix.distances[0][1] > 15 && matrix.distances[0][1] < 45, 'reasonable road distance in miles');
  assert.ok(matrix.durations[0][1] > 15 && matrix.durations[0][1] < 90, 'reasonable travel duration in minutes');

  const geom = await engine.getRouteGeometry(coords);
  assert.equal(geom, null);
  simulatedOnline = true;
});

test('Service worker caches manifest/icons and handles Background Sync for offline queues', async () => {
  const swSource = await readFile(join(root, 'public/sw.js'), 'utf8');
  assert.match(swSource, /const BUILD_VERSION = '__SURVEY_ROUTE_BUILD__'/);
  assert.match(swSource, /GET_BUILD_VERSION/);
  assert.match(swSource, /SKIP_WAITING/);
  assert.match(swSource, /\/manifest\.webmanifest/);
  assert.match(swSource, /\/icons\/icon-192\.png/);
  assert.match(swSource, /webmanifest/);
  assert.match(swSource, /addEventListener\('sync'/);
  assert.match(swSource, /survey-route-offline-sync/);
  assert.match(swSource, /FLUSH_OFFLINE_SYNC/);
});
