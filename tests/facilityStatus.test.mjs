import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FACILITY_STATUS_OPTIONS,
  normalizeFacilityStatus,
  getFacilityStatusLabel,
  getFacilityStatusTextColor,
  buildFacilityStatusPatch,
} from '../src/utils/facilityStatus.ts';

describe('facilityStatus helpers', () => {
  it('exposes Active, Shut-in, and Sold options in order', () => {
    assert.deepEqual(FACILITY_STATUS_OPTIONS, [
      { value: 'active', label: 'Active' },
      { value: 'shut_in', label: 'Shut-in' },
      { value: 'sold', label: 'Sold' },
    ]);
  });

  it('defaults unknown/missing statuses to active', () => {
    assert.equal(normalizeFacilityStatus(undefined), 'active');
    assert.equal(normalizeFacilityStatus(null), 'active');
    assert.equal(normalizeFacilityStatus(''), 'active');
    assert.equal(normalizeFacilityStatus('active'), 'active');
    assert.equal(normalizeFacilityStatus('shut_in'), 'shut_in');
    assert.equal(normalizeFacilityStatus('sold'), 'sold');
  });

  it('returns human-readable labels and distinct text colors', () => {
    assert.equal(getFacilityStatusLabel('active'), 'Active');
    assert.equal(getFacilityStatusLabel('shut_in'), 'Shut-in');
    assert.equal(getFacilityStatusLabel('sold'), 'Sold');

    assert.match(getFacilityStatusTextColor('active'), /green/);
    assert.match(getFacilityStatusTextColor('shut_in'), /amber/);
    assert.match(getFacilityStatusTextColor('sold'), /orange/);
  });

  it('sets sold_at only when status is sold and clears it for active or shut_in', () => {
    assert.deepEqual(buildFacilityStatusPatch('sold', '2026-12-09'), {
      status: 'sold',
      sold_at: '2026-12-09',
    });
    assert.deepEqual(buildFacilityStatusPatch('shut_in', '2026-12-09'), {
      status: 'shut_in',
      sold_at: null,
    });
    assert.deepEqual(buildFacilityStatusPatch('active', '2026-12-09'), {
      status: 'active',
      sold_at: null,
    });
  });
});
