/**
 * On-device inspection backups (localStorage `inspection_draft_<facility>_<scope>`).
 *
 * The backup is the only copy of answers typed since the last server save, so
 * nothing here deletes a backup because it looks old: superseded and dismissed
 * backups are only skipped by the recovery prompt. Backups are deleted when the
 * form saves or the user explicitly discards.
 *
 * Older builds keyed the backup by whichever id the opening screen passed
 * (account id, auth user id or a demo id). New backups use one key per
 * facility and account; reads look at every key for the facility so backups
 * written by older builds are still found.
 */

export const INSPECTION_BACKUP_PREFIX = 'inspection_draft_';

export interface InspectionDeviceBackup<R = unknown> {
  responses: R[];
  timestamp: string;
  facilityId?: string;
  accountId?: string;
  /** Server inspection the form was editing when the backup was written. */
  inspectionId?: string | null;
  /** Set by "Dismiss" on the recovery prompt; the form still restores it. */
  recoveryDismissed?: boolean;
}

/** Trailing underscore so facility "f1" never matches "f10". */
const facilityPrefix = (facilityId: string) => `${INSPECTION_BACKUP_PREFIX}${facilityId}_`;

export function inspectionBackupKey(facilityId: string, scope: string): string {
  return `${facilityPrefix(facilityId)}${scope}`;
}

function parseBackup<R>(raw: string | null): InspectionDeviceBackup<R> | null {
  if (!raw) return null;
  try {
    const backup = JSON.parse(raw) as Partial<InspectionDeviceBackup<R>>;
    if (!Array.isArray(backup.responses) || typeof backup.timestamp !== 'string') return null;
    if (!Number.isFinite(new Date(backup.timestamp).getTime())) return null;
    return backup as InspectionDeviceBackup<R>;
  } catch {
    return null;
  }
}

function storageKeys(): string[] {
  try {
    return Object.keys(localStorage);
  } catch {
    return [];
  }
}

/** Newest valid backup for a facility across current and legacy keys. */
export function readNewestFacilityBackup<R = unknown>(facilityId: string): { key: string; backup: InspectionDeviceBackup<R> } | null {
  const prefix = facilityPrefix(facilityId);
  let newest: { key: string; backup: InspectionDeviceBackup<R> } | null = null;
  for (const key of storageKeys()) {
    if (!key.startsWith(prefix)) continue;
    let backup: InspectionDeviceBackup<R> | null = null;
    try {
      backup = parseBackup<R>(localStorage.getItem(key));
    } catch {
      backup = null;
    }
    if (!backup) continue;
    if (!newest || new Date(backup.timestamp).getTime() > new Date(newest.backup.timestamp).getTime()) {
      newest = { key, backup };
    }
  }
  return newest;
}

/** Remove every backup for a facility (current and legacy keys). */
export function clearFacilityBackups(facilityId: string): void {
  const prefix = facilityPrefix(facilityId);
  for (const key of storageKeys()) {
    if (!key.startsWith(prefix)) continue;
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore storage errors
    }
  }
}

/** "Not now" on the recovery prompt: keep the backup, stop prompting for it. */
export function snoozeBackup(key: string): void {
  try {
    const backup = parseBackup(localStorage.getItem(key));
    if (!backup) return;
    localStorage.setItem(key, JSON.stringify({ ...backup, recoveryDismissed: true }));
  } catch {
    // ignore storage errors
  }
}

interface InspectionLike {
  facility_id: string;
  status: string;
  updated_at?: string | null;
}

/** updated_at of the facility's newest completed inspection, if any. */
export function newestCompletedAt(inspections: readonly InspectionLike[], facilityId: string): string | null {
  let newest: string | null = null;
  let newestMs = -Infinity;
  for (const inspection of inspections) {
    if (inspection.facility_id !== facilityId || inspection.status !== 'completed' || !inspection.updated_at) continue;
    const ms = new Date(inspection.updated_at).getTime();
    if (Number.isFinite(ms) && ms > newestMs) {
      newestMs = ms;
      newest = inspection.updated_at;
    }
  }
  return newest;
}

/**
 * A completion replaces a backup written before it. The grace window also
 * covers backups an older build re-wrote while the form closed after
 * completing (stamped seconds to minutes after the completion's updated_at).
 */
export const BACKUP_SUPERSEDED_GRACE_MS = 10 * 60 * 1000;

export function isBackupSuperseded(backupTimestamp: string, completedAt?: string | null): boolean {
  if (!completedAt) return false;
  const backupMs = new Date(backupTimestamp).getTime();
  const completedMs = new Date(completedAt).getTime();
  if (!Number.isFinite(backupMs) || !Number.isFinite(completedMs)) return false;
  return backupMs <= completedMs + BACKUP_SUPERSEDED_GRACE_MS;
}

/**
 * The backup the Survey Mode recovery prompt should offer: newest backup for a
 * facility on the list that is not dismissed, not linked to an inspection that
 * has since been completed, and not older than the facility's newest completion.
 */
export function pickRecoverableBackup(
  facilityIds: ReadonlySet<string>,
  inspections: readonly (InspectionLike & { id: string })[],
): { key: string; facilityId: string; backup: InspectionDeviceBackup } | null {
  const completedIds = new Set(inspections.filter(i => i.status === 'completed').map(i => i.id));
  // Newest backup per listed facility, from one pass over storage. Facility ids
  // are UUIDs (no underscores), so the id is the segment after the prefix.
  const newestByFacility = new Map<string, { key: string; backup: InspectionDeviceBackup }>();
  for (const key of storageKeys()) {
    if (!key.startsWith(INSPECTION_BACKUP_PREFIX)) continue;
    const facilityId = key.slice(INSPECTION_BACKUP_PREFIX.length).split('_')[0];
    if (!facilityIds.has(facilityId)) continue;
    let backup: InspectionDeviceBackup | null = null;
    try {
      backup = parseBackup(localStorage.getItem(key));
    } catch {
      backup = null;
    }
    if (!backup) continue;
    const current = newestByFacility.get(facilityId);
    if (!current || new Date(backup.timestamp).getTime() > new Date(current.backup.timestamp).getTime()) {
      newestByFacility.set(facilityId, { key, backup });
    }
  }
  let chosen: { key: string; facilityId: string; backup: InspectionDeviceBackup } | null = null;
  for (const [facilityId, { key, backup }] of newestByFacility) {
    if (backup.recoveryDismissed) continue;
    if (backup.inspectionId && completedIds.has(backup.inspectionId)) continue;
    if (isBackupSuperseded(backup.timestamp, newestCompletedAt(inspections, facilityId))) continue;
    if (!chosen || new Date(backup.timestamp).getTime() > new Date(chosen.backup.timestamp).getTime()) {
      chosen = { key, facilityId, backup };
    }
  }
  return chosen;
}
