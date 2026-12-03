import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const workDir = await mkdtemp(join(tmpdir(), 'survey-route-audit-test-'));
after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function bundleWithStubs(entryRelPath, outName) {
  const outfile = join(workDir, outName);
  await build({
    entryPoints: [resolve(root, entryRelPath)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    define: {
      'import.meta.env': '{}',
    },
    plugins: [
      {
        name: 'stub-externals',
        setup(b) {
          b.onResolve({ filter: /(^|\/)supabase$/ }, () => ({
            path: 'supabase-stub',
            namespace: 'stub',
          }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: 'export const supabase = {};',
            loader: 'js',
          }));
        },
      },
    ],
  });
  return import(pathToFileURL(outfile).href);
}

const { parseDateInput } = await bundleWithStubs('src/utils/dateUtils.ts', 'dateUtils.mjs');
const { detectColumns } = await bundleWithStubs('src/utils/csvParser.ts', 'csvParser.mjs');
const { evaluateAllRules } = await bundleWithStubs('src/utils/customFilters.ts', 'customFilters.mjs');
const { validateGeographicCohesion, calculateCentroid } = await bundleWithStubs('src/utils/geoClustering.ts', 'geoClustering.mjs');
const spccPlansMod = await bundleWithStubs('src/utils/spccPlans.ts', 'spccPlans.mjs');
const handsFreeMod = await bundleWithStubs('src/components/HandsFreeMode.tsx', 'handsFree.mjs');

test('parseDateInput validates real calendar dates and rejects rollovers', () => {
  assert.equal(parseDateInput('12/3/26'), '2026-12-03');
  assert.equal(parseDateInput('02/29/2024'), '2024-02-29');
  assert.equal(parseDateInput('2026-11-15'), '2026-11-15');
  assert.equal(parseDateInput('02/29/2026'), null);
  assert.equal(parseDateInput('02/31/2026'), null);
  assert.equal(parseDateInput('04/31/2026'), null);
  assert.equal(parseDateInput('13/01/2026'), null);
});

test('detectColumns avoids false short-alias coordinate matches and maps wells 1..10 cleanly', () => {
  const cols = detectColumns([
    'Facility Name',
    'Company Name',
    'County',
    'Latitude',
    'Longitude',
    'Well Name 1',
    'Well Name 10',
    'Well API 1',
    'Well API 10',
  ]);
  assert.equal(cols.name, 'Facility Name');
  assert.equal(cols.latitude, 'Latitude');
  assert.equal(cols.longitude, 'Longitude');
  assert.equal(cols.well_name_1, 'Well Name 1');
  assert.equal(cols.well_name_10, 'Well Name 10');
  assert.equal(cols.well_api_1, 'Well API 1');
  assert.equal(cols.well_api_10, 'Well API 10');

  const xyCols = detectColumns(['Pad Name', 'Company Name', 'X', 'Y']);
  assert.equal(xyCols.longitude, 'X');
  assert.equal(xyCols.latitude, 'Y');
});

test('SPCC plan helpers fill berm index gaps, sanitize #/%/& filenames, decode storage keys, and read wells 1..10', () => {
  const { nextBermIndex, buildPlanFilename, extractStoragePathFromPublicUrl, getFacilityWells } = spccPlansMod;

  assert.equal(nextBermIndex([]), 1);
  assert.equal(nextBermIndex([{ berm_index: 1 }, { berm_index: 3 }]), 2);
  assert.equal(
    nextBermIndex([{ berm_index: 1 }, { berm_index: 2 }, { berm_index: 3 }, { berm_index: 5 }, { berm_index: 6 }]),
    4,
  );

  const fname = buildPlanFilename({
    facilityName: 'Pad #4 & 5 (100%)',
    caminoFacilityId: 'OC#99',
    kind: 'plan',
    date: '2026-12-03',
  });
  assert.equal(fname, 'Pad 4 5 (100) - OC99 - SPCC Plan (12-03-26).pdf');

  const key = extractStoragePathFromPublicUrl(
    'https://example.supabase.co/storage/v1/object/public/spcc-plans/fac-1/berm-1/Pad%204%20-%20OC99.pdf?t=1700000#page=2',
    'spcc-plans',
  );
  assert.equal(key, 'fac-1/berm-1/Pad 4 - OC99.pdf');

  const wells = getFacilityWells({
    well_name_1: 'Alpha 1H',
    well_api_1: '35-001-00001',
    well_name_8: 'Alpha 8H',
    well_api_8: '35-001-00008',
    well_name_10: 'Alpha 10H',
    well_api_10: '',
  });
  assert.deepEqual(
    wells.map((w) => [w.index, w.name, w.api]),
    [
      [1, 'Alpha 1H', '35-001-00001'],
      [8, 'Alpha 8H', '35-001-00008'],
      [10, 'Alpha 10H', null],
    ],
  );
});

test('matchesVoiceCommand matches standalone commands without hijacking dictated prose', () => {
  const { matchesVoiceCommand } = handsFreeMod;
  const nextCmds = ['next field', 'next', 'continue'];
  const photoCmds = ['take a photo', 'camera'];

  assert.equal(matchesVoiceCommand('next', nextCmds), true);
  assert.equal(matchesVoiceCommand('Next field, please!', nextCmds), true);
  assert.equal(matchesVoiceCommand('please take a photo', photoCmds), true);
  assert.equal(matchesVoiceCommand('The separator next to the heater treater has minor staining', nextCmds), false);
  assert.equal(matchesVoiceCommand('Checked OGI camera serial plate', photoCmds), false);
});

test('evaluateAllRules ignores incomplete rules with blank values while enforcing complete rules', () => {
  const facilities = [
    { id: '1', name: 'Grady Pad 1', county: 'Grady', first_prod_date: '2025-01-15' },
    { id: '2', name: 'Canadian Pad 2', county: 'Canadian', first_prod_date: '2026-06-01' },
  ];
  const incompleteRules = [
    { id: 'r1', fieldId: 'first_prod_date', operatorId: 'before', value: '' },
    { id: 'r2', fieldId: 'county', operatorId: 'contains', value: '' },
  ];
  assert.equal(facilities.filter((f) => evaluateAllRules(f, incompleteRules)).length, 2);

  const completeRules = [
    { id: 'r1', fieldId: 'first_prod_date', operatorId: 'before', value: '2026-01-01' },
    { id: 'r2', fieldId: 'county', operatorId: 'contains', value: 'Grady' },
  ];
  assert.deepEqual(
    facilities.filter((f) => evaluateAllRules(f, completeRules)).map((f) => f.id),
    ['1'],
  );
});

test('validateGeographicCohesion keeps tight clusters straddling the +/-180 bearing seam together', () => {
  const homeBase = { latitude: 35.5, longitude: -97.5 };
  // Due south of homeBase sits right on the +180 / -180 atan2 bearing seam in geoClustering
  const points = [
    { id: 's1', latitude: 35.1, longitude: -97.51 },
    { id: 's2', latitude: 35.1, longitude: -97.49 },
    { id: 's3', latitude: 35.09, longitude: -97.505 },
    { id: 's4', latitude: 35.09, longitude: -97.495 },
  ];
  const initialCluster = {
    id: 0,
    centroid: calculateCentroid(points),
    points,
  };
  const validated = validateGeographicCohesion([initialCluster], homeBase);
  assert.equal(validated.length, 1);
  assert.equal(validated[0].points.length, 4);
});
