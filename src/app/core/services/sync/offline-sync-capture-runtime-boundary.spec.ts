import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { QueuedAction } from '../../../../services/action-queue.types';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { negotiateOfflineSyncCapabilities } from '../../../../services/sync/offline-sync-capability-gate';
import { createOfflineSyncCaptureRuntime, type OfflineSyncCaptureRuntime } from './offline-sync-capture-runtime';
import { getOfflineSyncCaptureHooks } from './offline-sync-capture-registry';
import { getOfflineSyncActionCaptureHooks } from '../../../../services/sync/offline-sync-action-capture-registry';

function action(): QueuedAction {
  return {
    id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update',
    entityType: 'task', entityId: crypto.randomUUID(), payload: { content: 'recoverable original' } as never,
    timestamp: 1000, localCommittedAt: 1000, syncState: 'pending_sync', retryCount: 0,
  };
}

describe('capture runtime ownership and hook lifecycle', () => {
  const runtimes: OfflineSyncCaptureRuntime[] = [];
  afterEach(() => { for (const runtime of runtimes.reverse()) runtime.dispose(); runtimes.length = 0; });

  function install(ownerUserId: string) {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `runtime-boundary-${crypto.randomUUID()}` });
    const runtime = createOfflineSyncCaptureRuntime({
      store, enabled: true,
      capability: negotiateOfflineSyncCapabilities({ clientProtocolVersion: 1, server: null }),
      ownerUserId, installationId: 'installation-1', deviceId: 'device-1',
    });
    runtimes.push(runtime);
    runtime.install();
    return { runtime, store };
  }

  it('retiring an older runtime cannot unregister a newer runtime hooks', () => {
    const older = install('owner-a');
    install('owner-b');
    const newRetry = getOfflineSyncCaptureHooks();
    const newActions = getOfflineSyncActionCaptureHooks();
    older.runtime.dispose();
    expect(getOfflineSyncCaptureHooks()).toBe(newRetry);
    expect(getOfflineSyncActionCaptureHooks()).toBe(newActions);
  });

  it('a redundant old install cannot replace newer owner hooks or regain capture authority', async () => {
    const older = install('owner-a');
    install('owner-b');
    const newRetry = getOfflineSyncCaptureHooks();
    const newActions = getOfflineSyncActionCaptureHooks();
    older.runtime.install();
    expect(getOfflineSyncCaptureHooks()).toBe(newRetry);
    expect(getOfflineSyncActionCaptureHooks()).toBe(newActions);
    expect(await older.store.listCommands('owner-a')).toEqual([]);
  });
  it('rejects an explicitly foreign action owner before writing any command/projection', async () => {
    const { store } = install('owner-a');
    const original = action();
    const before = JSON.stringify(original);
    const hooks = getOfflineSyncActionCaptureHooks()!;
    await expect(hooks.captureQueuedAction('owner-b', original)).rejects.toThrow();
    expect(JSON.stringify(original)).toBe(before);
    expect(await store.listCommands('owner-a')).toEqual([]);
    expect(await store.listCommands('owner-b')).toEqual([]);
    expect(await store.listProjections('owner-a')).toEqual([]);
    expect(await store.listProjections('owner-b')).toEqual([]);
  });

  it('does not persist foreign-owner capture even if a caller handles the rejection', async () => {
    const { store } = install('owner-a');
    const original = action();
    await getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-b', original).catch(() => undefined);
    expect(await store.listCommands('owner-b')).toEqual([]);
    expect(await store.listProjections('owner-b')).toEqual([]);
  });

  it('rejects retained old hook calls after a replacement runtime has installed', async () => {
    const { store } = install('owner-a');
    const oldHooks = getOfflineSyncActionCaptureHooks()!;
    install('owner-b');
    await expect(oldHooks.captureQueuedAction('owner-a', action())).rejects.toThrow();
    expect(await store.listCommands('owner-a')).toEqual([]);
    expect(getOfflineSyncActionCaptureHooks()).not.toBe(oldHooks);
  });
  it('rejects new capture calls on a retained hook reference after its runtime retires', async () => {
    const { runtime, store } = install('owner-a');
    const hooks = getOfflineSyncActionCaptureHooks()!;
    runtime.dispose();
    await expect(hooks.captureQueuedAction('owner-a', action())).rejects.toThrow();
    expect(await store.listCommands('owner-a')).toEqual([]);
    expect(await store.listProjections('owner-a')).toEqual([]);
  });

  it.each([null, 17, 'owner-b'])(
    'rejects malformed or foreign explicit source owner without rebinding: %s',
    async sourceUserId => {
      const { store } = install('owner-a');
      const original = action();
      original.payload = { content: 'recoverable original', sourceUserId } as never;
      const before = JSON.stringify(original);
      await expect(getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-a', original)).rejects.toThrow();
      expect(JSON.stringify(original)).toBe(before);
      expect(await store.listCommands('owner-a')).toEqual([]);
      expect(await store.listCommands('owner-b')).toEqual([]);
    },
  );
  it('keeps legitimate owner-local capture durable and leaves original queued bytes unchanged', async () => {
    const { store } = install('owner-a');
    const original = action();
    const before = JSON.stringify(original);
    await getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-a', original);
    const commands = await store.listCommands('owner-a');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ ownerUserId: 'owner-a', operationId: original.operationId });
    expect(JSON.stringify(original)).toBe(before);
  });
});