import { afterEach, vi } from 'vitest';
import {
  advanceStoredConflictLocalHandoff, deleteCompletedStoredConflictLocalHandoff,
  persistStoredConflictLocalHandoffRequirement, reserveStoredConflictLocalHandoff,
  verifyStoredConflictLocalHandoffReservation, toStoredConflictRecord, type ConflictRecord,
} from './conflict-storage.helpers';
import type { ProjectOperationConflictResolutionSpecContext } from './project-operation-conflict-resolution.spec-context';

const opened: IDBDatabase[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

/** Real conflict transactions behind the existing ProjectOperationService public-entry harness. */
export async function installRemoteSettlementStorage(
  context: Pick<ProjectOperationConflictResolutionSpecContext, 'mockConflictStorage' | 'mockActionQueue'>,
  initial: ConflictRecord,
) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`operation-remote-${crypto.randomUUID()}`, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('conflicts', { keyPath: 'scopedId' });
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  opened.push(db);
  const write = async (record: ConflictRecord): Promise<boolean> => {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('conflicts', 'readwrite');
      tx.objectStore('conflicts').put(toStoredConflictRecord(record, initial.ownerUserId));
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
    return true;
  };
  const read = async (): Promise<ConflictRecord | null> => new Promise((resolve, reject) => {
    const request = db.transaction('conflicts').objectStore('conflicts').get(`${initial.ownerUserId}::${initial.projectId}`);
    request.onsuccess = () => resolve(request.result ?? null); request.onerror = () => reject(request.error);
  });
  await write(initial);
  const storage = Object.assign(context.mockConflictStorage, {
    persistProjectConflictLocalHandoffRequirement: vi.fn((input: Parameters<typeof persistStoredConflictLocalHandoffRequirement>[2]) => persistStoredConflictLocalHandoffRequirement(db, 'conflicts', input)),
    reserveProjectConflictLocalHandoff: vi.fn((input: Parameters<typeof reserveStoredConflictLocalHandoff>[2]) => reserveStoredConflictLocalHandoff(db, 'conflicts', input)),
    verifyProjectConflictLocalHandoffReservation: vi.fn((input: Parameters<typeof verifyStoredConflictLocalHandoffReservation>[2]) => verifyStoredConflictLocalHandoffReservation(db, 'conflicts', input)),
    advanceProjectConflictLocalHandoff: vi.fn((input: Parameters<typeof advanceStoredConflictLocalHandoff>[2]) => advanceStoredConflictLocalHandoff(db, 'conflicts', input)),
    deleteCompletedProjectConflictLocalHandoff: vi.fn((input: Parameters<typeof deleteCompletedStoredConflictLocalHandoff>[2]) => deleteCompletedStoredConflictLocalHandoff(db, 'conflicts', input)),
  });
  storage.getConflict.mockReset().mockImplementation(async () => {
    const record = await read();
    return record?.acknowledged ? null : record;
  });
  storage.saveConflict.mockReset().mockImplementation(write);
  Object.assign(context.mockActionQueue, { getPendingActionsForProject: vi.fn(() => []),
    settleResolvedProjectDeadLetters: vi.fn().mockResolvedValue(true) });
  return { storage, read, write };
}
