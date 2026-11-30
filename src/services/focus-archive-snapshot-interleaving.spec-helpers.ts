import { vi } from 'vitest';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';

/** Delay a separate dead-letter connection until the archive writer commits.
 * A single readonly transaction sees the preimage coherently and never takes this delayed connection.
 */
export function interleaveArchiveCommitDuringCapture(owner: string, archive: FocusConflictArchiveRecord, captureOrdinal = 1) {
  const open = indexedDB.open.bind(indexedDB);
  const get = IDBObjectStore.prototype.get;
  const connections = new Map<IDBDatabase, number>();
  let connectionCount = 0; let actionReads = 0; let actionConnection: number | undefined; let scheduled = false;
  let finish!: () => void;
  const committed = new Promise<void>(resolve => { finish = resolve; });
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((...args: Parameters<IDBFactory['open']>) => {
    const request = open(...args);
    if (args[0] !== QUEUE_BACKUP_DB_NAME) return request;
    const connection = ++connectionCount;
    return new Proxy(request, {
      get: (target, key) => Reflect.get(target, key, target),
      set(target, key, value: unknown) {
        if (key !== 'onsuccess' || typeof value !== 'function') return Reflect.set(target, key, value, target);
        target.onsuccess = async event => {
          if (actionConnection !== undefined && connection === actionConnection + 1) await committed;
          connections.set(target.result, connection);
          Reflect.apply(value, target, [event]);
        };
        return true;
      },
    });
  });
  const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, key) {
    if (key === `queue-backup:${owner}` && actionConnection === undefined && ++actionReads === captureOrdinal) {
      actionConnection = connections.get(this.transaction.db);
    }
    const request = get.call(this, key);
    if (!scheduled && actionConnection !== undefined && key === `focus-conflict-archive:${owner}`
      && this.transaction.mode === 'readonly') {
      scheduled = true;
      const db = this.transaction.db;
      this.transaction.addEventListener('complete', () => {
        const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
        store.put(archive);
        store.put({ id: `dead-letter-backup:${owner}`, ownerUserId: owner,
          deadLetters: [], savedAt: new Date().toISOString() });
        store.put({ id: `queue-backup:${owner}`, ownerUserId: owner,
          actions: [], savedAt: new Date().toISOString() });
        tx.oncomplete = finish;
      }, { once: true });
    }
    return request;
  });
  return { committed, stop() { openSpy.mockRestore(); getSpy.mockRestore(); } };
}
