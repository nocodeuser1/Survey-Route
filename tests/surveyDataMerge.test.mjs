import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  applyQueuedSurveyDataEntry,
  mergeQueuedSurveyDataEntries,
  mergeQueuedSurveyDataPayload,
  unionSurveyPhotos,
} from '../src/lib/surveyDataMerge.ts';

const base64 = (tag) => `data:image/jpeg;base64,${Buffer.from(`jpeg-bytes-${tag}`).toString('base64')}`;
const photo = (id, extra = {}) => ({ id, url: base64(id), caption: `caption ${id}`, ...extra });
const uploaded = (id) => ({ id, path: `acct/fac/${id}.jpg`, caption: `caption ${id}` });

// ── Pure merge rules ────────────────────────────────────────────────────────

test('unionSurveyPhotos keeps earlier photos first and dedupes by id', () => {
  const merged = unionSurveyPhotos([photo('a'), photo('b')], [photo('b', { caption: 'later' }), photo('c')]);
  assert.deepEqual(merged.map(p => p.id), ['a', 'b', 'c']);
  assert.equal(merged[1].caption, 'caption b', 'earlier copy of a duplicate wins');
});

test('unionSurveyPhotos prefers the uploaded copy of a photo, in place', () => {
  const merged = unionSurveyPhotos([photo('a'), photo('b')], [uploaded('a')]);
  assert.deepEqual(merged.map(p => p.id), ['a', 'b']);
  assert.equal(merged[0].path, 'acct/fac/a.jpg');
  assert.equal(merged[0].url, undefined);
  // ...but never swaps an uploaded copy back to base64.
  const kept = unionSurveyPhotos([uploaded('a')], [photo('a')]);
  assert.equal(kept[0].path, 'acct/fac/a.jpg');
});

test('unionSurveyPhotos handles legacy id-less photos and junk input', () => {
  const legacy = { url: base64('old'), timestamp: '2026-01-01T00:00:00.000Z' };
  const merged = unionSurveyPhotos([legacy, null, 'x'], [{ ...legacy }, photo('n')]);
  assert.equal(merged.length, 2);
  assert.deepEqual(unionSurveyPhotos(null, undefined), []);
  assert.deepEqual(unionSurveyPhotos('not an array', [photo('z')]).map(p => p.id), ['z']);
});

test('queued saves for the same field: photos union, later value wins', () => {
  const handsFree = [
    { field_id: 'f1', value: 'old answer', keep_value: true, photos: [photo('p1')], completed_at: 't1' },
    { field_id: 'f2', value: 'spoken', photos: [photo('p2')], completed_at: 't1' },
  ];
  const form = [
    { existingId: 'row-1', field_id: 'f1', value: 'form answer', completed_at: 't2' },
    { field_id: 'f2', value: 'typed', completed_at: 't2' },
    { field_id: 'f3', value: true, completed_at: 't2' },
  ];
  const merged = mergeQueuedSurveyDataEntries(handsFree, form);
  assert.deepEqual(merged.map(e => e.field_id), ['f1', 'f2', 'f3']);
  assert.deepEqual(merged[0], {
    existingId: 'row-1',
    field_id: 'f1',
    value: 'form answer',
    photos: [photo('p1')],
    completed_at: 't2',
  });
  assert.equal(merged[1].value, 'typed');
  assert.deepEqual(merged[1].photos.map(p => p.id), ['p2'], 'a later save without photos keeps the earlier ones');
  assert.equal(merged[2].photos, undefined, 'fields that never had photos stay photo-less');
});

test('a later photo-only save keeps the earlier value and adds its photos', () => {
  const [merged] = mergeQueuedSurveyDataEntries(
    [{ field_id: 'f1', value: 'typed', photos: [photo('p1')], completed_at: 't1' }],
    [{ field_id: 'f1', value: null, keep_value: true, photos: [photo('p1'), photo('p2')], completed_at: 't2' }],
  );
  assert.equal(merged.value, 'typed');
  assert.equal(merged.keep_value, undefined, 'the merged save still writes the earlier value');
  assert.equal(merged.completed_at, 't2');
  assert.deepEqual(merged.photos.map(p => p.id), ['p1', 'p2']);

  const [bothPhotoOnly] = mergeQueuedSurveyDataEntries(
    [{ field_id: 'f1', value: 'stale', keep_value: true, photos: [photo('p1')], completed_at: 't1' }],
    [{ field_id: 'f1', value: 'stale', keep_value: true, photos: [photo('p2')], completed_at: 't2' }],
  );
  assert.equal(bothPhotoOnly.keep_value, true);
});

