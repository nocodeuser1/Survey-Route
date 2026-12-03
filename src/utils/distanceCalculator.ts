import type { Facility, Inspection } from '../lib/supabase';
import { isFacilityInspectionCurrent } from './inspectionUtils';
import { getCoords } from './coordinates';

export function calculateDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000; // Earth's radius in meters
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distance = R * c;

  return distance;
}

function toRadians(degrees: number): number {
  return degrees * (Math.PI / 180);
}

export interface NearbyFacilityWithDistance {
  facility: Facility;
  distance: number;
}

export function findNearbyFacilities(
  currentFacility: Facility,
  allFacilities: Facility[],
  radiusMeters: number = 200,
  inspections: Inspection[] = []
): NearbyFacilityWithDistance[] {
  const nearby: NearbyFacilityWithDistance[] = [];

  // Nothing is "near" a facility whose own location is unknown.
  const origin = getCoords(currentFacility);
  if (!origin) {
    return nearby;
  }

  // Group once instead of filtering every inspection for every facility.
  const inspectionsByFacility = new Map<string, Inspection[]>();
  for (const inspection of inspections) {
    const list = inspectionsByFacility.get(inspection.facility_id);
    if (list) list.push(inspection);
    else inspectionsByFacility.set(inspection.facility_id, [inspection]);
  }

  for (const facility of allFacilities) {
    if (facility.id === currentFacility.id) {
      continue;
    }

    // Same "complete" rule as route planning and the map: drafts never
    // count, a manual internal/external mark needs a date and expires like an
    // inspection, and sites inside the 60-day expiry window still need a visit.
    if (isFacilityInspectionCurrent(facility, inspectionsByFacility.get(facility.id) ?? [])) {
      continue;
    }

    // No coordinates on file — there's no distance to measure, so it can't be
    // "nearby". Skip rather than treating it as 0,0.
    const other = getCoords(facility);
    if (!other) {
      continue;
    }

    const distance = calculateDistance(
      origin.lat,
      origin.lng,
      other.lat,
      other.lng
    );

    if (distance <= radiusMeters) {
      nearby.push({ facility, distance });
    }
  }

  nearby.sort((a, b) => a.distance - b.distance);

  return nearby.slice(0, 5);
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '--';
  if (meters < 1000) {
    return `${Math.round(meters)}m`;
  } else {
    return `${(meters / 1000).toFixed(2)}km`;
  }
}

export function formatDistanceWithFeet(meters: number): string {
  if (!Number.isFinite(meters)) return '--';
  const feet = Math.round(meters * 3.28084);
  if (meters < 1000) {
    return `${Math.round(meters)}m (${feet}ft)`;
  } else {
    const miles = (feet / 5280).toFixed(2);
    return `${(meters / 1000).toFixed(2)}km (${miles}mi)`;
  }
}
