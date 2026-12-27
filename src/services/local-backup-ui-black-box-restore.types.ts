import type { BlackBoxEntry } from '../models/focus';
import type { BlackBoxSyncCursor } from './black-box-sync-cursor';

export interface LocalBackupUiBlackBoxPersistedEntry extends BlackBoxEntry {
  _localVersion?: number | string;
}

export type LocalBackupUiBlackBoxRestoreCursor = string | BlackBoxSyncCursor | null;

interface LocalBackupUiBlackBoxRestoreImage {
  ownerUserId: string;
  sourceDigest: string;
  before: LocalBackupUiBlackBoxPersistedEntry[];
  target: LocalBackupUiBlackBoxPersistedEntry[];
}

export type LocalBackupUiBlackBoxRestoreSnapshot = LocalBackupUiBlackBoxRestoreImage & (
  | { schemaVersion: 1 }
  | { schemaVersion: 2; beforeCursor: LocalBackupUiBlackBoxRestoreCursor }
  | { schemaVersion: 3; quarantineId: string; beforeCursorRecord: string }
  | {
      schemaVersion: 4;
      restoreId: string;
      beforeGeneration: string | null;
      cursor: { beforeCursor: LocalBackupUiBlackBoxRestoreCursor } | { beforeCursorRecord: string };
    }
);

export interface LocalBackupUiBlackBoxRestoreDependencies {
  createGeneration(): string;
  withDatabase<T>(
    operation: (db: IDBDatabase, storeName: string, metadataStoreName: string) => Promise<T>,
  ): Promise<T>;
  invalidateSyncCursor?(ownerUserId: string): void;
  publish(entries: BlackBoxEntry[]): void;
}
