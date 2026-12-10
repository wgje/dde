import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { QueuedAction } from '../../../../services/action-queue.types';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { negotiateOfflineSyncCapabilities } from '../../../../services/sync/offline-sync-capability-gate';
import { configureOfflineSyncActionCaptureHooks, getOfflineSyncActionCaptureHooks } from '../../../../services/sync/offline-sync-action-capture-registry';
import { configureOfflineSyncCaptureHooks, getOfflineSyncCaptureHooks } from './offline-sync-capture-registry';
import { createOfflineSyncCaptureRuntime, type OfflineSyncCaptureRuntime } from './offline-sync-capture-runtime';
import type { RetryQueueItem } from './retry-queue.types';

const shadowCapability = negotiateOfflineSyncCapabilities({ clientProtocolVersion: 1, server: null });

function retryItem(sourceUserId?: string): RetryQueueItem {
  return {
    id: crypto.randomUUID(), type: 'task', operation: 'upsert',
    data: { id: crypto.randomUUID(), content: 'original task', updatedAt: '2026-01-01T00:00:00.000Z' } as never,
    retryCount: 0, createdAt: 1000, operationId: crypto.randomUUID(),
    ...(sourceUserId === undefined ? {} : { sourceUserId }),
  };
}

function action(sourceUserId?: string): QueuedAction {
  return {
    id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update',
    entityType: 'task', entityId: crypto.randomUUID(),
    payload: { content: 'original action', ...(sourceUserId === undefined ? {} : { sourceUserId }) } as never,
    timestamp: 1000, localCommittedAt: 1000, syncState: 'pending_sync', retryCount: 0,
  };
}

