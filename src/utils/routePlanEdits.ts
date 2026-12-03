// Pure helpers for App's whole-plan route edits. No React or Supabase imports,
// so node --test can load this file directly.
//
// Stop `index` values are NOT identities. Generated plans number stops per
// optimizer run (restarting at 1 for every team), day rebuilds number them by
// account position, and the route list writes its own numbering. Two stops on
// one day can therefore share an index. Everything here identifies a stop by
// facility id (legacy stops without one fall back to name) and treats indexes
// only as day-local display handles.

export interface RoutePlanStopLike {
  id?: string;
  name: string;
  index: number;
  latitude: number;
  longitude: number;
}

export interface RoutePlanDayLike<Stop extends RoutePlanStopLike = RoutePlanStopLike> {
  day: number;
  facilities: Stop[];
  sequence: number[];
}

/** `id:<id>` for stops with a facility id, `name:<name>` for legacy stops. */
export const routeStopKey = (stop: { id?: string; name: string }): string =>
  stop.id ? `id:${stop.id}` : `name:${stop.name}`;

/**
 * Day-local starting order (1-based positions into `stopIndexes`) for a day
 * rebuild. The saved sequence is honoured only when it maps one-to-one onto
 * the day's stops; duplicate numbers are resolved in array order. Anything
 * else falls back to array order, which every producer keeps in lockstep with
 * the sequence (calculateDayRoute builds facilities from the sequence, moves
 * append to both arrays). The rebuild re-optimizes the order anyway, so the
 * fallback can only change which local optimum 2-opt lands on — it can never
 * duplicate or drop a stop.
 */
export const startingSequenceForRebuild = (
  stopIndexes: number[],
  sequence: number[],
): number[] => {
  const positionsByIndex = new Map<number, number[]>();
  stopIndexes.forEach((stopIndex, position) => {
    const queue = positionsByIndex.get(stopIndex) ?? [];
    queue.push(position + 1);
    positionsByIndex.set(stopIndex, queue);
  });
  const resolved: number[] = [];
  for (const entry of sequence) {
    const queue = positionsByIndex.get(entry);
    const next = queue?.shift();
    if (next === undefined) break;
    resolved.push(next);
  }
  const arrayOrder = stopIndexes.map((_, position) => position + 1);
  if (resolved.length !== stopIndexes.length) return arrayOrder;
  if (new Set(resolved).size !== stopIndexes.length) return arrayOrder;
  return resolved;
};

/**
 * Renumber one day's stops with `indexFor` and rewrite its sequence to match.
 * Every other field of the day (startTime, returnBy, team tags…) is kept.
 */
export const normalizeRouteDayIndexes = <Day extends RoutePlanDayLike>(
  route: Day,
  indexFor: (stop: Day['facilities'][number], position: number) => number,
): Day => {
  const oldIndexes = route.facilities.map(stop => stop.index);
  const order = startingSequenceForRebuild(oldIndexes, route.sequence);
  const facilities = route.facilities.map((stop, position) => ({
    ...stop,
    index: indexFor(stop, position),
  }));
  return {
    ...route,
    facilities,
    sequence: order.map(position => facilities[position - 1].index),
  };
};

/**
 * Locate a stop in the plan. A facility id (or legacy name) wins over the
 * day/index captured when the user tapped, because an earlier edit may have
 * moved the stop or renumbered its day. `preferDay` breaks ties.
 * Returns null when nothing matches, or when an index-only lookup is ambiguous.
 */
export const findRouteStop = <Day extends RoutePlanDayLike>(
  routes: Day[],
  target: { facilityId?: string; legacyName?: string; index?: number; preferDay?: number },
): { route: Day; stop: Day['facilities'][number] } | null => {
  const ordered = target.preferDay == null
    ? routes
    : [
        ...routes.filter(route => route.day === target.preferDay),
        ...routes.filter(route => route.day !== target.preferDay),
      ];
  if (target.facilityId || target.legacyName) {
    for (const route of ordered) {
      const stop = route.facilities.find(candidate => (
        target.facilityId && candidate.id
          ? candidate.id === target.facilityId
          : !candidate.id && target.legacyName != null && candidate.name === target.legacyName
      ));
      if (stop) return { route, stop };
    }
    return null;
  }
  if (target.index == null || target.preferDay == null) return null;
  const route = routes.find(candidate => candidate.day === target.preferDay);
  if (!route) return null;
  const matches = route.facilities.filter(stop => stop.index === target.index);
  return matches.length === 1 ? { route, stop: matches[0] } : null;
};

/** Remove one stop (by reference) and one matching sequence slot from a day. */
export const withoutRouteStop = <Day extends RoutePlanDayLike>(
  route: Day,
  stop: Day['facilities'][number],
): Day => {
  const sequence = [...route.sequence];
  const slot = sequence.indexOf(stop.index);
  if (slot >= 0) sequence.splice(slot, 1);
  return {
    ...route,
    facilities: route.facilities.filter(candidate => candidate !== stop),
    sequence,
  };
};

/**
 * Stops whose facility record no longer exists. Stops with an id match by
 * id; legacy stops match by name (a name shared by several facilities still
 * counts as present, so it is never flagged).
 */
export const findRouteStopsWithoutFacility = (
  routes: Array<{ day: number; facilities: Array<{ id?: string; name: string }> }>,
  facilities: Array<{ id: string; name: string }>,
): Array<{ name: string; day: number }> => {
  const ids = new Set(facilities.map(facility => facility.id));
  const names = new Set(facilities.map(facility => facility.name));
  const missing: Array<{ name: string; day: number }> = [];
  for (const route of routes) {
    for (const stop of route.facilities) {
      const present = stop.id ? ids.has(stop.id) : names.has(stop.name);
      if (!present) missing.push({ name: stop.name, day: route.day });
    }
  }
  return missing;
};

const EARTH_RADIUS_MILES = 3958.8;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const milesBetween = (
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number => {
  const dLat = toRadians(b.latitude - a.latitude);
  const dLng = toRadians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
};

export interface InsertionCandidateDay {
  day: number;
  stops: Array<{ latitude: number; longitude: number }>;
  /** True when the day already holds the maximum number of stops allowed. */
  full: boolean;
}

/**
 * Pick the day a new stop should join: the non-full candidate whose closest
 * existing stop is nearest. Empty candidate days are used only when no day
 * with stops has room. Returns null when no candidate has room.
 */
export const chooseInsertionDay = (
  candidates: InsertionCandidateDay[],
  point: { latitude: number; longitude: number },
): number | null => {
  let bestDay: number | null = null;
  let bestDistance = Infinity;
  let firstEmptyDay: number | null = null;
  for (const candidate of candidates) {
    if (candidate.full) continue;
    if (candidate.stops.length === 0) {
      if (firstEmptyDay === null) firstEmptyDay = candidate.day;
      continue;
    }
    for (const stop of candidate.stops) {
      const distance = milesBetween(stop, point);
      if (Number.isFinite(distance) && distance < bestDistance) {
        bestDistance = distance;
        bestDay = candidate.day;
      }
    }
  }
  return bestDay ?? firstEmptyDay;
};
