import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const workDir = await mkdtemp(join(tmpdir(), 'survey-route-optimizer-test-'));
after(() => rm(workDir, { recursive: true, force: true }));

async function bundle(entry, name) {
  const outfile = join(workDir, `${name}.mjs`);
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href);
}

const optimizer = await bundle('src/services/routeOptimizer.ts', 'routeOptimizer');
const osrm = await bundle('src/services/osrm.ts', 'osrm');

const HOME = { latitude: 35.65, longitude: -97.48 };

function haversineMiles(a, b) {
  const r = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * r;
  const dLon = (b.longitude - a.longitude) * r;
  const x = Math.sin(dLat / 2) ** 2
    + Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function estimateMatrix(locations) {
  const distances = locations.map(a => locations.map(b => (a === b ? 0 : haversineMiles(a, b) * 1.3)));
  return {
    distances,
    durations: distances.map(row => row.map(miles => Math.round((miles / 45) * 60))),
  };
}

function makeFacilities(count, visitDuration = 30) {
  return Array.from({ length: count }, (_, i) => ({
    id: `fac-${i + 1}`,
    index: i + 1,
    name: `Site ${i + 1}`,
    latitude: 35.7 + i * 0.02,
    longitude: -97.5,
    visitDuration,
  }));
}

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

test('a two-stop day takes its lunch break between the stops', () => {
  const facilities = makeFacilities(2);
  const matrix = estimateMatrix([HOME, ...facilities]);
  const day = optimizer.calculateDayRoute(facilities, [1, 2], matrix, 0, '08:00', 45);

  assert.equal(day.totalTime, day.totalDriveTime + day.totalVisitTime + 45);
  const [toFirst, between] = day.segments;
  const leaveFirst = toMinutes(toFirst.departureTime);
  const reachSecond = toMinutes(between.arrivalTime);
  assert.equal(reachSecond - leaveFirst, between.duration + 45, 'lunch sits before the drive to stop 2');
});

test('lunch lands at the midpoint of the day, not after it', () => {
  const facilities = makeFacilities(4);
  const matrix = estimateMatrix([HOME, ...facilities]);
  const day = optimizer.calculateDayRoute(facilities, [1, 2, 3, 4], matrix, 0, '08:00', 60);
  // Stop 2 → stop 3 is the leg that carries the hour.
  const gapBeforeThird = toMinutes(day.segments[2].arrivalTime) - toMinutes(day.segments[1].departureTime);
  assert.equal(gapBeforeThird, day.segments[2].duration + 60);
});

test('one-stop days still skip lunch', () => {
  const facilities = makeFacilities(1);
  const matrix = estimateMatrix([HOME, ...facilities]);
  const day = optimizer.calculateDayRoute(facilities, [1], matrix, 0, '08:00', 60);
  assert.equal(day.totalTime, day.totalDriveTime + day.totalVisitTime);
});

test('re-clocking a day reproduces the builder exactly, lunch included', () => {
  for (let stops = 1; stops <= 6; stops++) {
    const facilities = makeFacilities(stops, 25);
    const matrix = estimateMatrix([HOME, ...facilities]);
    const sequence = facilities.map(f => f.index);
    const built = optimizer.calculateDayRoute(facilities, sequence, matrix, 0, '07:30', 30);
    const reclocked = optimizer.recalculateRouteTimes(built, 30);
    assert.deepEqual(
      reclocked.segments.map(s => [s.arrivalTime, s.departureTime]),
      built.segments.map(s => [s.arrivalTime, s.departureTime]),
      `${stops}-stop day`,
    );
    assert.equal(reclocked.endTime, built.endTime, `${stops}-stop day end`);
    assert.equal(reclocked.totalTime, built.totalTime, `${stops}-stop day total`);
  }
});

test('a missing visit duration never produces NaN times', () => {
  const facilities = makeFacilities(3).map(f => ({ ...f, visitDuration: undefined }));
  const matrix = estimateMatrix([HOME, ...facilities]);
  const day = optimizer.calculateDayRoute(facilities, [1, 2, 3], matrix, 0, '08:00', 0);
  for (const segment of day.segments) {
    assert.match(segment.arrivalTime, /^\d{2}:\d{2}$/);
    assert.match(segment.departureTime, /^\d{2}:\d{2}$/);
  }
});

test('every facility is planned exactly once, including stacked sub-facilities', () => {
  const spread = makeFacilities(25);
  const stacked = Array.from({ length: 12 }, (_, i) => ({
    id: `pad-${i}`,
    index: 26 + i,
    name: `Pad unit ${i}`,
    latitude: 35.9,
    longitude: -97.9,
    visitDuration: 20,
  }));
  const facilities = [...spread, ...stacked];
  const matrix = estimateMatrix([HOME, ...facilities]);
  const result = optimizer.optimizeRoutes(facilities, matrix, {
    useFacilitiesConstraint: true,
    maxFacilitiesPerDay: 8,
    useHoursConstraint: true,
    maxHoursPerDay: 9,
    startTime: '08:00',
    lunchBreakMinutes: 30,
    returnByTime: '18:00',
  }, HOME);

  const planned = result.routes.flatMap(route => route.facilities.map(f => f.id));
  assert.equal(planned.length, facilities.length);
  assert.equal(new Set(planned).size, facilities.length);
  for (const route of result.routes) {
    assert.ok(route.facilities.length <= 8, `day ${route.day} respects the stop cap`);
  }
});

test('an empty facility list plans zero days instead of throwing', () => {
  const result = optimizer.optimizeRoutes([], estimateMatrix([HOME]), {
    useFacilitiesConstraint: false,
    useHoursConstraint: false,
    startTime: '08:00',
  }, HOME);
  assert.equal(result.totalDays, 0);
  assert.deepEqual(result.routes, []);
});

async function withFetch(fakeFetch, run) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const LOCATIONS = [
  { latitude: 35.5, longitude: -97.5 },
  { latitude: 35.6, longitude: -97.4 },
  { latitude: 35.55, longitude: -97.3 },
];

test('pairs OSRM cannot route get a road estimate, not a free 0-mile trip', async () => {
  const matrix = await withFetch(async () => new Response(JSON.stringify({
    code: 'Ok',
    distances: [[0, 18000, null], [18200, 0, null], [null, null, 0]],
    durations: [[0, 900, null], [910, 0, null], [null, null, 0]],
  }), { status: 200 }), () => osrm.calculateDistanceMatrix(LOCATIONS));

  assert.ok(Math.abs(matrix.distances[0][1] - 18000 / 1609.34) < 1e-9, 'real OSRM values are kept');
  assert.equal(matrix.durations[0][1], 15);
  for (const [i, j] of [[0, 2], [2, 0], [1, 2], [2, 1]]) {
    assert.ok(matrix.distances[i][j] > 1, `distance ${i}->${j} is estimated`);
    assert.ok(matrix.durations[i][j] > 1, `duration ${i}->${j} is estimated`);
  }
  assert.equal(matrix.distances[2][2], 0);
});

test('a hung or aborted OSRM request falls back to the estimate without retrying', async () => {
  let calls = 0;
  let sawSignal = false;
  const matrix = await withFetch(async (_url, init) => {
    calls += 1;
    sawSignal = Boolean(init?.signal);
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    throw error;
  }, () => osrm.calculateDistanceMatrix(LOCATIONS));

  assert.equal(calls, 1, 'a timeout is not retried');
  assert.ok(sawSignal, 'requests carry an abort signal');
  assert.ok(matrix.distances[0][1] > 0);
});

test('a rejected (4xx) matrix request is not retried', async () => {
  let calls = 0;
  const matrix = await withFetch(async () => {
    calls += 1;
    return new Response('{"code":"InvalidQuery"}', { status: 400 });
  }, () => osrm.calculateDistanceMatrix(LOCATIONS));
  assert.equal(calls, 1);
  assert.ok(matrix.durations[1][2] > 0);
});

test('route geometry gives up quietly on a timeout', async () => {
  let calls = 0;
  const geometry = await withFetch(async () => {
    calls += 1;
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }, () => osrm.getRouteGeometry(LOCATIONS));
  assert.equal(geometry, null);
  assert.equal(calls, 1);
});

test('geocoding ignores malformed results', async () => {
  const location = await withFetch(
    async () => new Response(JSON.stringify([{ lat: 'not-a-number', lon: '-97.1' }]), { status: 200 }),
    () => osrm.geocodeAddress('somewhere'),
  );
  assert.equal(location, null);
});

function fakeTableServer(requests) {
  // Answers like OSRM, with road miles = straight line × 1.1 so real answers
  // are distinguishable from the app's own ×1.3 estimate.
  return async (url) => {
    const path = new URL(url).pathname.split('/driving/')[1];
    const coords = path.split(';').map(pair => {
      const [lng, lat] = pair.split(',').map(Number);
      return { latitude: lat, longitude: lng };
    });
    requests.push(coords);
    const distances = coords.map(a => coords.map(b => haversineMiles(a, b) * 1.1 * 1609.34));
    const durations = distances.map(row => row.map(meters => (meters / 1609.34 / 50) * 3600));
    return new Response(JSON.stringify({ code: 'Ok', distances, durations }), { status: 200 });
  };
}

function scatteredLocations(count) {
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return [
    HOME,
    ...Array.from({ length: count }, () => ({
      latitude: 34.5 + rand() * 2.5,
      longitude: -99 + rand() * 3,
    })),
  ];
}

test('large plans batch neighbours together and always include home base', async () => {
  const locations = scatteredLocations(249);
  const requests = [];
  const matrix = await withFetch(fakeTableServer(requests), () => osrm.calculateDistanceMatrix(locations));

  assert.equal(requests.length, 3, 'the fewest 100-point requests that cover 250 points');
  for (const coords of requests) {
    assert.ok(coords.length <= 100);
    assert.ok(Math.abs(coords[0].latitude - HOME.latitude) < 1e-6, 'home base leads every batch');
  }
  for (let i = 1; i < locations.length; i++) {
    const real = haversineMiles(HOME, locations[i]) * 1.1;
    assert.ok(Math.abs(matrix.distances[0][i] - real) < 0.01, `home → stop ${i} is a road figure`);
    assert.ok(Math.abs(matrix.distances[i][0] - real) < 0.01, `stop ${i} → home is a road figure`);
  }

  // Most stops' nearest neighbour should have come back from the road network.
  let nearestFromRoad = 0;
  for (let i = 1; i < locations.length; i++) {
    let nearest = -1;
    let best = Infinity;
    for (let j = 1; j < locations.length; j++) {
      if (j === i) continue;
      const miles = haversineMiles(locations[i], locations[j]);
      if (miles < best) { best = miles; nearest = j; }
    }
    if (Math.abs(matrix.distances[i][nearest] - best * 1.1) < 0.01) nearestFromRoad += 1;
  }
  assert.ok(nearestFromRoad / (locations.length - 1) > 0.8, `${nearestFromRoad} of 249 nearest legs from the road network`);
});

test('large plans stop asking after a batch times out', async () => {
  const locations = scatteredLocations(249);
  let calls = 0;
  const matrix = await withFetch(async () => {
    calls += 1;
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }, () => osrm.calculateDistanceMatrix(locations));
  assert.equal(calls, 1);
  assert.equal(matrix.distances.length, 250);
  assert.ok(matrix.durations[0][249] > 0);
});