describe('offline-sync-capture-runtime', () => {
  const runtimes: OfflineSyncCaptureRuntime[] = [];
  afterEach(() => {
    for (const runtime of runtimes.reverse()) runtime.dispose();
    runtimes.length = 0;
    configureOfflineSyncCaptureHooks(null);
    configureOfflineSyncActionCaptureHooks(null);
  });

  function install(ownerUserId: string, enabled = true) {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `runtime-spec-${crypto.randomUUID()}` });
    const runtime = createOfflineSyncCaptureRuntime({
      store, enabled, capability: shadowCapability,
      ownerUserId, installationId: 'installation-1', deviceId: 'device-1',
    });
    runtime.install();
    runtimes.push(runtime);
    return { runtime, store };
  }

  it.each(['structureKeepChildren', 'structureRestore', 'structureTaskOnlyRestore'])(
    'leaves %s in the dedicated queue instead of writing a generic command', async marker => {
      const { store } = install('owner-structure');
      const queued = action('owner-structure');
      queued.payload = { ...queued.payload, [marker]: { operationId: queued.operationId } };
      const original = JSON.stringify(queued);
      await getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-structure', queued);
      expect(await store.listCommands('owner-structure')).toEqual([]);
      expect(JSON.stringify(queued)).toBe(original);
    },
  );

  it('keeps the default legacy mode inert', () => {
    const { runtime } = install('owner-1', false);
    expect(runtime.mode).toBe('legacy');
    expect(getOfflineSyncCaptureHooks()?.enabled).toBe(false);
    expect(getOfflineSyncActionCaptureHooks()?.enabled).toBe(false);
  });

  it('installs shadow hooks without enabling command mode when capabilities are incomplete', () => {
    const { runtime } = install('owner-1');
    expect(runtime.mode).toBe('shadow');
    expect(getOfflineSyncCaptureHooks()?.enabled).toBe(true);
    expect(getOfflineSyncActionCaptureHooks()?.enabled).toBe(true);
  });

  it('rejects capture on a legacy rollout even while its hooks remain installed', async () => {
    const { store } = install('owner-legacy', false);
    const retry = retryItem();
    const before = JSON.stringify(retry);
    await expect(getOfflineSyncCaptureHooks()!.captureRetryQueueItem(retry)).rejects.toThrow();
    expect(JSON.stringify(retry)).toBe(before);
    expect(await store.listCommands('owner-legacy')).toEqual([]);
  });

  it('rejects retry capture when only the retry hook was replaced', async () => {
    const { store } = install('owner-parity');
    const runtimeHooks = getOfflineSyncCaptureHooks()!;
    let replacementCalls = 0;
    configureOfflineSyncCaptureHooks({ enabled: true, captureRetryQueueItem: async () => { replacementCalls += 1; } });
    await expect(runtimeHooks.captureRetryQueueItem(retryItem())).rejects.toThrow();
    expect(replacementCalls).toBe(0);
    expect(await store.listCommands('owner-parity')).toEqual([]);
  });

  it('rejects retry capture when only the action hook was replaced', async () => {
    const { store } = install('owner-parity-action');
    const runtimeHooks = getOfflineSyncCaptureHooks()!;
    configureOfflineSyncActionCaptureHooks({ enabled: true, captureQueuedAction: async () => undefined });
    await expect(runtimeHooks.captureRetryQueueItem(retryItem())).rejects.toThrow();
    expect(await store.listCommands('owner-parity-action')).toEqual([]);
  });

  it('rejects a retry item that carries another owner sourceUserId', async () => {
    const { store } = install('owner-retry');
    const original = retryItem('owner-foreign');
    const before = JSON.stringify(original);
    await expect(getOfflineSyncCaptureHooks()!.captureRetryQueueItem(original)).rejects.toThrow();
    expect(JSON.stringify(original)).toBe(before);
    expect(await store.listCommands('owner-retry')).toEqual([]);
    expect(await store.listCommands('owner-foreign')).toEqual([]);
  });

  it('rejects an action payload sourceUserId alias instead of rebinding the command owner', async () => {
    const { store } = install('owner-alias');
    await expect(getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-alias', action('owner-foreign'))).rejects.toThrow();
    expect(await store.listCommands('owner-alias')).toEqual([]);
    expect(await store.listCommands('owner-foreign')).toEqual([]);
    expect(await store.listProjections('owner-alias')).toEqual([]);
    expect(await store.listProjections('owner-foreign')).toEqual([]);
  });

  it('retiring an older runtime cannot unregister a newer runtime hooks', () => {
    const older = install('owner-a');
    install('owner-b');
    const newRetry = getOfflineSyncCaptureHooks();
    const newActions = getOfflineSyncActionCaptureHooks();
    older.runtime.dispose();
    expect(getOfflineSyncCaptureHooks()).toBe(newRetry);
    expect(getOfflineSyncActionCaptureHooks()).toBe(newActions);
  });

  it('rejects a retired same-owner hook identity after a replacement runtime installed', async () => {
    const first = install('owner-same');
    const retiredRetryHook = getOfflineSyncCaptureHooks()!;
    const retiredActionHook = getOfflineSyncActionCaptureHooks()!;
    install('owner-same');
    await expect(retiredRetryHook.captureRetryQueueItem(retryItem())).rejects.toThrow();
    await expect(retiredActionHook.captureQueuedAction('owner-same', action())).rejects.toThrow();
    expect(await first.store.listCommands('owner-same')).toEqual([]);
    expect(await first.store.listProjections('owner-same')).toEqual([]);
  });

  it('reinstalls cleanly after an explicit dispose', async () => {
    const { runtime, store } = install('owner-reinstall');
    runtime.dispose();
    expect(getOfflineSyncCaptureHooks()).toBeNull();
    runtime.install();
    await getOfflineSyncCaptureHooks()!.captureRetryQueueItem(retryItem());
    expect(await store.listCommands('owner-reinstall')).toHaveLength(1);
  });

  it('rejects malformed retry sourceUserId rather than coercing it to the runtime owner', async () => {
    const { store } = install('owner-retry-malformed');
    for (const sourceUserId of [null, 17]) {
      const retry = { ...retryItem(), sourceUserId } as never;
      const before = JSON.stringify(retry);
      await expect(getOfflineSyncCaptureHooks()!.captureRetryQueueItem(retry)).rejects.toThrow();
      expect(JSON.stringify(retry)).toBe(before);
    }
    expect(await store.listCommands('owner-retry-malformed')).toEqual([]);
  });
  it('captures a retry item during an in-flight call admitted before dispose', async () => {
    const { runtime, store } = install('owner-inflight');
    const admitted = getOfflineSyncCaptureHooks()!.captureRetryQueueItem(retryItem());
    runtime.dispose();
    await admitted;
    const commands = await store.listCommands('owner-inflight');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ ownerUserId: 'owner-inflight' });
  });

  it('keeps legitimate owner-local capture durable and writes nothing under a foreign owner', async () => {
    const { store } = install('owner-local');
    const retry = retryItem('owner-local');
    const retryBefore = JSON.stringify(retry);
    const queued = action();
    const queuedBefore = JSON.stringify(queued);
    await getOfflineSyncCaptureHooks()!.captureRetryQueueItem(retry);
    await getOfflineSyncActionCaptureHooks()!.captureQueuedAction('owner-local', queued);
    const commands = await store.listCommands('owner-local');
    expect(commands.map(command => command.operationId).sort()).toEqual([retry.operationId, queued.operationId].sort());
    // OfflineCommandRecord.command is typed unknown; narrow it structurally instead of asserting a
    // looser shape, so the payload-level owner fence is still verified exactly.
    const commandOwners = commands.map(command => {
      const payload = command.command as { ownerUserId?: unknown } | null;
      return payload !== null && typeof payload === 'object' ? payload.ownerUserId : undefined;
    });
    expect(commandOwners).toEqual(commands.map(() => 'owner-local'));
    expect(await store.listCommands('owner-foreign')).toEqual([]);
    expect(await store.listProjections('owner-foreign')).toEqual([]);
    expect(JSON.stringify(retry)).toBe(retryBefore);
    expect(JSON.stringify(queued)).toBe(queuedBefore);
  });
});