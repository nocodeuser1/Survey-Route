import type {
  LDARObservationPathData,
  LDARObservationPathStop,
  LDARObservationPathWaypoint,
} from '../lib/supabase';

export const PATH_SCHEMA_VERSION = 2;

/** Catmull-Rom → cubic Bezier "M ... C ... C ..." path string. */
export function smoothPathD(points: Array<{ x: number; y: number }>, w: number, h: number): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    const p = points[0];
    return `M ${p.x * w} ${p.y * h}`;
  }
  const pts = points.map((p) => ({ x: p.x * w, y: p.y * h }));
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? pts[i + 1];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

export function waypointTrailsStop(
  w: LDARObservationPathWaypoint,
  stop: LDARObservationPathStop,
  legacyFirstNumber: number,
): boolean {
  if (w.afterStopId) return w.afterStopId === stop.id;
  return (w.afterStop ?? legacyFirstNumber) === stop.number;
}

/**
 * Returns the set of waypoint IDs that actually participate in an active
 * segment between two consecutive on-path stops (`seq[0 .. seq.length - 2]`).
 * Waypoints attached to `offPath` stops or trailing the final stop are inactive.
 */
export function getActiveSegmentWaypointIds(
  stops: LDARObservationPathStop[],
  waypoints: LDARObservationPathWaypoint[],
): Set<string> {
  const seq = stops.filter((s) => !s.offPath);
  const active = new Set<string>();
  if (seq.length < 2) return active;
  const legacyFirstNumber = seq[0].number;
  for (let i = 0; i < seq.length - 1; i++) {
    const stop = seq[i];
    for (const w of waypoints) {
      if (waypointTrailsStop(w, stop, legacyFirstNumber)) {
        active.add(w.id);
      }
    }
  }
  return active;
}

/**
 * Prunes waypoints orphaned when a stop is deleted, plus any waypoints that
 * would trail the new final stop (which has no outgoing segment).
 */
export function pruneWaypointsForStopDelete(
  stopsBeforeDelete: LDARObservationPathStop[],
  waypoints: LDARObservationPathWaypoint[],
  deletedStopId: string,
): LDARObservationPathWaypoint[] {
  const deletedStop = stopsBeforeDelete.find((s) => s.id === deletedStopId);
  const remainingStops = stopsBeforeDelete.filter((s) => s.id !== deletedStopId);
  const remainingSeq = remainingStops.filter((s) => !s.offPath);
  const legacyFirst = stopsBeforeDelete.length ? stopsBeforeDelete[0].number : 1;
  const finalOnPathStop = remainingSeq.length > 0 ? remainingSeq[remainingSeq.length - 1] : null;
  const validStopIds = new Set(remainingStops.map((s) => s.id));

  return waypoints.filter((w) => {
    if (deletedStop && waypointTrailsStop(w, deletedStop, legacyFirst)) return false;
    if (w.afterStopId && !validStopIds.has(w.afterStopId)) return false;
    if (finalOnPathStop && waypointTrailsStop(w, finalOnPathStop, remainingSeq[0]?.number ?? 1)) {
      return false;
    }
    return true;
  });
}

/**
 * Traces the walking path through on-path stops in ARRAY order, inserting each
 * stop's trailing waypoints (by `afterStopId`) after it.
 */
export function tracedPointsSimple(
  stops: LDARObservationPathStop[],
  waypoints: LDARObservationPathWaypoint[],
): Array<{ x: number; y: number }> {
  const seq = stops.filter((s) => !s.offPath);
  if (seq.length === 0) return [];
  if (seq.length === 1) return seq.map((s) => ({ x: s.x, y: s.y }));

  const legacyFirstNumber = seq[0].number;
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < seq.length; i++) {
    const stop = seq[i];
    out.push({ x: stop.x, y: stop.y });
    if (i < seq.length - 1) {
      const segWps = waypoints.filter((w) => waypointTrailsStop(w, stop, legacyFirstNumber));
      segWps.forEach((w) => out.push({ x: w.x, y: w.y }));
    }
  }
  return out;
}

export function pointToSegmentDistance(
  p: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const px = p.x - a.x;
    const py = p.y - a.y;
    return Math.sqrt(px * px + py * py);
  }
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  const ex = p.x - projX;
  const ey = p.y - projY;
  return Math.sqrt(ex * ex + ey * ey);
}

/**
 * Given a click point in normalized 0..1 coords, identifies the closest
 * sub-segment along the rendered path and returns both the owning stop
 * (`afterStopId`, `afterStop`) AND `insertAfterWaypointId` (`null` when the
 * clicked sub-segment starts at the stop itself, or the preceding waypoint's
 * `id` when clicking between two existing waypoints / between a waypoint and
 * the next stop).
 */
