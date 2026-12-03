import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultMapFilterState } from '../src/utils/mapStatusEngine.ts';
import {
  buildMapLocationGroups,
  haversineMiles,
  summarizeGroupRouteStops,
} from '../src/utils/mapFacilityGrouping.ts';

// The original O(n²) scan: first cluster (in creation order) with any member
// inside the pad radius, or inside 0.35 mi with the same group tag, wins.
function referenceClusters(facilities, padRadiusMiles = 0.075) {
  const clusters = [];
  for (const facility of facilities) {
    const lat = Number(facility.latitude);
    const lng = Number(facility.longitude);
    const groupTag = facility.facility_group?.trim() || '';
    const target = clusters.find(cluster => cluster.some(member => {
      const dist = haversineMiles(lat, lng, member.lat, member.lng);
      if (dist <= padRadiusMiles) return true;
      return Boolean(groupTag && member.groupTag && groupTag === member.groupTag && dist <= 0.35);
    }));
    const entry = { id: facility.id, lat, lng, groupTag };
    if (target) target.push(entry);
    else clusters.push([entry]);
  }
  return clusters.map(cluster => cluster.map(m => m.id).sort());
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function makeFacilities(seed, count, centerLat, centerLng, spreadDeg) {
  const rand = seededRandom(seed);
  const tags = ['', '', '', 'North Pad', ' North Pad ', 'South Pad', '   '];
  const out = [];
  for (let i = 0; i < count; i++) {
    // Chain some points close to an earlier one so pads form and merge.
    const near = i > 0 && rand() < 0.5 ? out[Math.floor(rand() * out.length)] : null;
    const jitter = () => (rand() - 0.5) * (rand() < 0.5 ? 0.002 : 0.009);
    let lng = near ? Number(near.longitude) + jitter() : centerLng + (rand() - 0.5) * spreadDeg;
    if (lng > 180) lng -= 360;
    if (lng < -180) lng += 360;
    out.push({
      id: `f-${seed}-${i}`,
      name: `F${i}`,
      latitude: near ? Number(near.latitude) + jitter() : centerLat + (rand() - 0.5) * spreadDeg,
      longitude: lng,
      facility_group: tags[Math.floor(rand() * tags.length)],
      visit_duration_minutes: 30,
    });
  }
  return out;
}

function groupedIds(facilities) {
  const groups = buildMapLocationGroups({
    facilities,
    evaluationsByFacilityId: new Map(),
    effectiveKind: 'all',
    filter: createDefaultMapFilterState('all', false),
  });
  return groups.map(g => g.facilities.map(f => f.id).sort());
}

test('grid-indexed pad grouping matches the original scan', () => {
  const cases = [
    [1, 400, 32.0, -102.0, 0.2],
    [2, 400, 70.0, 25.0, 0.2],
    [3, 300, 0.0, 179.99, 0.05],
    [4, 300, -45.0, -179.99, 0.05],
    [5, 500, 41.3, -105.6, 0.05],
    [6, 200, 89.95, 10.0, 0.05],
  ];
  for (const [seed, count, lat, lng, spread] of cases) {
    const facilities = makeFacilities(seed, count, lat, lng, spread);
    assert.deepEqual(groupedIds(facilities), referenceClusters(facilities), `seed ${seed}`);
  }
});

test('pad grouping thresholds hold at the exact edges', () => {
  const milesPerDegLat = (3959 * Math.PI) / 180;
  const base = { visit_duration_minutes: 30, name: 'x' };
  const facilities = [
    { ...base, id: 'a', latitude: 40, longitude: -100 },
    { ...base, id: 'b', latitude: 40 + (0.075 - 1e-6) / milesPerDegLat, longitude: -100 },
    { ...base, id: 'c', latitude: 41, longitude: -100, facility_group: 'Pad' },
    { ...base, id: 'd', latitude: 41 + (0.35 - 1e-6) / milesPerDegLat, longitude: -100, facility_group: 'Pad' },
    { ...base, id: 'e', latitude: 42, longitude: -100, facility_group: 'Pad' },
    { ...base, id: 'f', latitude: 42 + (0.35 + 1e-4) / milesPerDegLat, longitude: -100, facility_group: 'Pad' },
  ];
  assert.deepEqual(groupedIds(facilities), referenceClusters(facilities));
  assert.deepEqual(groupedIds(facilities), [['a', 'b'], ['c', 'd'], ['e'], ['f']]);
});

test('summarizeGroupRouteStops labels every routed stop on a pad', () => {
  const f = id => ({ id, name: id });
  const info = (day, stopIndex) => ({ day, stopIndex, color: '#000' });

  const none = summarizeGroupRouteStops({ facilities: [f('a')] }, new Map());
  assert.equal(none.label, null);
  assert.equal(none.primaryInfo, null);
  assert.equal(none.stops.length, 0);

  const one = summarizeGroupRouteStops({ facilities: [f('a'), f('b')] }, new Map([['b', info(2, 3)]]));
  assert.equal(one.label, 'D2-3');
  assert.equal(one.stops[0].facility.id, 'b');

  const sameDay = summarizeGroupRouteStops(
    { facilities: [f('a'), f('b')] },
    new Map([['a', info(2, 4)], ['b', info(2, 3)]]),
  );
  assert.equal(sameDay.label, 'D2-3,4');
  assert.equal(sameDay.primaryInfo.stopIndex, 3);
  assert.equal(sameDay.tooltipStops, 'Stops: D2-3, D2-4');

  const three = summarizeGroupRouteStops(
    { facilities: [f('a'), f('b'), f('c')] },
    new Map([['a', info(2, 5)], ['b', info(2, 3)], ['c', info(2, 4)]]),
  );
  assert.equal(three.label, 'D2-3+2');

  const twoDays = summarizeGroupRouteStops(
    { facilities: [f('a'), f('b')] },
    new Map([['a', info(3, 1)], ['b', info(2, 7)]]),
  );
  assert.equal(twoDays.label, 'D2-7+1');
  assert.equal(twoDays.primaryInfo.day, 2);
});
