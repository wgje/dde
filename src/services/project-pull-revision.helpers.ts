import type { Project } from '../models';
import { isConflictProjectContentAligned } from './conflict-content-diff.helpers';

/**
 * smartMerge prepares a potential write (max version + 1, now). A pull that
 * reproduces the cloud content is not a write. Keep validated entities, locks
 * and local-only viewport preferences; only adopt the observed project clock.
 */
export function projectForPull(
  local: Project,
  remote: Project,
  validated: Project,
  conflictCount: number,
  hasPendingChanges: boolean,
): Project {
  if (hasPendingChanges || local.pendingSync || validated.pendingSync || local.syncSource === 'local-only'
    || conflictCount !== 0 || local.id !== remote.id || validated.id !== remote.id
    || remote.version == null || !Number.isSafeInteger(remote.version) || remote.version < (local.version ?? 0)
    || !remote.updatedAt || !Number.isFinite(Date.parse(remote.updatedAt))) return validated;

  // ProjectStateService overlays the device viewport, which isn't a project row field.
  if (!isConflictProjectContentAligned(validated, { ...remote, viewState: validated.viewState })) return validated;
  return { ...validated, version: remote.version, updatedAt: remote.updatedAt };
}
