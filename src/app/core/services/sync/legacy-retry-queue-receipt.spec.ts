import { describe, expect, it, vi } from 'vitest';
import type { OfflineCommandRecord, OfflineCommandStore } from '../../../../services/sync/offline-command-store';
import type { OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import type { SyncRpcResult } from '../../../../services/sync-rpc-client.service';
import { retryQueueItemToOfflineCommand } from './legacy-offline-command-adapter';
import { buildOfflineCommandReceiptIdentity, reconcileCapturedLegacyUpsert } from './offline-sync-command-replay-adapter';
import type { RetryQueueItem } from './retry-queue.types';

function fixture(type: 'connection' | 'blackbox' = 'connection') {
  const identity = { installationId: 'installation', deviceId: 'device' };
  const ownerUserId = 'owner';
  const operationId = '8f17c915-b0a9-483f-8587-2dd9df46526e';
  const item: RetryQueueItem = {
    id: 'queue-item', type, operation: 'upsert',
    data: { id: '6abf9717-9d35-463c-bc5c-4fb1457b553b' },
    projectId: 'project', sourceUserId: ownerUserId, operationId, createdAt: 1000, retryCount: 1,
    lastFailure: { errorType: 'timeout', message: 'request interrupted', recordedAt: 1100, remoteOutcome: 'unknown' },
  };
  const mirror = retryQueueItemToOfflineCommand({
    ...item, id: operationId, createdAt: 2000, lastFailure: undefined,
  }, { ownerUserId, ...identity }).command;
  const row: OfflineCommandRecord<OfflineSyncCommandEnvelope> = {
    key: ownerUserId + ':command:' + operationId, ownerUserId, operationId,
    entityType: mirror.entityType, entityId: mirror.entityId, command: mirror,
    status: 'pending', createdAt: mirror.createdAtIso, updatedAt: mirror.createdAtIso, schemaVersion: 1,
  };
  const rows = [row];
  const store: Pick<OfflineCommandStore, 'listCommands'> = {
    async listCommands<T>(owner: string): Promise<Array<OfflineCommandRecord<T>>> {
      return rows.filter(candidate => candidate.ownerUserId === owner) as Array<OfflineCommandRecord<T>>;
    },
  };
  const receipt: SyncRpcResult = {
    status: 'applied', domainApplyStatus: 'applied', appliedToDomainTables: true,
    domainApplyResult: { status: 'applied' },
    raw: {
      operationId,
      commandDigest: 'a'.repeat(64),
      commandIdentity: buildOfflineCommandReceiptIdentity(mirror),
    },
  };
  const readReceipt = vi.fn().mockResolvedValue(receipt);
  const isCurrent = vi.fn(() => true);
  return { options: { item, ownerUserId, identity, store, isCurrent, readReceipt }, row, rows, receipt };
}

describe('captured legacy upsert receipt', () => {
  it.each(['connection', 'blackbox'] as const)('settles the exact %s command using the original capture clock', async type => {
    const { options, row } = fixture(type);

    expect(row.command.logicalClock.physicalMs).toBe(2000);
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('settled');
    expect(options.readReceipt).toHaveBeenCalledExactlyOnceWith(options.item.operationId);
  });

  it('does not read a receipt for a missing, duplicate or differently scoped mirror', async () => {
    const { options, row, rows } = fixture();

    rows.push(row);
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
    rows.splice(0, rows.length);
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
    rows.push({ ...row, command: { ...row.command, deviceId: 'other-device' } });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
    expect(options.readReceipt).not.toHaveBeenCalled();
  });

  it('excludes project batches and payloads that do not survive JSON mirroring', async () => {
    const { options } = fixture();

    options.item.type = 'project';
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
    options.item.type = 'connection';
    Object.assign(options.item.data, { metadata: new Map() });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
    expect(options.readReceipt).not.toHaveBeenCalled();
  });

  it('retains the legacy record when the command is absent or the domain result is stale', async () => {
    const { options, receipt } = fixture();
    options.readReceipt.mockResolvedValueOnce({ status: 'not-found', reason: 'offline-command-not-found' });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');

    options.readReceipt.mockResolvedValueOnce({
      ...receipt, domainApplyResult: { status: 'applied', stale_payload: true },
    });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
  });

  it('retains the legacy record when the receipt identity or live owner changes', async () => {
    const { options, receipt } = fixture();

    options.readReceipt.mockResolvedValueOnce({
      ...receipt, raw: { ...receipt.raw as object, commandIdentity: {} },
    });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');

    options.readReceipt.mockImplementationOnce(async () => {
      options.isCurrent.mockReturnValue(false);
      return receipt;
    });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
  });

  it('holds an item whose payload changes while awaiting the receipt', async () => {
    const { options, receipt } = fixture();
    options.readReceipt.mockImplementationOnce(async () => {
      Object.assign(options.item.data, { description: 'newer local intent' });
      return receipt;
    });
    expect(await reconcileCapturedLegacyUpsert(options)).toBe('unknown');
  });
});
