import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  getCoords,
  hasCoords,
  diagnoseCoordinates,
  formatCardinalCoords,
} from '../src/utils/coordinates.ts';
import {
  createDefaultMapFilterState,
  evaluateFacilityMapStatus,
  isMapFilterActive,
  resolveFacilityRegionLabel,
} from '../src/utils/mapStatusEngine.ts';
import {
  buildMapLocationGroups,
  inferSubFacilityType,
} from '../src/utils/mapFacilityGrouping.ts';

function makeFacility(overrides = {}) {
  return {
    id: 'fac-1',
    user_id: 'user-1',
    account_id: 'acc-1',
    name: 'North Basin HQ',
    latitude: 41.29944,
    longitude: -105.611313,
    visit_duration_minutes: 30,
    upload_batch_id: 'batch-1',
    day_assignment: null,
    created_at: '2026-01-01T00:00:00Z',
    state_code: 'WY',
    ldar_facility_type: 'Compressor Station',
    ldar_survey_frequency: 'quarterly',
    ldar_primary_method: 'OGI',
    ldar_applicable_regulations: ['EPA NSPS OOOOb'],
    ldar_last_survey_date: '2026-09-20',
    ldar_next_survey_due: '2026-12-19',
    ...overrides,
  };
}

test('coordinates validator rejects 0,0, out-of-bounds, and flags swapped US lat/lng', () => {
  assert.deepEqual(getCoords({ latitude: 35.4675, longitude: -97.5164 }), {
    lat: 35.4675,
    lng: -97.5164,
  });
  assert.equal(hasCoords({ latitude: 0, longitude: 0 }), false);
  assert.equal(getCoords({ latitude: null, longitude: -97.5 }), null);
  assert.equal(getCoords({ latitude: -97.5164, longitude: 35.4675 }), null);
  assert.equal(getCoords({ latitude: 45, longitude: -195 }), null);

  const missingDiag = diagnoseCoordinates({ latitude: null, longitude: null });
  assert.equal(missingDiag.kind, 'missing');
  assert.equal(missingDiag.isValid, false);

  const zeroDiag = diagnoseCoordinates({ latitude: 0, longitude: 0 });
  assert.equal(zeroDiag.kind, 'zero_sentinel');
  assert.equal(zeroDiag.isValid, false);

  const swappedOkDiag = diagnoseCoordinates({ latitude: -97.5164, longitude: 35.4675 });
  assert.equal(swappedOkDiag.kind, 'likely_swapped_us');
  assert.equal(swappedOkDiag.isValid, false);
  assert.deepEqual(swappedOkDiag.suggestedSwap, { lat: 35.4675, lng: -97.5164 });

  const swappedPaDiag = diagnoseCoordinates({ latitude: -80.0, longitude: 40.44 });
  assert.equal(swappedPaDiag.kind, 'likely_swapped_us');
  assert.deepEqual(swappedPaDiag.suggestedSwap, { lat: 40.44, lng: -80.0 });

  assert.equal(
    formatCardinalCoords(41.29944, -105.611313),
    '41.299440° N, 105.611313° W',
  );
});

