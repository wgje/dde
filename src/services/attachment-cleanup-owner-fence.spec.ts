import { DestroyRef, Injector } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestThrottleService } from './request-throttle.service';
import { AttachmentService } from './attachment.service';
import { SupabaseClientService } from './supabase-client.service';
import { FileTypeValidatorService } from './file-type-validator.service';
import { VirusScanService } from './virus-scan.service';
import { ActionQueueService } from './action-queue.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { AttachmentCleanupOutboxService, type PendingAttachmentCleanupRecord } from './attachment-cleanup-outbox.service';
import { LoggerService } from './logger.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { TombstoneService } from '../app/core/services/sync/tombstone.service';
import * as retirement from '../../supabase/functions/_shared/attachment-object-retirement';

type CleanupEntry = 'attachment-service' | 'tombstone-service';
type RpcResult = { data: unknown; error: { message?: string } | null };
const ownerUserId = 'owner-a';
const objectPath = `${ownerUserId}/project/task/file.txt`;
const operationId = 'cleanup-operation';
const cleanupRecord: PendingAttachmentCleanupRecord = {
  ownerUserId, path: objectPath, operationId,
  createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z', attemptCount: 0,
};
const disposals: Array<() => void> = [];

function createCleanupHarness(entry: CleanupEntry) {
  let resolveRpc!: (result: RpcResult) => void;
  const response = new Promise<RpcResult>(resolve => { resolveRpc = resolve; });
  const rpc = vi.fn(() => response);
  const oldOwnerRemove = vi.fn().mockResolvedValue({ data: [], error: null });
  const newOwnerRemove = vi.fn().mockResolvedValue({ data: [], error: null });
  const oldClient = { rpc, storage: { from: vi.fn(() => ({ remove: oldOwnerRemove })) } };
  const newClient = { rpc, storage: { from: vi.fn(() => ({ remove: newOwnerRemove })) } };
  let activeClient = oldClient;
  const pendingRecords = new Map<string, PendingAttachmentCleanupRecord>();
  const enqueuePaths = vi.fn(async (paths: string[], options: { ownerUserId: string }) =>
    paths.map(path => {
      const record = { ...cleanupRecord, ownerUserId: options.ownerUserId, path };
      pendingRecords.set(path, record);
      return record;
    }));
  const removePendingCleanups = vi.fn(async (records: PendingAttachmentCleanupRecord[]) => {
    for (const record of records) pendingRecords.delete(record.path);
  });
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const destroyCallbacks: Array<() => void> = [];
  const injector = Injector.create({
    providers: [
      AttachmentService,
      TombstoneService,
      SessionRuntimeResetRegistry,
      { provide: SupabaseClientService, useValue: { isConfigured: true, client: () => activeClient } },
      { provide: FileTypeValidatorService, useValue: {} },
      { provide: VirusScanService, useValue: {} },
      { provide: ActionQueueService, useValue: {} },
      { provide: AttachmentUploadOutboxService, useValue: {} },
      { provide: AttachmentCleanupOutboxService, useValue: { enqueuePaths, removePendingCleanups } },
      { provide: LoggerService, useValue: { ...logger, category: () => logger } },
      { provide: RequestThrottleService, useValue: {} },
      { provide: DestroyRef, useValue: { onDestroy: (callback: () => void) => { destroyCallbacks.push(callback); } } },
    ],
  });
  const attachment = entry === 'attachment-service' ? injector.get(AttachmentService) : null;
  const tombstone = entry === 'tombstone-service' ? injector.get(TombstoneService) : null;
  const registry = injector.get(SessionRuntimeResetRegistry);
  disposals.push(() => {
    for (const callback of destroyCallbacks.splice(0)) callback();
    (injector as Injector & { destroy(): void }).destroy();
  });
  return {
    oldOwnerRemove,
    newOwnerRemove,
    pendingRecords,
    removePendingCleanups,
    rpc,
    run: () => attachment
      ? attachment.deleteFiles(ownerUserId, [objectPath])
      : tombstone!.deleteAttachmentFilesFromStorage(oldClient as never, [objectPath]),
    retire: () => resolveRpc({
      data: { status: 'retired', ownerId: ownerUserId, objects: [{ path: objectPath, operationId, status: 'retired' }] },
      error: null,
    }),
    changeOwner: () => {
      activeClient = newClient;
      expect(registry.resetAll('owner-change').ok).toBe(true);
    },
  };
}

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
});

describe.each<CleanupEntry>(['attachment-service', 'tombstone-service'])('%s cleanup owner fence', entry => {
  it('keeps the durable intent without sending Storage requests when owner changes after the retirement helper returns', async () => {
    const harness = createCleanupHarness(entry);
    const retire = retirement.retireAttachmentObjectsBeforeDelete;
    let confirmed = false;
    vi.spyOn(retirement, 'retireAttachmentObjectsBeforeDelete').mockImplementation(async (...args) => {
      const result = await retire(...args);
      confirmed = result.ok;
      // Run the real helper with its deferred RPC, then put the owner reset in
      // the microtask gap before its caller resumes from the successful result.
      void Promise.resolve().then(harness.changeOwner);
      return result;
    });
    const pending = harness.run();
    await vi.waitFor(() => expect(harness.rpc).toHaveBeenCalledOnce());
    harness.retire();
    await pending;
    expect(confirmed).toBe(true);

    expect(harness.oldOwnerRemove).not.toHaveBeenCalled();
    expect(harness.newOwnerRemove).not.toHaveBeenCalled();
    expect(harness.removePendingCleanups).not.toHaveBeenCalled();
    expect([...harness.pendingRecords.values()]).toEqual([cleanupRecord]);
  });

  it('removes the retired object and its exact intent when the same owner remains current', async () => {
    const harness = createCleanupHarness(entry);
    const pending = harness.run();
    await vi.waitFor(() => expect(harness.rpc).toHaveBeenCalledOnce());
    harness.retire();
    await pending;

    expect(harness.oldOwnerRemove).toHaveBeenCalledWith([objectPath]);
    expect(harness.newOwnerRemove).not.toHaveBeenCalled();
    expect(harness.removePendingCleanups).toHaveBeenCalledWith([cleanupRecord]);
    expect(harness.pendingRecords.size).toBe(0);
  });
});
