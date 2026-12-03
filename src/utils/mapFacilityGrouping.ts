import type { Facility, LDARLeak, LDARSubFacility, SPCCPlan } from '../lib/supabase';
import { getCoords } from './coordinates.ts';
import {
  BUCKET_SEVERITY_RANK,
  addCalendarDays,
  classifyDaysToBucket,
  diffCalendarDays,
  evaluateSubFacilityStatus,
  formatCountdownPill,
  parseIsoDateLocal,
  pickWorstBucket,
  type FacilityMapEvaluation,
  type MapComplianceBucket,
  type MapEffectiveSurveyKind,
  type MapFilterState,
} from './mapStatusEngine.ts';

export interface MapLocationUnit {
  id: string;
  kind: 'facility' | 'ldar_sub_facility' | 'spcc_berm';
  parentFacilityId: string;
  facility: Facility;
  subFacility?: LDARSubFacility;
  spccPlan?: SPCCPlan;
  name: string;
  unitType: string;
  unitTypeChip: string;
  isPrimaryParent: boolean;
  latitude: number;
  longitude: number;
  hasExplicitCoords: boolean;
  bucket: MapComplianceBucket;
  severityRank: number;
  summaryLabel: string;
  evaluation?: FacilityMapEvaluation;
}

export interface MapLocationGroup {
  id: string;
  primaryFacility: Facility;
  facilities: Facility[];
  units: MapLocationUnit[];
  subUnitCount: number;
  latitude: number;
  longitude: number;
  worstBucket: MapComplianceBucket;
  worstSeverityRank: number;
  availableTypeChips: string[];
  bucketCounts: Record<MapComplianceBucket, number>;
}

const PREFERRED_PRIMARY_TYPES = new Set([
  'compressor station',
  'central delivery point',
  'tank battery',
]);

export function inferSubFacilityType(sub: LDARSubFacility): string {
  if (sub.sub_type?.trim()) return sub.sub_type.trim();
  const name = sub.name || '';
  if (/recip|centrifugal|compressor|comp\b/i.test(name)) return 'Compressor';
  if (/closed\s*vent|\bcvs\b|vent\s*system/i.test(name)) return 'Closed Vent System';
  if (/tank|battery|thief/i.test(name)) return 'Tank Battery';
  if (/separator|\bsep\b|treater|heater/i.test(name)) return 'Separator';
  if (/flare|combustor|ecd/i.test(name)) return 'Flare / Combustor';
  if (/pneumatic|controller|pump/i.test(name)) return 'Pneumatic / Pump';
  if (/wellhead|well\b/i.test(name)) return 'Wellhead';
  return 'Sub-Facility';
}