test('status lens distinguishes Surveys vs Leaks vs Both and respects custom dueSoonDays threshold', () => {
  const todayIso = '2026-11-01';
  const facility = makeFacility({
    ldar_next_survey_due: '2026-12-20', // 49 days out -> upcoming
  });
  const openLeaks = [
    {
      id: 'leak-1',
      account_id: 'acc-1',
      facility_id: 'fac-1',
      leak_tag_id: '945698',
      equipment_unit: 'COMPR',
      component_type: 'Compressor',
      detection_method: 'OGI',
      detected_at: '2026-10-25',
      status: 'detected',
      faar_due_date: '2026-11-05', // 4 days out -> due_soon when dueSoonDays = 5
      final_repair_due_date: '2026-11-24',
      dor_status: 'none',
      created_at: '2026-10-25T00:00:00Z',
      updated_at: '2026-10-25T00:00:00Z',
    },
  ];

  const baseFilter = createDefaultMapFilterState('ldar', false);
  assert.equal(baseFilter.dueSoonDays, 5);
  assert.equal(isMapFilterActive(baseFilter), false);

  // Both: 4-day leak wins over 49-day survey -> due_soon
  const bothEval = evaluateFacilityMapStatus({
    facility,
    effectiveKind: 'ldar',
    filter: baseFilter,
    facilityLeaks: openLeaks,
    todayIso,
  });
  assert.equal(bothEval.bucket, 'due_soon');
  assert.equal(bothEval.regionValue, 'Wyoming');
  assert.equal(bothEval.matchesFilter, true);
  assert.equal(bothEval.leakItems[0].title, 'COMPR #945698');
  assert.equal(bothEval.leakItems[0].countdownLabel, '4 days');

  // Surveys only: ignores the 4-day leak -> upcoming (49 days)
  const surveysOnlyEval = evaluateFacilityMapStatus({
    facility,
    effectiveKind: 'ldar',
    filter: { ...baseFilter, statusLens: 'surveys' },
    facilityLeaks: openLeaks,
    todayIso,
  });
  assert.equal(surveysOnlyEval.bucket, 'upcoming');
  assert.equal(surveysOnlyEval.surveyItems[0].countdownLabel, '49 days');

  // Custom threshold Update: changing dueSoonDays to 60 reclassifies 49-day survey into due_soon
  const widenedThresholdEval = evaluateFacilityMapStatus({
    facility,
    effectiveKind: 'ldar',
    filter: { ...baseFilter, statusLens: 'surveys', dueSoonDays: 60 },
    facilityLeaks: openLeaks,
    todayIso,
  });
  assert.equal(widenedThresholdEval.bucket, 'due_soon');

  // Leaks only on a leak-free site -> matchesFilter is false
  const noLeaksEval = evaluateFacilityMapStatus({
    facility,
    effectiveKind: 'ldar',
    filter: { ...baseFilter, statusLens: 'leaks' },
    facilityLeaks: [],
    todayIso,
  });
  assert.equal(noLeaksEval.matchesFilter, false);

  // Region filtering
  assert.equal(resolveFacilityRegionLabel(makeFacility({ state_code: 'OK', ldar_region_basin: null }), 'region_basin'), 'Oklahoma');
  assert.equal(resolveFacilityRegionLabel(makeFacility({ state_code: null, ldar_region_basin: null, county: null }), 'region_basin'), 'N/A');
});

