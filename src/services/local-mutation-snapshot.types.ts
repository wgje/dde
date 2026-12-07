import type {
  QueueBackupLocalMutationSealBinding,
  QueueBackupLocalMutationProofToken,
} from './queue-backup-local-mutation-journal';

/** Opaque in-process handle: copying these fields does not authorize a commit. */
export interface PreparedLocalMutationSnapshot {
  readonly binding: Readonly<QueueBackupLocalMutationSealBinding>;
}
export interface CommittedLocalMutationSnapshotProof {
  readonly binding: Readonly<QueueBackupLocalMutationSealBinding>;
  readonly token: QueueBackupLocalMutationProofToken;
}
export type LocalMutationSnapshotProofRequest = Omit<QueueBackupLocalMutationSealBinding, 'ordinal'> & {
  readonly ordinal?: number;
};

export type { QueueBackupLocalMutationSnapshotMarker } from './queue-backup-local-mutation-journal';