export function haversineMiles(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 3959;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function computeDefaultPadOffsetCoords(
  parentLat: number,
  parentLng: number,
  index: number,
  total: number,
): { lat: number; lng: number } {
  const count = Math.max(1, total);
  const angle = (2 * Math.PI * index) / count - Math.PI / 2;
  const radiusMeters = 22;
  const dLat = (radiusMeters / 111_320) * Math.sin(angle);
  const cosLat = Math.max(0.1, Math.cos((parentLat * Math.PI) / 180));
  const dLng = (radiusMeters / (111_320 * cosLat)) * Math.cos(angle);
  return {
    lat: Number((parentLat + dLat).toFixed(7)),
    lng: Number((parentLng + dLng).toFixed(7)),
  };
}

function addYearsIso(iso: string, years: number): string {
  const base = parseIsoDateLocal(iso);
  if (Number.isNaN(base.getTime())) return iso;
  base.setFullYear(base.getFullYear() + years);
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, '0');
  const d = String(base.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function evaluateBermUnitFallback(
  facility: Facility,
  plan: SPCCPlan,
  bermTitle: string,
  dueSoonDays: number,
  todayIso?: string,
): { bucket: MapComplianceBucket; severityRank: number; summaryLabel: string } {
  const hasPlan = Boolean(plan.plan_url && plan.pe_stamp_date);
  if (plan.workflow_status === 'awaiting_pe_stamp' && !hasPlan && !plan.recertified_date) {
    return {
      bucket: 'upcoming',
      severityRank: BUCKET_SEVERITY_RANK.upcoming,
      summaryLabel: `${bermTitle}: Awaiting PE Stamp`,
    };
  }

  let dueDate: string | null = null;
  if (plan.plan_url || plan.pe_stamp_date || plan.recertified_date) {
    const baseIso = plan.recertified_date || plan.pe_stamp_date || null;
    if (baseIso) {
      dueDate = addYearsIso(baseIso, 5);
    }
  } else if (facility.first_prod_date) {
    dueDate = addCalendarDays(facility.first_prod_date, 180);
  }

  const daysUntilDue = diffCalendarDays(dueDate, todayIso);
  const bucket = classifyDaysToBucket(daysUntilDue, dueSoonDays);
  return {
    bucket,
    severityRank: BUCKET_SEVERITY_RANK[bucket],
    summaryLabel: `${bermTitle}: ${formatCountdownPill(daysUntilDue)}`,
  };
}

function pickPrimaryClusterIndex(
  members: Array<{ facility: Facility; coords: { lat: number; lng: number } }>,
): number {
  if (members.length <= 1) return 0;

  const withSubsIdx = members.findIndex(
    m =>
      Array.isArray(m.facility.ldar_equipment_inventory?.sub_facilities) &&
      m.facility.ldar_equipment_inventory.sub_facilities.length > 0,
  );
  if (withSubsIdx !== -1) return withSubsIdx;

  const preferredTypeIdx = members.findIndex(m =>
    PREFERRED_PRIMARY_TYPES.has((m.facility.ldar_facility_type || '').trim().toLowerCase()),
  );
  if (preferredTypeIdx !== -1) return preferredTypeIdx;

  return 0;
}

// Co-located facilities sharing a facility_group tag join one pad up to this far apart.
const SAME_GROUP_PAD_RADIUS_MILES = 0.35;
// Grid cell for the pad-grouping index (~0.7 mi of latitude).
const GRID_CELL_DEGREES = 0.01;
const LNG_CELL_COUNT = Math.round(360 / GRID_CELL_DEGREES);
// haversineMiles uses an earth radius of 3959 mi: one degree of latitude.
const MILES_PER_DEGREE_LAT = (3959 * Math.PI) / 180;

export function buildMapLocationGroups(params: {
  facilities: Facility[];
  evaluationsByFacilityId: Map<string, FacilityMapEvaluation>;
  effectiveKind: MapEffectiveSurveyKind;
  filter: MapFilterState;
  leaksByFacilityId?: Map<string, LDARLeak[]>;
  spccPlansByFacilityId?: Map<string, SPCCPlan[]>;
  padRadiusMiles?: number;
  todayIso?: string;
}): MapLocationGroup[] {
  const {
    facilities,
    evaluationsByFacilityId,
    effectiveKind,
    filter,
    leaksByFacilityId,
    spccPlansByFacilityId,
    padRadiusMiles = 0.075,
    todayIso,
  } = params;

  type ClusterMember = {
    facility: Facility;
    coords: { lat: number; lng: number };
  };

  const clusters: ClusterMember[][] = [];

  // Grid index over every member placed so far. A facility joins the FIRST
  // cluster (in creation order) holding any member within padRadiusMiles, or
  // within 0.35 mi with the same group tag. Checking only members in nearby
  // cells gives the same answer as scanning every cluster, without the
  // O(n²) cost on large accounts. Clusters only ever grow, so indexes stay valid.
  type IndexedMember = { clusterIdx: number; groupTag: string; lat: number; lng: number };
  const searchMiles = Math.max(padRadiusMiles, SAME_GROUP_PAD_RADIUS_MILES);
  const cellIndex = new Map<string, IndexedMember[]>();
  const cellKey = (latCell: number, lngCell: number) => `${latCell}:${lngCell}`;
  const latCellOf = (lat: number) => Math.floor(lat / GRID_CELL_DEGREES);
  const lngCellOf = (lng: number) =>
    ((Math.floor(lng / GRID_CELL_DEGREES) % LNG_CELL_COUNT) + LNG_CELL_COUNT) % LNG_CELL_COUNT;

  for (const facility of facilities) {
    const coords = getCoords(facility);
    if (!coords) continue;

    const groupTag = facility.facility_group?.trim() || '';

    // Search window, padded 1.5x so rounding near a threshold can't drop a match.
    const latSpan = (searchMiles / MILES_PER_DEGREE_LAT) * 1.5;
    const maxAbsLat = Math.min(90, Math.abs(coords.lat) + latSpan);
    const cosLat = Math.cos((maxAbsLat * Math.PI) / 180);
    const lngSpan = cosLat > 0.01 ? (latSpan / cosLat) : 360;
    const latLo = latCellOf(coords.lat - latSpan);
    const latHi = latCellOf(coords.lat + latSpan);
    let targetIdx = -1;
    const checkBucket = (bucket: IndexedMember[] | undefined) => {
      if (!bucket) return;
      for (const member of bucket) {
        if (targetIdx !== -1 && member.clusterIdx >= targetIdx) continue;
        const dist = haversineMiles(coords.lat, coords.lng, member.lat, member.lng);
        const matches =
          dist <= padRadiusMiles ||
          Boolean(
            groupTag &&
              member.groupTag &&
              groupTag === member.groupTag &&
              dist <= SAME_GROUP_PAD_RADIUS_MILES,
          );
        if (matches) targetIdx = member.clusterIdx;
      }
    };

    if (lngSpan >= 180) {
      // Next to a pole every longitude is close: check every member.
      cellIndex.forEach(checkBucket);
    } else {
      const lngSteps =
        Math.floor((coords.lng + lngSpan) / GRID_CELL_DEGREES) -
        Math.floor((coords.lng - lngSpan) / GRID_CELL_DEGREES) + 1;
      const lngStart = lngCellOf(coords.lng - lngSpan);
      for (let latCell = latLo; latCell <= latHi; latCell++) {
        for (let step = 0; step < lngSteps; step++) {
          checkBucket(cellIndex.get(cellKey(latCell, (lngStart + step) % LNG_CELL_COUNT)));
        }
      }
    }

    let clusterIdx: number;
    if (targetIdx !== -1) {
      clusters[targetIdx].push({ facility, coords });
      clusterIdx = targetIdx;
    } else {
      clusters.push([{ facility, coords }]);
      clusterIdx = clusters.length - 1;
    }

    const key = cellKey(latCellOf(coords.lat), lngCellOf(coords.lng));
    const entry: IndexedMember = { clusterIdx, groupTag, lat: coords.lat, lng: coords.lng };
    const bucket = cellIndex.get(key);
    if (bucket) bucket.push(entry);
    else cellIndex.set(key, [entry]);
  }

  return clusters.map(cluster => {
    const primaryIdx = pickPrimaryClusterIndex(cluster);
    const orderedMembers =
      primaryIdx === 0
        ? cluster
        : [
            cluster[primaryIdx],
            ...cluster.filter((_, idx) => idx !== primaryIdx),
          ];

    const primaryMember = orderedMembers[0];
    const primaryFacility = primaryMember.facility;
    const units: MapLocationUnit[] = [];

    // 1. Add facility units (primary parent first, then co-located sibling facilities)
    orderedMembers.forEach(({ facility, coords }, idx) => {
      const evaluation = evaluationsByFacilityId.get(facility.id);
      const unitType = facility.ldar_facility_type?.trim() || 'Well Site';
      const bucket = evaluation?.bucket ?? 'no_deadline';

      units.push({
        id: `facility:${facility.id}`,
        kind: 'facility',
        parentFacilityId: facility.id,
        facility,
        name: facility.name,
        unitType,
        unitTypeChip: unitType.toUpperCase(),
        isPrimaryParent: idx === 0,
        latitude: coords.lat,
        longitude: coords.lng,
        hasExplicitCoords: true,
        bucket,
        severityRank: evaluation?.severityRank ?? BUCKET_SEVERITY_RANK[bucket],
        summaryLabel: evaluation?.summaryLabel ?? 'No deadline set',
        evaluation,
      });
    });

    // 2. Add LDAR sub-facilities and SPCC containment berms
    for (const { facility, coords } of orderedMembers) {
      const evaluation = evaluationsByFacilityId.get(facility.id);

      if (effectiveKind === 'ldar' || effectiveKind === 'all') {
        const subs = Array.isArray(facility.ldar_equipment_inventory?.sub_facilities)
          ? facility.ldar_equipment_inventory.sub_facilities
          : [];
        const unplacedTotal = subs.filter(sub => getCoords(sub) === null).length;
        let unplacedIdx = 0;

        for (const sub of subs) {
          const explicitCoords = getCoords(sub);
          const hasExplicitCoords = explicitCoords !== null;
          const pos =
            explicitCoords ??
            computeDefaultPadOffsetCoords(
              coords.lat,
              coords.lng,
              unplacedIdx++,
              unplacedTotal,
            );

          const subEval = evaluateSubFacilityStatus({
            parentFacility: facility,
            subFacility: sub,
            dueSoonDays: filter.dueSoonDays,
            leaks: leaksByFacilityId?.get(facility.id),
            statusLens: filter.statusLens,
            todayIso,
          });
          const subUnitType = inferSubFacilityType(sub);

          units.push({
            id: `sub:${facility.id}:${sub.id}`,
            kind: 'ldar_sub_facility',
            parentFacilityId: facility.id,
            facility,
            subFacility: sub,
            name: sub.name,
            unitType: subUnitType,
            unitTypeChip: subUnitType.toUpperCase(),
            isPrimaryParent: false,
            latitude: pos.lat,
            longitude: pos.lng,
            hasExplicitCoords,
            bucket: subEval.bucket,
            severityRank: subEval.severityRank,
            summaryLabel: subEval.summaryLabel,
          });
        }
      }

      if (effectiveKind === 'spcc_plan') {
        const plans = spccPlansByFacilityId?.get(facility.id) ?? [];
        if (plans.length > 1) {
          plans.forEach((plan, bermIdx) => {
            const bermTitle = `Berm ${plan.berm_index}${plan.berm_label ? ` — ${plan.berm_label}` : ''}`;
            const evaluatedBerm = evaluation?.surveyItems.find(
              item => item.id === `spcc-plan:${facility.id}:${plan.id}`,
            );

            const status = evaluatedBerm
              ? {
                  bucket: evaluatedBerm.bucket,
                  severityRank: evaluatedBerm.severityRank,
                  summaryLabel: `${evaluatedBerm.title}: ${evaluatedBerm.countdownLabel}`,
                }
              : evaluateBermUnitFallback(
                  facility,
                  plan,
                  bermTitle,
                  filter.dueSoonDays,
                  todayIso,
                );

            const pos = computeDefaultPadOffsetCoords(
              coords.lat,
              coords.lng,
              bermIdx,
              plans.length,
            );

            units.push({
              id: `berm:${facility.id}:${plan.id}`,
              kind: 'spcc_berm',
              parentFacilityId: facility.id,
              facility,
              spccPlan: plan,
              name: bermTitle,
              unitType: 'Containment Berm',
              unitTypeChip: 'CONTAINMENT BERM',
              isPrimaryParent: false,
              latitude: pos.lat,
              longitude: pos.lng,
              hasExplicitCoords: false,
              bucket: status.bucket,
              severityRank: status.severityRank,
              summaryLabel: status.summaryLabel,
            });
          });
        }
      }
    }

    const bucketCounts: Record<MapComplianceBucket, number> = {
      overdue: 0,
      due_soon: 0,
      upcoming: 0,
      no_deadline: 0,
    };
    const availableTypeChips: string[] = [];
    const seenChips = new Set<string>();

    for (const unit of units) {
      bucketCounts[unit.bucket] += 1;
      if (!seenChips.has(unit.unitTypeChip)) {
        seenChips.add(unit.unitTypeChip);
        availableTypeChips.push(unit.unitTypeChip);
      }
    }

    const worstBucket = pickWorstBucket(units.map(u => u.bucket));

    return {
      id: `group:${primaryFacility.id}`,
      primaryFacility,
      facilities: orderedMembers.map(m => m.facility),
      units,
      subUnitCount: Math.max(0, units.length - 1),
      latitude: primaryMember.coords.lat,
      longitude: primaryMember.coords.lng,
      worstBucket,
      worstSeverityRank: BUCKET_SEVERITY_RANK[worstBucket],
      availableTypeChips,
      bucketCounts,
    };
  });
}

export interface GroupRouteStop<T extends { day: number; stopIndex: number }> {
  facility: Facility;
  info: T;
}

export interface GroupRouteStopSummary<T extends { day: number; stopIndex: number }> {
  /** Routed members of the pad, ordered by day then stop number. */
  stops: GroupRouteStop<T>[];
  /** Compact marker label: D2-3, D2-3,4 (two stops, one day) or D2-3+N. Null when nothing is routed. */
  label: string | null;
  /** First stop by (day, stop): drives the marker colour and its day. */
  primaryInfo: T | null;
  /** Every stop for the tooltip, e.g. "Stops: D2-3, D2-4". Empty when nothing is routed. */
  tooltipStops: string;
}

/**
 * Collect every routed member of a pad so a marker standing for several
 * stops can say so, instead of showing only the primary facility's stop.
 */
export function summarizeGroupRouteStops<T extends { day: number; stopIndex: number }>(
  group: Pick<MapLocationGroup, 'facilities'>,
  routeDayByFacilityId: Map<string, T>,
): GroupRouteStopSummary<T> {
  const seen = new Set<string>();
  const stops: GroupRouteStop<T>[] = [];
  for (const facility of group.facilities) {
    if (seen.has(facility.id)) continue;
    seen.add(facility.id);
    const info = routeDayByFacilityId.get(facility.id);
    if (info) stops.push({ facility, info });
  }
  stops.sort((a, b) => a.info.day - b.info.day || a.info.stopIndex - b.info.stopIndex);

  if (stops.length === 0) {
    return { stops, label: null, primaryInfo: null, tooltipStops: '' };
  }

  const first = stops[0].info;
  let label: string;
  if (stops.length === 1) {
    label = `D${first.day}-${first.stopIndex}`;
  } else if (stops.length === 2 && stops[1].info.day === first.day) {
    label = `D${first.day}-${first.stopIndex},${stops[1].info.stopIndex}`;
  } else {
    label = `D${first.day}-${first.stopIndex}+${stops.length - 1}`;
  }

  return {
    stops,
    label,
    primaryInfo: first,
    tooltipStops: `Stops: ${stops.map(s => `D${s.info.day}-${s.info.stopIndex}`).join(', ')}`,
  };
}
