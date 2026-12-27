import type {
  BackupBlackBoxCheckpointEvidence,
  BackupBlackBoxCheckpointRecord,
} from '../../supabase/functions/_shared/backup-utils';
import { FOCUS_CONFIG } from '../config/focus.config';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { blackBoxCursorQuarantineKey, blackBoxSyncCursorKey } from './black-box-sync-cursor';
import { openExistingDbWithStatus } from './disaster-backup-browser-storage.helpers';

interface BlackBoxBackupState {
  rows: unknown[];
  checkpointEvidence?: BackupBlackBoxCheckpointEvidence;
}

const MAX_RECORD_JSON_LENGTH = 65_536;
const QUARANTINE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function readDurableBlackBoxBackupState(ownerUserId: string): Promise<BlackBoxBackupState> {
  if (typeof indexedDB === 'undefined') return { rows: [] };
  const opened = await openExistingDbWithStatus(FOCUS_CONFIG.SYNC.IDB_NAME);
  if (opened.status === 'missing') return { rows: [] };
  if (opened.status !== 'opened') {
    throw new Error('Black Box export could not open IndexedDB', { cause: opened.status === 'read-error' ? opened.error : undefined });
  }
  try {
    return await readSnapshot(opened.db, ownerUserId);
  } catch (error) {
    throw new Error('Black Box export durable read failed: ' + (error instanceof Error ? error.message : String(error)), { cause: error });
  } finally {
    opened.db.close();
  }
}

function readSnapshot(db: IDBDatabase, ownerUserId: string): Promise<BlackBoxBackupState> {
  const { BLACK_BOX_ENTRIES, SYNC_METADATA } = FOCUS_CONFIG.IDB_STORES;
  const hasEntries = db.objectStoreNames.contains(BLACK_BOX_ENTRIES);
  const hasMetadata = db.objectStoreNames.contains(SYNC_METADATA);
  if (!hasEntries && !hasMetadata) return Promise.resolve({ rows: [] });

  return new Promise((resolve, reject) => {
    const scopes = [hasEntries ? BLACK_BOX_ENTRIES : null, hasMetadata ? SYNC_METADATA : null]
      .filter((name): name is NonNullable<typeof name> => name !== null);
    const tx = db.transaction(scopes.length === 1 ? scopes[0] : scopes, 'readonly');
    const rows = hasEntries ? tx.objectStore(BLACK_BOX_ENTRIES).getAll() : undefined;
    const metadata = hasMetadata ? tx.objectStore(SYNC_METADATA) : undefined;
    const activeKey = blackBoxSyncCursorKey(ownerUserId);
    const archivePrefix = blackBoxCursorQuarantineKey(ownerUserId, '');
    const active = metadata?.get(activeKey);
    const archived = metadata?.getAll(IDBKeyRange.bound(archivePrefix, archivePrefix + '\uffff'));
    tx.oncomplete = () => {
      try {
        const evidence = projectCheckpointEvidence(ownerUserId, activeKey, active?.result, archivePrefix, archived?.result ?? []);
        resolve({ rows: rows?.result ?? [], checkpointEvidence: evidence });
      } catch (error) {
        reject(error);
      }
    };
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Black Box export transaction failed'));
  });
}

function projectCheckpointEvidence(
  ownerUserId: string,
  activeKey: string,
  active: unknown,
  archivePrefix: string,
  quarantined: unknown[],
): BackupBlackBoxCheckpointEvidence | undefined {
  if (active === undefined && quarantined.length === 0) return undefined;
  const quarantine = quarantined.map(value => {
    const row = value as { key?: unknown; ownerUserId?: unknown; value?: { key?: unknown } } | null;
    if (!row || typeof row.key !== 'string' || !row.key.startsWith(archivePrefix)
      || !QUARANTINE_ID.test(row.key.slice(archivePrefix.length))
      || row.ownerUserId !== ownerUserId || row.value?.key !== activeKey) {
      throw new Error('Black Box quarantine owner evidence is invalid');
    }
    return encodeRecord(row.key, value);
  });
  return {
    schemaVersion: 1,
    ownerUserId,
    active: active === undefined ? null : encodeRecord(activeKey, active),
    quarantine,
  };
}

function encodeRecord(key: string, value: unknown): BackupBlackBoxCheckpointRecord {
  try {
    const signature = canonicalizePersistedValue(value);
    const seen = new Set<object>();
    const recordJson = JSON.stringify(value, (_key, item: unknown) => {
      if (item && typeof item === 'object') {
        if (seen.has(item) || Array.isArray(item) && Object.keys(item).length !== item.length) {
          throw new Error('Black Box checkpoint has structure JSON cannot preserve');
        }
        seen.add(item);
      }
      return item;
    });
    if (recordJson.length <= MAX_RECORD_JSON_LENGTH && canonicalizePersistedValue(JSON.parse(recordJson)) === signature) {
      return { key, exportState: 'captured', recordJson };
    }
  } catch {
    // Leave opaque structured-clone records on this device with their exact lookup keys.
  }
  return { key, exportState: 'requires-device-inspection' };
}