test('mergeQueuedSurveyDataPayload: newer metadata, merged entries', () => {
  const merged = mergeQueuedSurveyDataPayload(
    { facilityId: 'fac', userId: 'u1', entries: [{ field_id: 'f1', value: 1, photos: [photo('p1')], completed_at: 't1' }] },
    { facilityId: 'fac', userId: 'u2', entries: [{ field_id: 'f1', value: 2, completed_at: 't2' }] },
  );
  assert.equal(merged.userId, 'u2');
  assert.deepEqual(merged.entries, [{ existingId: null, field_id: 'f1', value: 2, photos: [photo('p1')], completed_at: 't2' }]);
});

test('applyQueuedSurveyDataEntry adds photos to the row and respects keep_value', () => {
  const row = { value: 'server', photos: [photo('s1')] };
  const photoOnly = applyQueuedSurveyDataEntry(row, { field_id: 'f', value: 'x', keep_value: true, photos: [photo('q1')], completed_at: 't' });
  assert.equal(photoOnly.writesValue, false);
  assert.equal(photoOnly.value, 'server');
  assert.deepEqual(photoOnly.photos.map(p => p.id), ['s1', 'q1']);

  const valueOnly = applyQueuedSurveyDataEntry(row, { field_id: 'f', value: 'new', completed_at: 't' });
  assert.equal(valueOnly.writesPhotos, false);
  assert.equal(valueOnly.value, 'new');
  assert.deepEqual(valueOnly.photos, row.photos);

  const noRow = applyQueuedSurveyDataEntry(null, { field_id: 'f', value: undefined, completed_at: 't' });
  assert.equal(noRow.value, null);
  assert.equal(noRow.photos, null);
});

// ── Offline queue coalescing + replay (real engine, mocked Supabase) ────────

const root = resolve(import.meta.dirname, '..');
const workDir = await mkdtemp(join(tmpdir(), 'survey-route-survey-merge-test-'));
test.after(() => rm(workDir, { recursive: true, force: true }));

const bundlePath = join(workDir, 'engine.mjs');
await build({
  stdin: { contents: `export * from './src/lib/offlineSyncEngine.ts';`, resolveDir: root, loader: 'ts' },
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
  plugins: [{
    name: 'mock-supabase',
    setup(b) {
      b.onResolve({ filter: /^\.\/supabase$/ }, () => ({ path: 'mock-supabase', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
        loader: 'js',
        contents: `
          const m = () => globalThis.__mock;
          export const supabase = {
            auth: {
              async getSession() { return { data: { session: { access_token: 't', expires_at: Math.floor(Date.now() / 1000) + 3600 } }, error: null }; },
              async refreshSession() { return this.getSession(); },
            },
            from(table) {
              const op = { table, action: 'select', columns: null, payload: null, filters: [] };
              const q = {
                select(cols) { op.columns = cols; return q; },
                eq(c, v) { op.filters.push([c, v]); return q; },
                in() { return q; }, order() { return q; }, limit() { return q; },
                maybeSingle() { return q; }, single() { return q; },
                insert(p) { op.action = 'insert'; op.payload = p; return q; },
                update(p) { op.action = 'update'; op.payload = p; return q; },
                upsert(p) { op.action = 'upsert'; op.payload = p; return q; },
                delete() { op.action = 'delete'; return q; },
                then(res, rej) { return Promise.resolve(m().db(op)).then(res, rej); },
              };
              return q;
            },
            rpc() { return Promise.resolve({ data: null, error: null }); },
            storage: {
              from(bucket) {
                return {
                  async upload(path, blob, opts) { return m().upload({ bucket, path, size: blob.size, type: blob.type, opts }); },
                  async remove() { return { data: null, error: null }; },
                  async createSignedUrl(path) { return { data: { signedUrl: 'https://signed.local/' + bucket + '/' + path }, error: null }; },
                };
              },
            },
          };
        `,
      }));
    },
  }],
});

let online = true;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { get onLine() { return online; } } });

const engine = await import(pathToFileURL(bundlePath).href);

function mockServer({ uploadError = null, rows = {} } = {}) {
  const state = { rows: structuredClone(rows), uploads: [], writes: [] };
  globalThis.__mock = {
    db(op) {
      if (op.table !== 'facility_survey_data') return { data: null, error: null };
      const fieldId = op.filters.find(([c]) => c === 'field_id')?.[1];
      if (op.action === 'select') return { data: state.rows[fieldId] ?? null, error: null };
      state.writes.push({ action: op.action, fieldId, payload: op.payload });
      if (op.action === 'update') {
        const row = Object.values(state.rows).find(r => r.id === op.filters.find(([c]) => c === 'id')?.[1]);
        Object.assign(row, op.payload);
      } else if (op.action === 'insert') {
        state.rows[op.payload.field_id] = { id: `new-${op.payload.field_id}`, ...op.payload };
      }
      return { data: null, error: null };
    },
    upload(req) {
      state.uploads.push(req);
      return { data: uploadError ? null : { path: req.path }, error: uploadError };
    },
  };
  return state;
}

