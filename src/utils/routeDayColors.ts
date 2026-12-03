/**
 * One palette for route days, shared by the route map, the day-by-day route
 * list and Survey Mode, so Day N is the same colour everywhere.
 * Day 1 → index 0. Days past the end wrap around.
 */
export const ROUTE_DAY_COLORS = [
  '#3B82F6', // Blue
  '#EF4444', // Red
  '#10B981', // Green
  '#F59E0B', // Amber
  '#EC4899', // Pink
  '#14B8A6', // Teal
  '#F97316', // Orange
  '#06B6D4', // Cyan
  '#84CC16', // Lime
  '#F43F5E', // Rose
  '#0EA5E9', // Sky Blue
  '#22C55E', // Bright Green
  '#EAB308', // Yellow
  '#D946EF', // Fuchsia
  '#FB923C', // Light Orange
  '#2DD4BF', // Bright Teal
  '#4ADE80', // Light Green
  '#FBBF24', // Light Yellow
  '#F472B6', // Light Pink
  '#38BDF8', // Light Sky Blue
  '#A3E635', // Bright Lime
  '#DC2626', // Dark Red
  '#059669', // Dark Green
  '#EA580C', // Dark Orange
] as const;

export function getRouteDayColor(day: number): string {
  const n = ROUTE_DAY_COLORS.length;
  const i = Number.isFinite(day) && day >= 1 ? Math.floor(day - 1) % n : 0;
  return ROUTE_DAY_COLORS[(i + n) % n];
}