export function inferAfterStop(
  clickN: { x: number; y: number },
  stops: LDARObservationPathStop[],
  waypoints: LDARObservationPathWaypoint[],
): { afterStopId: string; afterStop: number; insertAfterWaypointId: string | null } | null {
  const seq = stops.filter((s) => !s.offPath);
  if (seq.length === 0) return null;
  if (seq.length === 1) {
    return { afterStopId: seq[0].id, afterStop: seq[0].number, insertAfterWaypointId: null };
  }
  const legacyFirstNumber = seq[0].number;
  type Tagged = {
    x: number;
    y: number;
    ownerId: string;
    ownerNumber: number;
    waypointId: string | null;
  };
  const tagged: Tagged[] = [];
  for (let i = 0; i < seq.length; i++) {
    const stop = seq[i];
    const owner = i < seq.length - 1 ? stop : seq[i - 1];
    tagged.push({
      x: stop.x,
      y: stop.y,
      ownerId: owner.id,
      ownerNumber: owner.number,
      waypointId: null,
    });
    if (i < seq.length - 1) {
      const segWps = waypoints.filter((w) => waypointTrailsStop(w, stop, legacyFirstNumber));
      segWps.forEach((w) =>
        tagged.push({
          x: w.x,
          y: w.y,
          ownerId: stop.id,
          ownerNumber: stop.number,
          waypointId: w.id,
        }),
      );
    }
  }
  let best = Infinity;
  let bestId = seq[0].id;
  let bestNumber = seq[0].number;
  let bestInsertAfterWpId: string | null = null;
  for (let i = 0; i < tagged.length - 1; i++) {
    const a = tagged[i];
    const b = tagged[i + 1];
    const d = pointToSegmentDistance(clickN, a, b);
    if (d < best) {
      best = d;
      bestId = a.ownerId;
      bestNumber = a.ownerNumber;
      bestInsertAfterWpId = a.waypointId;
    }
  }
  return {
    afterStopId: bestId,
    afterStop: bestNumber,
    insertAfterWaypointId: bestInsertAfterWpId,
  };
}

/**
 * Inserts `newWp` into `waypoints` in exact segment-traversal order so clicking
 * an earlier sub-segment of a multi-waypoint segment never folds the curve backward.
 */
export function insertWaypointInSegmentOrder(
  waypoints: LDARObservationPathWaypoint[],
  stops: LDARObservationPathStop[],
  newWp: LDARObservationPathWaypoint,
  insertAfterWaypointId: string | null | undefined,
): LDARObservationPathWaypoint[] {
  if (insertAfterWaypointId) {
    const afterIdx = waypoints.findIndex((w) => w.id === insertAfterWaypointId);
    if (afterIdx >= 0) {
      const next = [...waypoints];
      next.splice(afterIdx + 1, 0, newWp);
      return next;
    }
  }
  if (newWp.afterStopId) {
    const seq = stops.filter((s) => !s.offPath);
    const legacyFirst = seq[0]?.number ?? 1;
    const ownerStop = stops.find((s) => s.id === newWp.afterStopId);
    if (ownerStop) {
      // Clicked on the sub-segment directly leaving `ownerStop` (before its first waypoint)
      const firstExistingIdx = waypoints.findIndex((w) =>
        waypointTrailsStop(w, ownerStop, legacyFirst),
      );
      if (firstExistingIdx >= 0) {
        const next = [...waypoints];
        next.splice(firstExistingIdx, 0, newWp);
        return next;
      }
    }
  }
  return [...waypoints, newWp];
}

export function normalizePathData(d: LDARObservationPathData): LDARObservationPathData {
  const stops = (d.stops ?? []).map((s, i) => ({
    ...s,
    id: s.id ?? `s_load_${i}_${Math.random().toString(36).slice(2, 6)}`,
  }));
  if ((d.schemaVersion ?? 1) < PATH_SCHEMA_VERSION) {
    stops.sort((a, b) => a.number - b.number);
  }

  const firstNumber = stops.length ? stops[0].number : 1;
  const idByNumber = new Map<number, string>();
  for (const s of stops) if (!idByNumber.has(s.number)) idByNumber.set(s.number, s.id);

  const waypoints = (d.waypoints ?? []).map((w, i) => {
    const id = w.id ?? `w_load_${i}_${Math.random().toString(36).slice(2, 6)}`;
    const afterStopId = w.afterStopId ?? idByNumber.get(w.afterStop ?? firstNumber);
    return { ...w, id, afterStopId };
  });

  return { ...d, stops, waypoints, schemaVersion: PATH_SCHEMA_VERSION };
}