async function queueHandsFreeThenForm() {
  const common = {
    accountId: 'acct-1',
    facilityId: 'fac-1',
    facilityName: 'Pad 7',
    surveyTypeId: 'type-1',
    surveyTypeName: 'Walkdown',
    userId: 'user-1',
  };
  await engine.enqueueFacilitySurveyData({
    ...common,
    entries: [{ existingId: 'row-a', field_id: 'fa', value: 'server answer', keep_value: true, photos: [photo('p1')], completed_at: '2026-12-03T10:00:00.000Z' }],
  });
  await engine.enqueueFacilitySurveyData({
    ...common,
    entries: [
      { existingId: 'row-a', field_id: 'fa', value: 'form answer', completed_at: '2026-12-03T10:05:00.000Z' },
      { existingId: null, field_id: 'fb', value: 'other', completed_at: '2026-12-03T10:05:00.000Z' },
    ],
  });
}

async function clearQueue() {
  const summary = await engine.getOfflineQueueSummary();
  for (const item of summary.items) await engine.discardOfflineItem(item.source, item.id);
}

test('a later offline form save no longer drops queued hands-free photos', async () => {
  await clearQueue();
  online = false;
  await queueHandsFreeThenForm();

  const summary = await engine.getOfflineQueueSummary();
  assert.equal(summary.items.length, 1, 'both saves coalesce into one queued mutation');

  // The list shown while offline adds the queued photo to the server's photos.
  const shown = await engine.mergeSurveyDataWithOfflineQueue('acct-1', [
    { id: 'row-a', facility_id: 'fac-1', survey_type_id: 'type-1', field_id: 'fa', value: 'server answer', photos: [uploaded('s1')], completed_by: null, completed_at: null, created_at: 'c', updated_at: 'u' },
  ]);
  const fa = shown.find(r => r.field_id === 'fa');
  assert.equal(fa.value, 'form answer');
  assert.deepEqual(fa.photos.map(p => p.id), ['s1', 'p1']);
  await clearQueue();
});

test('replay uploads queued photos, then adds their paths to the server row', async () => {
  await clearQueue();
  online = false;
  await queueHandsFreeThenForm();
  const server = mockServer({ rows: { fa: { id: 'row-a', value: 'server answer', photos: [uploaded('s1')] } } });

  online = true;
  const result = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(result.failed, 0);
  assert.equal(result.remaining, 0);

  assert.deepEqual(server.uploads.map(u => [u.bucket, u.path, u.type]), [['survey-photos', 'acct-1/fac-1/p1.jpg', 'image/jpeg']]);
  assert.equal(server.rows.fa.value, 'form answer');
  assert.deepEqual(server.rows.fa.photos, [uploaded('s1'), { id: 'p1', path: 'acct-1/fac-1/p1.jpg', caption: 'caption p1' }]);
  assert.equal(server.rows.fb.value, 'other');
  assert.equal(server.rows.fb.photos, undefined, 'a value-only field gets no photos column write');
});

test('replay keeps base64 and still saves when the survey-photos bucket is missing', async () => {
  await clearQueue();
  online = false;
  await queueHandsFreeThenForm();
  const server = mockServer({
    uploadError: { name: 'StorageApiError', message: 'Bucket not found', status: 400, statusCode: '404' },
    rows: { fa: { id: 'row-a', value: 'server answer', photos: null } },
  });
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    online = true;
    const result = await engine.flushAllOfflineQueues({ force: true });
    assert.equal(result.failed, 0, 'a missing bucket must not fail the save');
    assert.equal(result.remaining, 0);
  } finally {
    console.warn = warn;
  }
  assert.equal(server.uploads.length, 1);
  assert.deepEqual(server.rows.fa.photos, [photo('p1')], 'photo kept inline as base64');
  assert.ok(warnings.some(w => /survey-photos/.test(w)), 'logs a warning');
});

test('replay retries later when the photo upload hits a network error', async () => {
  await clearQueue();
  online = false;
  await queueHandsFreeThenForm();
  const server = mockServer({ uploadError: { name: 'StorageUnknownError', message: 'Failed to fetch' } });
  online = true;
  const result = await engine.flushAllOfflineQueues({ force: true });
  assert.equal(server.writes.length, 0, 'nothing written without the upload');
  assert.equal(result.remaining, 1, 'the save stays queued');
  await clearQueue();
});

test('getSurveyPhotoSrc signs storage paths and passes legacy base64 through', async () => {
  mockServer();
  assert.equal(await engine.getSurveyPhotoSrc(photo('legacy')), base64('legacy'));
  assert.equal(await engine.getSurveyPhotoSrc(uploaded('p9')), 'https://signed.local/survey-photos/acct/fac/p9.jpg');
  assert.equal(await engine.getSurveyPhotoSrc(null), null);
});