test('parent + sub-facility grouping builds count badges, type chips, pad offsets, and worst-case rollup', () => {
  const todayIso = '2026-11-01';
  const parent = makeFacility({
    id: 'fac-hq',
    name: 'North Basin HQ',
    ldar_facility_type: 'Compressor Station',
    ldar_next_survey_due: '2026-11-05', // 4 days -> due_soon
    ldar_equipment_inventory: {
      sub_facilities: [
        {
          id: 'sub-1',
          name: 'Recip 1',
          sub_type: 'Compressor',
          frequency: 'monthly',
          method: 'AVO',
          next_survey_due: '2026-10-28', // 4d overdue -> overdue!
          latitude: 41.2991,
          longitude: -105.6121,
        },
        {
          id: 'sub-2',
          name: 'Closed Vent System',
          frequency: 'quarterly',
          method: 'OGI',
          next_survey_due: '2026-12-20', // 49 days -> upcoming
        },
        {
          id: 'sub-3',
          name: 'Centrifugal 1',
          frequency: 'monthly',
          method: 'AVO',
          next_survey_due: '2026-11-04', // 3 days -> due_soon
        },
      ],
    },
  });

  const distantWell = makeFacility({
    id: 'fac-well-2',
    name: 'Acadian 11-2',
    latitude: 35.4675,
    longitude: -97.5164,
    state_code: 'OK',
    ldar_facility_type: 'Well Site',
    ldar_next_survey_due: '2026-12-25',
  });

  const filter = createDefaultMapFilterState('ldar', false);
  const evals = new Map([
    [
      parent.id,
      evaluateFacilityMapStatus({
        facility: parent,
        effectiveKind: 'ldar',
        filter,
        todayIso,
      }),
    ],
    [
      distantWell.id,
      evaluateFacilityMapStatus({
        facility: distantWell,
        effectiveKind: 'ldar',
        filter,
        todayIso,
      }),
    ],
  ]);

  const groups = buildMapLocationGroups({
    facilities: [parent, distantWell],
    evaluationsByFacilityId: evals,
    effectiveKind: 'ldar',
    filter,
    todayIso,
  });

  assert.equal(groups.length, 2);

  const hqGroup = groups[0];
  assert.equal(hqGroup.primaryFacility.id, 'fac-hq');
  assert.equal(hqGroup.subUnitCount, 3);
  assert.equal(hqGroup.units.length, 4);
  assert.equal(hqGroup.worstBucket, 'overdue'); // Rolled up from Recip 1!
  assert.deepEqual(hqGroup.availableTypeChips, [
    'COMPRESSOR STATION',
    'COMPRESSOR',
    'CLOSED VENT SYSTEM',
  ]);

  const recipUnit = hqGroup.units.find(u => u.name === 'Recip 1');
  assert.equal(recipUnit?.hasExplicitCoords, true);
  assert.equal(recipUnit?.latitude, 41.2991);

  const cvsUnit = hqGroup.units.find(u => u.name === 'Closed Vent System');
  assert.equal(cvsUnit?.hasExplicitCoords, false);
  assert.notEqual(cvsUnit?.latitude, parent.latitude);
  assert.equal(inferSubFacilityType({ id: 'x', name: 'CVS Header', frequency: 'monthly', method: 'OGI' }), 'Closed Vent System');
});

test('Base map switcher preserves Leaflet container classes and streams non-blocking tiles', async () => {
  const root = resolve(import.meta.dirname, '..');
  const routeMapSource = await readFile(resolve(root, 'src/components/RouteMap.tsx'), 'utf8');
  const swSource = await readFile(resolve(root, 'public/sw.js'), 'utf8');
  const cssSource = await readFile(resolve(root, 'src/index.css'), 'utf8');

  // 1. mapContainerRef must keep a static className string so React reconciliation
  //    never strips `.leaflet-container` when toggling Satellite / Street / Topo.
  assert.match(
    routeMapSource,
    /<div\s+ref=\{mapContainerRef\}\s+className="w-full h-full"/,
    'mapContainerRef must use a static className so Leaflet container classes survive layer toggles',
  );

  // 2. All 3 base layers use reliable CORS-enabled ArcGIS HTTP/2 tile services + Carto fallback
  assert.match(routeMapSource, /services\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery/);
  assert.match(routeMapSource, /services\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Street_Map/);
  assert.match(routeMapSource, /services\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Topo_Map/);
  assert.match(routeMapSource, /basemaps\.cartocdn\.com\/rastertiles\/voyager/);
  assert.doesNotMatch(routeMapSource, /tile\.opentopomap\.org/);

  // 3. CSS guards tile dimensions and scopes dark-mode filter strictly to street tiles
  assert.match(cssSource, /\.leaflet-tile-pane img\.leaflet-tile/);
  assert.match(cssSource, /\.dark \.sr-street-tiles/);

  // 4. Service Worker caches tiles in the background via event.waitUntil without awaiting cacheTile
  assert.match(swSource, /const TILE_CACHE = 'map-tiles-v2'/);
  assert.doesNotMatch(swSource, /await cacheTile\(request, response\.clone\(\), cache\)/);
  assert.match(swSource, /event\.waitUntil\(bgCache\)/);
});
