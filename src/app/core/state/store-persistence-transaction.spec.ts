import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { StorePersistenceService } from './store-persistence.service';
import { DB_CONFIG } from './persistence/indexeddb.service';
import type { Connection, Project, Task } from '../../../models';

interface Snapshot { project: Project; tasks: Task[]; connections: Connection[] }
interface PersistenceWriter {
  writeProjectSnapshot(db: IDBDatabase, projectId: string, snapshot: Snapshot, prune: boolean): Promise<void>;
}

describe('StorePersistenceService transaction durability', () => {
  let db: IDBDatabase;
  const names = [DB_CONFIG.stores.projects, DB_CONFIG.stores.tasks, DB_CONFIG.stores.connections];
  const originalProject = { id: 'project-1', name: 'original' } as Project;
  const writer = Object.create(StorePersistenceService.prototype) as PersistenceWriter;

  beforeEach(async () => {
    const factory = new IDBFactory();
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open('project-snapshot-transaction', 1);
      open.onupgradeneeded = () => {
        for (const name of names) {
          const store = open.result.createObjectStore(name, { keyPath: 'id' });
          if (name !== DB_CONFIG.stores.projects) store.createIndex('projectId', 'projectId');
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction(names, 'readwrite');
    tx.objectStore(DB_CONFIG.stores.projects).put(originalProject);
    tx.objectStore(DB_CONFIG.stores.tasks).put({ id: 'old-task', projectId: 'project-1', content: 'original body' });
    await completed(tx);
  });
  afterEach(() => db.close());

  it('rolls back preceding writes when a later put throws synchronously', async () => {
    const snapshot = {
      project: { ...originalProject, name: 'partial replacement' },
      tasks: [
        { id: 'new-task', content: 'new body' } as Task,
        { id: 'uncloneable-task', content: 'retain original', extra: () => undefined } as unknown as Task,
      ],
      connections: [],
    };
    await expect(writer.writeProjectSnapshot(db, 'project-1', snapshot, true)).rejects.toThrow();
    expect(await all(DB_CONFIG.stores.projects)).toEqual([originalProject]);
    expect(await all(DB_CONFIG.stores.tasks)).toEqual([{ id: 'old-task', projectId: 'project-1', content: 'original body' }]);
  });

  it('settles as rejected when an explicit abort follows successful put requests', async () => {
    let observed: 'pending' | 'resolved' | 'rejected' = 'pending';
    const original = db.transaction.bind(db);
    let aborted!: Promise<void>;
    const trackedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'transaction') return (stores: string | Iterable<string>, mode?: IDBTransactionMode) => {
          const tx = original(stores, mode);
          aborted = new Promise(resolve => tx.addEventListener('abort', () => resolve()));
          const objectStore = tx.objectStore.bind(tx);
          tx.objectStore = name => {
            const store = objectStore(name);
            const put = store.put.bind(store);
            store.put = value => {
              const request = put(value);
              request.addEventListener('success', () => tx.abort());
              return request;
            };
            return store;
          };
          return tx;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as IDBDatabase;
    void writer.writeProjectSnapshot(trackedDb, 'project-1', {
      project: { ...originalProject, name: 'aborted' }, tasks: [], connections: [],
    }, false).then(() => { observed = 'resolved'; }, () => { observed = 'rejected'; });
    await aborted;
    expect(await all(DB_CONFIG.stores.projects)).toEqual([originalProject]);
    expect(observed).toBe('rejected');
  });

  it('commits all snapshot rows together on success', async () => {
    const project = { ...originalProject, name: 'saved' };
    const task = { id: 'new-task', content: 'saved body' } as Task;
    await writer.writeProjectSnapshot(db, 'project-1', { project, tasks: [task], connections: [] }, true);
    expect(await all(DB_CONFIG.stores.projects)).toEqual([project]);
    expect(await all(DB_CONFIG.stores.tasks)).toEqual([{ ...task, projectId: 'project-1' }]);
  });

  async function all(name: string): Promise<unknown[]> {
    const tx = db.transaction(name, 'readonly');
    const request = tx.objectStore(name).getAll();
    await completed(tx);
    return request.result;
  }
});

function completed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
  });
}
