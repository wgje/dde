import type { BackupLocalState } from '../../supabase/functions/_shared/backup-utils';
import {
  collectLocalMutationRecoveryValidationErrors,
  type DataSafetyLocalMutationRecovery,
} from './local-mutation-data-safety-bridge';

/**
 * Full-backup restore preflight. The bridge owns binding, owner, journal and
 * source-row validation; callers only use the returned value after this gate.
 */
export async function validateLocalMutationRecoveryForFullBackupRestore(
  localState: BackupLocalState | undefined,
  ownerUserId: string,
): Promise<DataSafetyLocalMutationRecovery | undefined> {
  const supplied = localState?.localMutationRecovery;
  const errors = await collectLocalMutationRecoveryValidationErrors(supplied, ownerUserId);
  if (errors.length > 0) throw new Error(errors.join('; '));
  return supplied === undefined || supplied === null
    ? undefined
    : supplied as DataSafetyLocalMutationRecovery;
}
