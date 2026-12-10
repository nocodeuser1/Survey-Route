import type { FacilityStatus } from '../lib/supabase';

export const FACILITY_STATUS_OPTIONS: ReadonlyArray<{
  value: FacilityStatus;
  label: string;
}> = [
  { value: 'active', label: 'Active' },
  { value: 'shut_in', label: 'Shut-in' },
  { value: 'sold', label: 'Sold' },
];

export function normalizeFacilityStatus(status?: string | null): FacilityStatus {
  if (status === 'shut_in' || status === 'sold') return status;
  return 'active';
}

export function getFacilityStatusLabel(status?: string | null): string {
  switch (normalizeFacilityStatus(status)) {
    case 'shut_in':
      return 'Shut-in';
    case 'sold':
      return 'Sold';
    default:
      return 'Active';
  }
}

export function getFacilityStatusTextColor(status?: string | null): string {
  switch (normalizeFacilityStatus(status)) {
    case 'shut_in':
      return 'text-amber-600 dark:text-amber-400';
    case 'sold':
      return 'text-orange-600 dark:text-orange-400';
    default:
      return 'text-green-600 dark:text-green-400';
  }
}

export function buildFacilityStatusPatch(
  newStatus: FacilityStatus,
  todayIso: string = new Date().toISOString().slice(0, 10)
): { status: FacilityStatus; sold_at: string | null } {
  return {
    status: newStatus,
    sold_at: newStatus === 'sold' ? todayIso : null,
  };
}
